import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as timers from "node:timers/promises";
import * as url from "node:url";
import * as util from "node:util";

const runNode = util.promisify(childProcess.execFile);
const mailboxId = "bench";
const windowMs = 8000;
const windowCount = 4;

if (process.argv[2] === "--worker") await runWorker(JSON.parse(process.argv[3]));
else await measureActiveNotifications();

// Pass the history count and one or more checkout roots in comparison order.
async function measureActiveNotifications() {
  const historyCount = Number(process.argv[2] ?? 1500);
  const sourceDirPaths = process.argv.slice(3).map((source) => path.resolve(source));

  assert.ok(Number.isSafeInteger(historyCount) && historyCount >= 0);
  if (!sourceDirPaths.length) sourceDirPaths.push(path.resolve(import.meta.dirname, ".."));

  const instanceDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-notifications-"));
  const databaseFilePath = path.join(instanceDirPath, "state.sqlite");
  const context = { instanceManifestFilePath: path.join(instanceDirPath, "instance.json") };

  try {
    await startWorker({ role: "seed", sourceDirPath: sourceDirPaths[0], context, databaseFilePath, historyCount });

    // Restore the same closed SQLite image before each engine starts.
    assert.ok(!fs.existsSync(databaseFilePath + "-wal"));
    const seededDatabase = fs.readFileSync(databaseFilePath);

    for (const [index, sourceDirPath] of sourceDirPaths.entries()) {
      assert.ok(!fs.existsSync(databaseFilePath + "-wal"));
      if (index) fs.writeFileSync(databaseFilePath, seededDatabase);

      const measurement = await startWorker({ role: "engine", sourceDirPath, context });

      console.log(JSON.stringify({ source: index + 1, node: process.version, sqlite: process.versions.sqlite, historyCount, windowMs, ...measurement }));
    }
  } finally {
    fs.rmSync(instanceDirPath, { recursive: true, force: true });
  }
}

async function startWorker(request) {
  const result = await runNode(process.execPath, ["--no-warnings", import.meta.filename, "--worker", JSON.stringify(request)]);

  if (result.stdout) return JSON.parse(result.stdout);
}

async function runWorker(request) {
  const coreDirPath = path.join(request.sourceDirPath, "packages/core/src");
  const core = await import(url.pathToFileURL(path.join(coreDirPath, "index.mjs")));

  if (request.role === "seed") return seedHistory(core, coreDirPath, request);

  if (request.role === "send") {
    const send = requireSuccess(await core.sendMessage(request.context, {
      messageId: request.messageId, senderMailboxId: mailboxId, recipientAddresses: [{ instanceId: "benchmark", mailboxId }], body: "new work",
    }));

    assert.equal(send.overall, "accepted");
    return;
  }

  assert.equal(request.role, "engine");
  console.log(JSON.stringify(await measureEngine(core, request)));
}

async function seedHistory(core, coreDirPath, request) {
  const operations = await import(url.pathToFileURL(path.join(coreDirPath, "operations.mjs")));
  const schema = await import(url.pathToFileURL(path.join(coreDirPath, "schema.mjs")));

  requireSuccess(await core.createInstance({
    instanceId: "benchmark", manifestFilePath: request.context.instanceManifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath: request.databaseFilePath } },
    settings: { schedule: { repeatDelaysMs: [60000], jitterMinimumRatio: 1 } },
  }));
  requireSuccess(await core.createMailbox(request.context, { mailboxId }));

  // Batch the normal send operation as in benchmark-outbox.mjs. Only seeding is batched.
  const store = core.openStore(request.context);

  try {
    store.transact((state) => {
      const startedAt = Date.now() - request.historyCount;

      for (let index = 0; index < request.historyCount; index += 1) {
        const input = schema.normalizeInput("sendMessage", {
          messageId: `seed-${index}`, senderMailboxId: mailboxId, recipientAddresses: [{ instanceId: "benchmark", mailboxId }], body: { index },
        });
        const send = operations.executeOperation(state, "sendMessage", input, { now: new Date(startedAt + index).toISOString() });

        assert.equal(send.overall, "accepted");
      }
    });

    for (let start = 0; start < request.historyCount; start += 1000) {
      const messageIds = Array.from({ length: Math.min(1000, request.historyCount - start) }, (_, offset) => `seed-${start + offset}`);

      requireSuccess(await core.setReadState(store, { requestId: `read-${start}`, mailboxId, messageIds, readState: "read" }));
      requireSuccess(await core.setPlacement(store, { requestId: `archive-${start}`, mailboxId, messageIds, placement: "archived" }));
    }

    store.read((state) => {
      const messages = Object.values(state.messages[mailboxId]);

      assert.equal(messages.length, request.historyCount);
      assert.ok(messages.every((message) => message.metadata.readState === "read" && message.metadata.placement === "archived"));
    });

    requireSuccess(await core.configureRoute(store, { requestId: "configure", mailboxId, action: { kind: "handler", name: "publish" } }));
    requireSuccess(await core.setRouteEnabled(store, { requestId: "enable", mailboxId, enabled: true }));
  } finally {
    store.close();
  }
}

async function measureEngine(core, request) {
  const store = core.openStore(request.context);
  const notices = [];
  const samples = [];
  let fullSnapshots = 0;
  let nonMetadataCalls = 0;

  // Keep the original review's call count separate from snapshots that load the body-size index.
  function observe(callback, options) {
    if (!options?.metadataOnly) nonMetadataCalls += 1;

    return (state, ...parameters) => {
      if (Object.hasOwn(state, "bodySizes")) fullSnapshots += 1;

      return callback(state, ...parameters);
    };
  }

  const observedStore = {
    ...store,
    read(callback, options) { return store.read(observe(callback, options), options); },
    transact(callback, options) { return store.transact(observe(callback, options), options); },
  };

  const handle = await core.startEngine(observedStore, {}, {
    handlers: {
      publish(notice) {
        notices.push(notice.noticeId);
        return { outcome: "submitted" };
      },
    },
  });

  try {
    await timers.setTimeout(2500);
    assert.equal(notices.length, 0);

    for (let sample = 0; sample < windowCount; sample += 1) {
      fullSnapshots = 0;
      nonMetadataCalls = 0;
      const startedAt = performance.now();
      const baseline = process.cpuUsage();

      await Promise.all([
        timers.setTimeout(windowMs),
        startWorker({ ...request, role: "send", messageId: `active-${sample}` }),
      ]);

      const usage = process.cpuUsage(baseline);
      const elapsedMs = Math.round(performance.now() - startedAt);
      const cpuMs = (usage.user + usage.system) / 1000;

      assert.equal(notices.length, sample + 1);
      samples.push({ elapsedMs, cpuMs, fullSnapshots, nonMetadataCalls });
    }
  } finally {
    const completion = await handle.stop();
    store.close();
    requireSuccess(completion);
  }

  const attempts = requireSuccess(await core.listNotificationAttempts(request.context, { mailboxId })).items;

  assert.equal(attempts.length, windowCount);
  for (const [index, noticeId] of notices.entries()) {
    assert.equal(attempts.find((attempt) => attempt.attemptId === noticeId)?.outcome, "submitted");
    const messages = requireSuccess(await core.listInboxMessages(request.context, { mailboxId, noticeId }));

    assert.deepEqual(messages.items.map((item) => item.messageId), [`active-${index}`]);
  }

  const durations = samples.map((sample) => sample.cpuMs).sort((first, second) => first - second);

  return { samples, medianCpuMs: (durations[1] + durations[2]) / 2, submissions: notices.length };
}

function requireSuccess(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error));

  return result.data;
}
