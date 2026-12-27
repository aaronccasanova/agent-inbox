import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as performanceHooks from "node:perf_hooks";
import * as sqlite from "node:sqlite";
import * as timers from "node:timers/promises";
import * as url from "node:url";

import * as core from "../packages/core/dist/index.mjs";

const repositoryDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
const executableFilePath = path.join(repositoryDirPath, "packages/cli/dist/index.mjs");
const outputFilePath = process.argv[2] ?? path.join(repositoryDirPath, "docs/measurements.json");
const sampledMemory = { peakRssBytes: process.memoryUsage().rss };

await measureRuntime();

async function measureRuntime() {
  if (!path.isAbsolute(outputFilePath)) throw new Error("Measurement output path must be absolute.");

  const tempDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-measure-"));
  const context = { instanceManifestFilePath: path.join(tempDirPath, "instance.json"), defaultMailboxId: "participant-0" };
  const noticeFilePath = path.join(tempDirPath, "notices.jsonl");
  const actionFilePath = path.join(tempDirPath, "record-notice.mjs");
  const startedAt = new Date().toISOString();
  const startedMonotonic = performanceHooks.performance.now();
  const memoryTimer = setInterval(sampleMemory, 50);
  let engineHandle;

  fs.writeFileSync(actionFilePath, 'import * as fs from "node:fs"; const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk); const notice = JSON.parse(Buffer.concat(chunks)); fs.appendFileSync(process.argv[2], JSON.stringify({noticeId: notice.noticeId, mailboxId: notice.mailboxId, eligibleCount: notice.eligibleCount, admittedAt: notice.createdAt, invokedAt: new Date().toISOString()}) + "\\n"); if (process.argv[3] === "fail") process.exitCode = 2;');

  try {
    await executeOperation("createInstance", {
      instanceId: "runtime-measurement",
      manifestFilePath: context.instanceManifestFilePath,
      storage: { driver: "sqlite", options: { databaseFilePath: path.join(tempDirPath, "mailbox.sqlite") } },
      settings: {
        schedule: { eventTargetMs: 50, reconcileIntervalMs: 500, minimumIntervalMs: 100, actionDeadlineMs: 1000, repeatDelaysMs: [60000], failureDelaysMs: [200, 400, 800], jitterMinimumRatio: 1 },
        engine: { parallelAttempts: 8, coverageLimit: 1000, attemptHistoryCount: 10 },
      },
    }, {});

    for (let mailboxIndex = 0; mailboxIndex < 100; mailboxIndex += 1) await executeOperation("createMailbox", { mailboxId: `participant-${mailboxIndex}` }, context);

    for (let routeIndex = 0; routeIndex < 8; routeIndex += 1) {
      await executeOperation("configureRoute", { requestId: `configure-${routeIndex}`, mailboxId: `participant-${routeIndex}`, action: createAction(tempDirPath, actionFilePath, noticeFilePath) }, context);
      await executeOperation("setRouteEnabled", { requestId: `enable-${routeIndex}`, mailboxId: `participant-${routeIndex}`, enabled: true }, context);
    }

    const initialStorage = measureStorage(context, tempDirPath);
    const idleCpuStarted = process.cpuUsage();
    const idleStarted = performanceHooks.performance.now();

    engineHandle = await core.startEngine(context, { inspectionExecutableFilePath: executableFilePath });
    await timers.setTimeout(2000);

    const idleStorage = measureStorage(context, tempDirPath);
    const idle = {
      elapsedMs: round(performanceHooks.performance.now() - idleStarted),
      processCpuMs: round((process.cpuUsage(idleCpuStarted).user + process.cpuUsage(idleCpuStarted).system) / 1000),
      attempts: readNotices(noticeFilePath).length,
      storageBefore: initialStorage,
      storageAfter: idleStorage,
      note: "The engine persists ownership, heartbeat, and reconciliation observations while idle. CPU excludes child processes.",
    };

    const singleStarted = performanceHooks.performance.now();
    const singleSend = await executeOperation("sendMessage", { messageId: "single-message", recipientAddresses: [{ instanceId: "runtime-measurement", mailboxId: "participant-0" }], body: "single route measurement" }, context);

    await waitFor(() => readNotices(noticeFilePath).length >= 1, 10000);

    const singleNotice = readNotices(noticeFilePath)[0];
    const singleRoute = {
      acceptedToInvocationMs: Date.parse(singleNotice.invokedAt) - Date.parse(singleSend.recipients[0].acceptedAt),
      acceptedToAdmissionMs: Date.parse(singleNotice.admittedAt) - Date.parse(singleSend.recipients[0].acceptedAt),
      callStartToObservedInvocationMs: round(performanceHooks.performance.now() - singleStarted),
      coveredCount: singleNotice.eligibleCount,
    };

    await executeOperation("setReadState", { requestId: "single-read", mailboxId: "participant-0", messageIds: ["single-message"], readState: "read" }, context);

    const burstStarted = performanceHooks.performance.now();
    const burstAcceptedAt = {};
    const burstMessageIdsByMailbox = {};

    for (let messageIndex = 0; messageIndex < 100; messageIndex += 1) {
      const mailboxId = `participant-${messageIndex % 8}`;
      const messageId = `burst-${messageIndex}`;
      const sendResult = await executeOperation("sendMessage", { messageId, recipientAddresses: [{ instanceId: "runtime-measurement", mailboxId }], body: "x".repeat(128) }, context);

      burstAcceptedAt[messageId] = sendResult.recipients[0].acceptedAt;
      (burstMessageIdsByMailbox[mailboxId] ??= []).push(messageId);
    }

    const burstSendElapsedMs = performanceHooks.performance.now() - burstStarted;

    await waitFor(() => readNotices(noticeFilePath).slice(1).reduce((total, notice) => total + notice.eligibleCount, 0) >= 100, 10000);
    await engineHandle.stop();
    await engineHandle.completion;
    engineHandle = null;

    const burstNotices = readNotices(noticeFilePath).slice(1);
    const burstAcceptedToAdmissionMs = [];

    for (const notice of burstNotices) {
      const members = await executeOperation("listInboxMessages", { mailboxId: notice.mailboxId, noticeId: notice.noticeId, readState: "any", placement: "any" }, context);

      for (const member of members.items) {
        if (!Object.hasOwn(burstAcceptedAt, member.messageId)) continue;
        burstAcceptedToAdmissionMs.push(Date.parse(notice.admittedAt) - Date.parse(burstAcceptedAt[member.messageId]));
      }
    }

    const burstStorage = measureStorage(context, tempDirPath);
    const burst = {
      logicalMessages: 100,
      recipientsPerMessage: 1,
      bodyCharacters: 128,
      activeRoutes: 8,
      sendElapsedMs: round(burstSendElapsedMs),
      acceptedMessagesPerSecond: round(100000 / burstSendElapsedMs),
      notices: burstNotices.length,
      coveredMembershipTotal: burstNotices.reduce((total, notice) => total + notice.eligibleCount, 0),
      acceptedToAdmissionMs: summarizeDurations(burstAcceptedToAdmissionMs),
      storage: burstStorage,
      note: "Sequential synchronous local sends in this process. Throughput and latency are workload observations, not capacity guarantees.",
    };

    for (const [mailboxId, messageIds] of Object.entries(burstMessageIdsByMailbox)) await executeOperation("setReadState", { requestId: `burst-read-${mailboxId}`, mailboxId, messageIds, readState: "read" }, context);

    const receiptGrowthBefore = measureStorage(context, tempDirPath);
    const receiptGrowthStarted = performanceHooks.performance.now();

    for (let mutationIndex = 0; mutationIndex < 200; mutationIndex += 1) {
      await executeOperation("setReadState", { requestId: `retained-receipt-${mutationIndex}`, mailboxId: "participant-0", messageIds: ["burst-0"], readState: mutationIndex % 2 === 0 ? "unread" : "read" }, context);
    }

    const receiptGrowthAfter = measureStorage(context, tempDirPath);
    const retainedHistoryGrowth = {
      additionalMutations: 200,
      elapsedMs: round(performanceHooks.performance.now() - receiptGrowthStarted),
      before: receiptGrowthBefore,
      after: receiptGrowthAfter,
      logicalMetadataGrowthBytes: receiptGrowthAfter.logicalMetadataBytes - receiptGrowthBefore.logicalMetadataBytes,
      dataFileGrowthBytes: receiptGrowthAfter.dataFileBytes - receiptGrowthBefore.dataFileBytes,
      note: "This bounded accelerated sample measures intentionally retained request receipts. It is not a days-long soak or a retention-capacity guarantee.",
    };

    await executeOperation("configureRoute", { requestId: "configure-unavailable", mailboxId: "participant-7", action: createAction(tempDirPath, actionFilePath, noticeFilePath, "fail") }, context);
    await executeOperation("sendMessage", { messageId: "unavailable-message", recipientAddresses: [{ instanceId: "runtime-measurement", mailboxId: "participant-7" }], body: "unavailable endpoint measurement" }, context);

    const failureFirst = await executeOperation("stepEngine", { inspectionExecutableFilePath: executableFilePath }, context);
    const failureWait = await executeOperation("stepEngine", { inspectionExecutableFilePath: executableFilePath }, context);

    await timers.setTimeout(250);

    const failureSecond = await executeOperation("stepEngine", { inspectionExecutableFilePath: executableFilePath }, context);
    const failureStatus = await executeOperation("getNotificationStatus", { mailboxId: "participant-7" }, context);
    const unavailableRecipient = {
      firstAttempts: failureFirst.attemptsStarted,
      immediateRepeatedStepAttempts: failureWait.attemptsStarted,
      immediateStoppedReason: failureWait.stoppedReason,
      afterCooldownAttempts: failureSecond.attemptsStarted,
      consecutiveFailures: failureStatus.route.progress.consecutiveFailures,
      retryNotBefore: failureStatus.retryNotBefore,
      retainedUnread: failureStatus.counts.unreadInbox,
    };

    await executeOperation("setReadState", { requestId: "unavailable-read", mailboxId: "participant-7", messageIds: ["unavailable-message"], readState: "read" }, context);
    await executeOperation("sendMessage", { messageId: "restart-message", recipientAddresses: [{ instanceId: "runtime-measurement", mailboxId: "participant-0" }], body: "restart measurement" }, context);

    const restartStarted = performanceHooks.performance.now();
    const firstStep = runStepProcess(context);
    const restartStatusBefore = await executeOperation("getNotificationStatus", { mailboxId: "participant-0", messageIds: ["restart-message"] }, context);
    const secondStep = runStepProcess(context);
    const restartStatusAfter = await executeOperation("getNotificationStatus", { mailboxId: "participant-0", messageIds: ["restart-message"] }, context);
    const restart = {
      separateProcesses: 2,
      totalElapsedMs: round(performanceHooks.performance.now() - restartStarted),
      firstAttempts: firstStep.attemptsStarted,
      secondAttempts: secondStep.attemptsStarted,
      secondStoppedReason: secondStep.stoppedReason,
      dueTimePreserved: restartStatusBefore.messages[0].dueAt === restartStatusAfter.messages[0].dueAt,
      repeatStagePreserved: restartStatusBefore.messages[0].repeatStage === restartStatusAfter.messages[0].repeatStage,
      note: "Clean separate-process step handoffs. Abrupt-kill recovery is covered by the process acceptance suite, not this measurement.",
    };

    const revisionResult = childProcess.spawnSync("git", ["rev-parse", "HEAD"], { cwd: repositoryDirPath, encoding: "utf8" });
    const statusResult = childProcess.spawnSync("git", ["status", "--porcelain"], { cwd: repositoryDirPath, encoding: "utf8" });
    const sqliteDatabase = new sqlite.DatabaseSync(":memory:");
    const sqliteVersion = sqliteDatabase.prepare("SELECT sqlite_version() AS version").get().version;

    sqliteDatabase.close();
    sampleMemory();

    const report = {
      version: 1,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: round(performanceHooks.performance.now() - startedMonotonic),
      sourceRevision: revisionResult.status === 0 ? revisionResult.stdout.trim() : null,
      sourceDirty: statusResult.status === 0 ? Boolean(statusResult.stdout.trim()) : null,
      environment: { platform: process.platform, architecture: process.arch, operatingSystemRelease: os.release(), nodeVersion: process.version, sqliteVersion, storageDriver: "sqlite", filesystemType: getFilesystemType(tempDirPath) },
      workload: { registeredMailboxes: 100, configuredRoutes: 8, enabledRoutes: 8, parallelAttempts: 8, timings: { eventTargetMs: 50, reconcileIntervalMs: 500, minimumIntervalMs: 100, actionDeadlineMs: 1000, repeatDelaysMs: [60000], failureDelaysMs: [200, 400, 800], jitterMinimumRatio: 1 } },
      idle,
      singleRoute,
      burst,
      retainedHistoryGrowth,
      unavailableRecipient,
      restart,
      finalStorage: measureStorage(context, tempDirPath),
      sampledPeakRssBytes: sampledMemory.peakRssBytes,
      limitations: ["One local machine and bounded synthetic workload; background development activity was not controlled.", "Timing overrides differ from product defaults and are reported explicitly.", "Sampled RSS is this process only and does not include child command memory.", "No power-loss simulation, remote filesystem, live model, terminal injection, or production throughput claim.", "The adapter materializes retained metadata and writes changed records. Bodies are stored separately. Retained metadata still increases transaction cost and storage use."],
    };

    fs.mkdirSync(path.dirname(outputFilePath), { recursive: true });
    fs.writeFileSync(outputFilePath, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify({ completed: true, registeredMailboxes: 100, activeRoutes: 8, durationMs: report.durationMs, messagesPerSecond: burst.acceptedMessagesPerSecond, sampledPeakRssBytes: report.sampledPeakRssBytes })}\n`);
  } finally {
    if (engineHandle) {
      await engineHandle.stop();
      await engineHandle.completion;
    }
    clearInterval(memoryTimer);
    fs.rmSync(tempDirPath, { recursive: true, force: true });
  }
}

async function executeOperation(operation, input, context) {
  const result = await core.execute(operation, input, context);

  sampleMemory();
  if (!result.ok) throw new Error(`${operation} failed: ${result.error.code} ${result.error.message}`);

  return result.data;
}

function createAction(tempDirPath, actionFilePath, noticeFilePath, outcome = "success") {
  return { kind: "command", executableFilePath: process.execPath, arguments: [actionFilePath, noticeFilePath, outcome], workingDirPath: tempDirPath };
}

function measureStorage(context, tempDirPath) {
  const store = core.openStore(context, { readOnly: true });

  try {
    const metadata = store.read((state) => ({ logicalMetadataBytes: Buffer.byteLength(JSON.stringify(state)), retainedUniqueBodyBytes: state.bodyBytesTotal, mailboxes: Object.keys(state.mailboxes).length, retainedMessages: Object.values(state.messages).flatMap((messages) => Object.values(messages)).filter((message) => !message.deleted).length, deletionFacts: Object.values(state.messages).flatMap((messages) => Object.values(messages)).filter((message) => message.deleted).length, sendIntents: Object.keys(state.sends).length, mutationReceipts: Object.keys(state.mutations).length, detailedAttempts: Object.keys(state.attempts).length }));
    const dataFileNames = fs.readdirSync(tempDirPath).filter((fileName) => fileName.startsWith("mailbox.sqlite") || fileName === "instance.json");

    return { ...metadata, dataFileBytes: dataFileNames.reduce((total, fileName) => total + fs.statSync(path.join(tempDirPath, fileName)).size, 0), dataFiles: dataFileNames.length };
  } finally {
    store.close();
  }
}

function readNotices(noticeFilePath) {
  if (!fs.existsSync(noticeFilePath)) return [];

  return fs.readFileSync(noticeFilePath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function waitFor(predicate, deadlineMs) {
  const startedAt = performanceHooks.performance.now();

  while (!predicate()) {
    if (performanceHooks.performance.now() - startedAt > deadlineMs) throw new Error("Measurement timed out waiting for controlled action.");
    await timers.setTimeout(20);
  }
}

function runStepProcess(context) {
  const execution = childProcess.spawnSync(process.execPath, [executableFilePath, "engine", "step", "--instance", context.instanceManifestFilePath], { encoding: "utf8", timeout: 10000 });

  if (execution.status !== 0) throw new Error(`Restart step failed with exit ${execution.status}.`);

  return JSON.parse(execution.stdout).data;
}

function summarizeDurations(durations) {
  const orderedDurations = [...durations].sort((left, right) => left - right);

  return { count: durations.length, minimum: orderedDurations[0] ?? null, median: orderedDurations[Math.floor(orderedDurations.length / 2)] ?? null, maximum: orderedDurations.at(-1) ?? null };
}

function sampleMemory() {
  sampledMemory.peakRssBytes = Math.max(sampledMemory.peakRssBytes, process.memoryUsage().rss);
}

function getFilesystemType(tempDirPath) {
  const fileSystemType = Number(fs.statfsSync(tempDirPath).type);

  if (process.platform === "darwin") {
    const filesystemResult = childProcess.spawnSync("/sbin/mount", [], { encoding: "utf8" });
    const resolvedDirPath = fs.realpathSync(tempDirPath);
    const mounts = filesystemResult.stdout.split("\n").map((line) => / on (.+) \(([^,)]+)/.exec(line)).filter(Boolean).filter((match) => match[1] === "/" || resolvedDirPath === match[1] || resolvedDirPath.startsWith(`${match[1]}/`)).sort((left, right) => right[1].length - left[1].length);

    if (filesystemResult.status === 0 && mounts.length) return mounts[0][2];
  }

  return `statfs-type-${fileSystemType}`;
}

function round(value) {
  return Math.round(value * 100) / 100;
}
