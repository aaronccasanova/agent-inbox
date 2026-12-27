import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as performanceHooks from 'node:perf_hooks';
import * as sqlite from 'node:sqlite';
import * as url from 'node:url';

import { execute, startEngine } from '../packages/core/src/index.mjs';
import { executeOperation } from '../packages/core/src/operations.mjs';
import { normalizeInput } from '../packages/core/src/schema.mjs';
import { openStore } from '../packages/core/src/storage.mjs';

const scriptFilePath = url.fileURLToPath(import.meta.url);
const projectDirPath = path.resolve(path.dirname(scriptFilePath), '..');
const historyCount = 10000;
const bodyBytes = 1024;
const pendingMessageIds = Array.from({ length: 16 }, (_, index) => `pending-${index}`);
const clientOperationCount = 60;
const workloadDeadlineMs = 60000;

export async function verifyWorkerProgress() {
  const fixtureDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mail-worker-progress-'));
  const databaseFilePath = path.join(fixtureDirPath, 'state.sqlite');
  const context = { instanceManifestFilePath: path.join(fixtureDirPath, 'instance.json') };
  const children = [];
  let observationDatabase;

  const report = {
    measuredAt: new Date().toISOString(),
    sourceCommit: childProcess.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: projectDirPath, encoding: 'utf8' }).trim(),
    sourceDigest: getSourceDigest(),
    harnessDigest: crypto.createHash('sha256').update(fs.readFileSync(scriptFilePath)).digest('hex'),
    workingTreeDirty: Boolean(childProcess.execFileSync('git', ['status', '--porcelain'], { cwd: projectDirPath, encoding: 'utf8' }).trim()),
    environment: { platform: process.platform, architecture: process.arch, osRelease: os.release(), cpu: os.cpus()[0].model, node: process.version },
    workload: { historyCount, bodyBytes, pendingCommitments: pendingMessageIds.length, clientOperationCount, workloadDeadlineMs, settings: 'defaults', clock: 'real', engineStarts: 1 },
    heartbeatObservations: [],
    workCompletedAtMs: null,
    failures: [],
  };

  try {
    requireSuccess(await execute('createInstance', {
      instanceId: 'worker-progress', manifestFilePath: context.instanceManifestFilePath,
      storage: { driver: 'sqlite', options: { databaseFilePath } },
    }));

    for (const mailboxId of ['sender', 'recipient']) requireSuccess(await execute('createMailbox', { mailboxId }, context));

    report.seed = seedHistory(context);

    const sender = spawnWorker({ context, kind: 'sender' });
    children.push(sender);
    await sender.ready;
    sender.process.send({ action: 'start' });
    report.sender = await sender.completion;

    if (report.sender.code !== 0) throw new Error(`Commitment sender failed: ${JSON.stringify(report.sender)}`);

    observationDatabase = new sqlite.DatabaseSync(databaseFilePath, { readOnly: true });
    observationDatabase.exec('PRAGMA busy_timeout=1000');
    report.environment.sqlite = observationDatabase.prepare('SELECT sqlite_version() AS version').get().version;
    report.before = readProgress(observationDatabase);

    const engine = spawnWorker({ context, kind: 'engine' });
    const clients = ['send', 'readState', 'page'].map((kind) => spawnWorker({ context, kind }));
    children.push(engine, ...clients);
    await Promise.all([engine.ready, ...clients.map((client) => client.ready)]);

    const startedAt = performanceHooks.performance.now();
    for (const child of [engine, ...clients]) child.process.send({ action: 'start' });

    while (performanceHooks.performance.now() - startedAt < workloadDeadlineMs) {
      const progress = readProgress(observationDatabase);
      const lastObservation = report.heartbeatObservations.at(-1);

      if (progress.engine.ownerId && (lastObservation?.lastHeartbeatAt !== progress.engine.lastHeartbeatAt || lastObservation?.ownerId !== progress.engine.ownerId || lastObservation?.ownerEpoch !== progress.engine.ownerEpoch)) {
        report.heartbeatObservations.push({
          elapsedMs: performanceHooks.performance.now() - startedAt,
          observedAt: new Date().toISOString(),
          ownerId: progress.engine.ownerId,
          ownerEpoch: progress.engine.ownerEpoch,
          lastHeartbeatAt: progress.engine.lastHeartbeatAt,
          leaseUntil: progress.engine.leaseUntil,
          settledCount: progress.settledCount,
        });
      }

      if (clients.every((client) => client.finished) && progress.settledCount === pendingMessageIds.length) {
        const clientResults = await Promise.all(clients.map((client) => client.completion));
        const elapsedMs = performanceHooks.performance.now() - startedAt;

        if (report.workCompletedAtMs === null && elapsedMs < workloadDeadlineMs && clientResults.every((client) => client.code === 0 && client.result?.completed === clientOperationCount)) {
          report.workCompletedAtMs = elapsedMs;
        }

        if (elapsedMs >= 12000) break;
      }

      if (engine.finished) break;

      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    report.beforeStop = readProgress(observationDatabase);
    if (engine.process.connected) engine.process.send({ action: 'stop' });

    report.engine = await engine.completion;
    report.clients = await Promise.all(clients.map((client) => client.completion));
    report.elapsedMs = performanceHooks.performance.now() - startedAt;
    report.after = readProgress(observationDatabase);
    observationDatabase.close();
    observationDatabase = null;

    const store = openStore(context);
    try {
      report.receipts = store.read((state) => pendingMessageIds.map((messageId) => {
        const record = state.sends[messageId];
        const recipient = record.recipients[0];
        const item = state.messages.recipient[messageId];

        return {
          messageId,
          status: recipient.status,
          evidence: recipient.evidence,
          attemptId: recipient.attemptId,
          attemptCount: recipient.attemptCount,
          receiptMatchesCopy: Boolean(item && recipient.receipt?.status === 'accepted'
            && recipient.receipt.digest === record.digest
            && recipient.receipt.position === item.metadata.position
            && recipient.receipt.acceptedAt === item.metadata.acceptedAt
            && recipient.receipt.instanceId === state.instance.instanceId
            && recipient.receipt.mailboxId === 'recipient'),
          bodyMatches: Boolean(item && JSON.stringify(state.loadBody(item.bodyRef)) === JSON.stringify(`pending-body-${messageId}`)),
        };
      }));
    } finally { store.close(); }

    report.sourceDigestAfter = getSourceDigest();
    report.failures = getFailures(report);
    return report;
  } finally {
    observationDatabase?.close();
    for (const child of children) if (!child.finished) child.process.kill('SIGKILL');
    await Promise.all(children.map((child) => child.completion));
    fs.rmSync(fixtureDirPath, { recursive: true, force: true });
  }
}

function seedHistory(context) {
  const store = openStore({ ...context, deadlineMs: 300000 });
  const startedAt = performanceHooks.performance.now();
  let seed;

  try {
    seed = store.transact((state) => {
      for (let index = 0; index < historyCount; index += 1) {
        const prefix = `history-${index}:`;
        const input = normalizeInput('sendMessage', {
          messageId: `history-${index}`, senderMailboxId: 'sender', recipientAddresses: [{ instanceId: 'worker-progress', mailboxId: 'recipient' }],
          body: prefix + 'x'.repeat(bodyBytes - Buffer.byteLength(prefix) - 2), quiet: true,
        });

        executeOperation(state, 'sendMessage', input, { now: '2026-01-01T00:00:00.000Z' });
      }

      return {
        retainedHistoryCount: Object.keys(state.sends).length,
        acceptedHistoryCount: Object.values(state.sends).filter((record) => record.recipients[0].status === 'accepted').length,
        retainedBodyCount: Object.keys(state.bodySizes).length,
        retainedBodyBytes: state.bodyBytesTotal,
        everyBodySizeMatches: Object.values(state.bodySizes).every((size) => size === bodyBytes),
      };
    });
  } finally { store.close(); }

  return { ...seed, elapsedMs: performanceHooks.performance.now() - startedAt };
}

function spawnWorker(request) {
  const processHandle = childProcess.spawn(process.execPath, ['--no-warnings', scriptFilePath], {
    cwd: projectDirPath,
    env: { ...process.env, AGENT_MAIL_PROGRESS_WORKER: JSON.stringify(request) },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const worker = { process: processHandle, finished: false };
  let diagnostic = '';
  let result = null;
  let resolveReady;

  worker.ready = new Promise((resolve) => { resolveReady = resolve; });
  worker.completion = new Promise((resolve) => {
    const timer = setTimeout(() => processHandle.kill('SIGKILL'), 90000);

    processHandle.stderr.on('data', (chunk) => { diagnostic += chunk; });
    processHandle.on('message', (message) => {
      if (message.event === 'ready') resolveReady();
      if (message.event === 'result') result = message.result;
    });
    processHandle.once('error', (error) => { diagnostic += error.message; });
    processHandle.once('close', (code, signal) => {
      clearTimeout(timer);
      worker.finished = true;
      resolveReady();
      if (diagnostic) process.stderr.write(`[${request.kind}] ${diagnostic}\n`);

      resolve({ kind: request.kind, code, signal, diagnostic: diagnostic ? 'Worker diagnostics were written to stderr.' : '', result });
    });
  });

  return worker;
}

function readProgress(database) {
  database.exec('BEGIN');

  try {
    const state = JSON.parse(database.prepare('SELECT content FROM state WHERE id=1').get().content);
    const recipients = pendingMessageIds.map((messageId) => JSON.parse(database.prepare("SELECT content FROM records WHERE collection='sends' AND record_key=?").get(messageId).content).recipients[0]);
    const result = {
      engine: { ownerId: state.engine.ownerId, ownerEpoch: state.engine.ownerEpoch, leaseUntil: state.engine.leaseUntil, lastHeartbeatAt: state.engine.lastHeartbeatAt, status: state.engine.status },
      settledCount: recipients.filter((recipient) => recipient.status === 'accepted').length,
      unresolvedCount: recipients.filter((recipient) => recipient.status === 'unresolved').length,
      attemptCount: recipients.reduce((total, recipient) => total + recipient.attemptCount, 0),
    };

    database.exec('COMMIT');
    return result;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function getFailures(report) {
  const failures = [];
  const started = report.engine.result?.started;
  const completion = report.engine.result?.completion;
  const observations = report.heartbeatObservations;

  if (report.sourceDigest !== report.sourceDigestAfter) failures.push('Runtime source must remain unchanged throughout the workload.');
  if (report.seed.retainedHistoryCount !== historyCount || report.seed.acceptedHistoryCount !== historyCount || report.seed.retainedBodyCount !== historyCount || report.seed.retainedBodyBytes !== historyCount * bodyBytes || !report.seed.everyBodySizeMatches) failures.push('The fixture must retain 10000 distinct accepted histories with 1024-byte bodies.');
  if (report.sender.result?.committed !== pendingMessageIds.length || report.before.unresolvedCount !== pendingMessageIds.length || report.before.attemptCount !== 0) failures.push('The exited sender must leave 16 unattempted durable commitments.');
  if (report.engine.code !== 0 || !completion?.ok || completion.data?.reason !== 'requested') failures.push('The sole default foreground engine must stop cleanly on request.');
  if (report.clients.some((client) => client.code !== 0 || client.result?.completed !== clientOperationCount)) failures.push('All three independent clients must complete their 60 operations.');
  if (report.workCompletedAtMs === null || report.workCompletedAtMs >= workloadDeadlineMs) failures.push('All clients and all 16 settlements must complete before the workload observation deadline.');
  if (report.beforeStop.settledCount !== pendingMessageIds.length || report.after.settledCount !== pendingMessageIds.length) failures.push('All 16 original commitments must settle before stopping the worker.');
  if (report.receipts.some((receipt) => receipt.status !== 'accepted' || receipt.evidence !== 'terminal' || receipt.attemptId !== null || !receipt.receiptMatchesCopy || !receipt.bodyMatches)) failures.push('Every sender receipt must match the retained recipient copy with no active claim.');
  if (report.after.engine.ownerEpoch !== '1' || report.after.engine.ownerId !== null || report.after.engine.status !== 'stopped') failures.push('One owner epoch must finish without replacement or restart.');
  if (!started?.ownerId || observations.length < 2 || observations.some((observation) => observation.ownerId !== started.ownerId || observation.ownerEpoch !== started.ownerEpoch)) failures.push('At least two heartbeat observations must belong to the same foreground owner and epoch.');
  if (!observations.some((observation) => Date.parse(observation.lastHeartbeatAt) > Date.parse(started?.lastHeartbeatAt) && Date.parse(observation.leaseUntil) > Date.parse(observation.observedAt))) failures.push('The observed owner must renew its unexpired lease after acquisition.');

  return failures;
}

async function runWorker(request) {
  const start = new Promise((resolve) => process.once('message', resolve));
  process.send({ event: 'ready' });
  await start;

  if (request.kind === 'engine') {
    let handle;
    let stopRequested = false;

    process.on('message', (message) => {
      if (message.action !== 'stop') return;
      stopRequested = true;
      handle?.stop().catch(() => {});
    });

    handle = await startEngine(request.context, { inspectionExecutableFilePath: process.execPath });
    if (stopRequested) handle.stop().catch(() => {});

    const started = { ...handle.started };
    const completion = await handle.completion;

    delete started.inspectionExecutableFilePath;
    if (completion.data?.engineObservation) delete completion.data.engineObservation.inspectionExecutableFilePath;

    return { started, completion };
  }

  const store = openStore(request.context);
  let completed = 0;

  try {
    const operationCount = request.kind === 'sender' ? pendingMessageIds.length : clientOperationCount;

    for (let index = 0; index < operationCount; index += 1) {
      let result;

      if (request.kind === 'sender') {
        result = await execute('sendMessage', {
          messageId: pendingMessageIds[index], senderMailboxId: 'sender', recipientAddresses: [{ instanceId: 'worker-progress', mailboxId: 'recipient' }], body: `pending-body-${pendingMessageIds[index]}`, quiet: true,
        }, store, { recipientAvailability: () => ({ code: 'STORAGE_UNAVAILABLE', evidence: 'notAccepted' }) });
        if (result.data?.overall !== 'unresolved') throw new Error(`Expected durable pending commitment: ${JSON.stringify(result)}`);
      }
      if (request.kind === 'send') result = await execute('sendMessage', { messageId: `load-${index}`, senderMailboxId: 'sender', recipientAddresses: [{ instanceId: 'worker-progress', mailboxId: 'recipient' }], body: `load-${index}` + 'y'.repeat(1000), quiet: true }, store);
      if (request.kind === 'readState') result = await execute('setReadState', { requestId: `read-${index}`, mailboxId: 'recipient', messageIds: ['history-0'], readState: index % 2 ? 'read' : 'unread' }, store);
      if (request.kind === 'page') {
        result = await execute('listOutboxMessages', { mailboxId: 'sender', limit: 100 }, store);
        if (result.data?.items.length !== 100) throw new Error('Expected 100 outbox page candidates.');
      }

      requireSuccess(result);
      completed += 1;
    }

    return request.kind === 'sender' ? { committed: completed } : { completed };
  } finally { store.close(); }
}

function requireSuccess(result) {
  if (!result?.ok) throw new Error(JSON.stringify(result?.error ?? result));
}

function getSourceDigest() {
  const hash = crypto.createHash('sha256');
  const sourceDirPath = path.join(projectDirPath, 'packages/core/src');

  for (const fileName of fs.readdirSync(sourceDirPath).filter((name) => name.endsWith('.mjs')).sort()) {
    hash.update(fileName);
    hash.update(fs.readFileSync(path.join(sourceDirPath, fileName)));
  }

  return hash.digest('hex');
}

if (process.env.AGENT_MAIL_PROGRESS_WORKER) {
  try {
    const result = await runWorker(JSON.parse(process.env.AGENT_MAIL_PROGRESS_WORKER));
    await new Promise((resolve) => process.send({ event: 'result', result }, resolve));
  } catch (error) {
    process.stderr.write(`${error.stack}\n`);
    process.exitCode = 1;
  } finally { process.disconnect(); }
} else if (process.argv[1] && path.resolve(process.argv[1]) === scriptFilePath) {
  const report = await verifyWorkerProgress();
  const content = `${JSON.stringify(report, null, 2)}\n`;

  if (process.argv[2]) fs.writeFileSync(path.resolve(process.argv[2]), content);
  process.stdout.write(content);
  if (report.failures.length) process.exitCode = 1;
}
