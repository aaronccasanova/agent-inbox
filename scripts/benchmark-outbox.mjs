import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as performanceHooks from 'node:perf_hooks';
import * as sqlite from 'node:sqlite';
import * as url from 'node:url';

import { execute } from '../packages/core/src/index.mjs';
import { executeOperation } from '../packages/core/src/operations.mjs';
import { normalizeInput } from '../packages/core/src/schema.mjs';
import { openStore } from '../packages/core/src/storage.mjs';

const scriptFilePath = url.fileURLToPath(import.meta.url);
const operationKinds = ['send', 'readState', 'ownership', 'page'];
const workerCount = 4;
const samplesPerWorker = 10;
const warmupPerWorker = 2;

if (process.env.AGENT_MAIL_BENCHMARK_WORKER) await runWorker(JSON.parse(process.env.AGENT_MAIL_BENCHMARK_WORKER));
else await runBenchmark();

async function runBenchmark() {
  const outputFilePath = process.argv[2] ? path.resolve(process.argv[2]) : null;
  const counts = process.argv[3] ? process.argv[3].split(',').map(Number) : [100, 1000, 10000];
  const benchmarkDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mail-benchmark-'));
  const versionDatabase = new sqlite.DatabaseSync(':memory:');
  const sqliteVersion = versionDatabase.prepare('SELECT sqlite_version() AS version').get().version;
  versionDatabase.close();
  const results = { measuredAt: new Date().toISOString(), ...getSourceProvenance(), completed: false, environment: { platform: process.platform, architecture: process.arch, osRelease: os.release(), cpu: os.cpus()[0].model, cpuCount: os.cpus().length, memoryBytes: os.totalmem(), node: process.version, sqlite: sqliteVersion }, workerCount, samplesPerWorker, warmupPerWorker, workloads: [] };

  try {
    for (const count of counts) {
      const bodyBytes = count === 10000 ? 1024 : 16384;
      const instanceDirPath = path.join(benchmarkDirPath, String(count));
      const context = { instanceManifestFilePath: path.join(instanceDirPath, 'instance.json'), defaultMailboxId: 'sender', deadlineMs: 300000 };
      const databaseFilePath = path.join(instanceDirPath, 'state.sqlite');
      requireSuccess(await execute('createInstance', { instanceId: 'benchmark', manifestFilePath: context.instanceManifestFilePath, storage: { driver: 'sqlite', options: { databaseFilePath } } }));
      requireSuccess(await execute('createMailbox', { mailboxId: 'sender' }, context));
      requireSuccess(await execute('createMailbox', { mailboxId: 'recipient' }, context));
      const store = openStore(context);
      const seedStartedAt = performanceHooks.performance.now();
      store.transact((state) => {
        for (let index = 0; index < count; index += 1) {
          const prefix = `body-${index}:`;
          const body = prefix + 'x'.repeat(bodyBytes - Buffer.byteLength(prefix) - 2);
          const input = normalizeInput('sendMessage', { messageId: `seed-${index}`, senderMailboxId: 'sender', recipientAddresses: [{ instanceId: 'benchmark', mailboxId: 'recipient' }], body, quiet: true });
          executeOperation(state, 'sendMessage', input, { now: '2026-01-01T00:00:00.000Z' });
        }
      });
      store.close();
      const seedMs = performanceHooks.performance.now() - seedStartedAt;
      const workload = { retainedHistoryCount: count, bodyBytes, seedMs, criterionP95Ms: count === 10000 ? 1000 : 250, operations: {} };
      process.stderr.write(`Seeded ${count} histories in ${Math.round(seedMs)} ms.\n`);

      for (const kind of operationKinds) {
        const workerMeasurements = await Promise.all(Array.from({ length: workerCount }, (_, worker) => spawnWorker({ context, kind, worker, count, bodyBytes })));
        workload.operations[kind] = summarizeOperation(workerMeasurements);
        process.stderr.write(`${count} ${kind} p95=${workload.operations[kind].p95Ms.toFixed(2)} ms\n`);
      }
      const database = new sqlite.DatabaseSync(databaseFilePath, { readOnly: true });
      workload.retainedUniqueBodyBytes = database.prepare('SELECT sum(byte_count) AS size FROM bodies').get().size;
      workload.metadataRecordCount = database.prepare('SELECT count(*) AS count FROM records').get().count;
      database.close();
      workload.databaseBytes = fs.statSync(databaseFilePath).size;
      workload.walBytes = fs.existsSync(databaseFilePath + '-wal') ? fs.statSync(databaseFilePath + '-wal').size : 0;
      workload.passed = Object.values(workload.operations).every((measurement) => measurement.p95Ms <= workload.criterionP95Ms);
      workload.passedIncludingWarmups = Object.values(workload.operations).every((measurement) => measurement.includingWarmups.p95Ms <= workload.criterionP95Ms);
      results.workloads.push(workload);
      if (outputFilePath) fs.writeFileSync(outputFilePath, `${JSON.stringify(results, null, 2)}\n`);
    }
    results.completed = true;
  } finally {
    try {
      const sourceProvenanceAfter = getSourceProvenance();

      results.finishedAt = new Date().toISOString();
      results.sourceCommitAfter = sourceProvenanceAfter.sourceCommit;
      results.sourceDigestAfter = sourceProvenanceAfter.sourceDigest;
      results.workingTreeDirtyAfter = sourceProvenanceAfter.workingTreeDirty;
      results.harnessDigestAfter = sourceProvenanceAfter.harnessDigest;
      results.sourceUnchanged = results.sourceCommit === results.sourceCommitAfter
        && results.sourceDigest === results.sourceDigestAfter
        && results.harnessDigest === results.harnessDigestAfter;
      if (!results.completed || !results.sourceUnchanged || results.workloads.some((workload) => !workload.passed)) process.exitCode = 1;

      const resultsContent = `${JSON.stringify(results, null, 2)}\n`;

      // Replace interim checkpoints with final provenance even when a gate fails.
      if (outputFilePath) fs.writeFileSync(outputFilePath, resultsContent);
      process.stdout.write(resultsContent);
    } finally {
      fs.rmSync(benchmarkDirPath, { recursive: true, force: true });
    }
  }
}

async function runWorker(request) {
  const store = openStore(request.context);
  const measurements = [];
  try {
    for (let sample = -warmupPerWorker; sample < samplesPerWorker; sample += 1) {
      const identifier = `${request.worker}-${sample + warmupPerWorker}`;
      const startedAt = performanceHooks.performance.now();
      if (request.kind === 'send') requireSuccess(await execute('sendMessage', { messageId: `measurement-${identifier}`, senderMailboxId: 'sender', recipientAddresses: [{ instanceId: 'benchmark', mailboxId: 'recipient' }], body: `measured-${identifier}:` + 'y'.repeat(request.bodyBytes - Buffer.byteLength(`measured-${identifier}:`) - 2), quiet: true }, store));
      if (request.kind === 'readState') requireSuccess(await execute('setReadState', { requestId: `read-${identifier}`, mailboxId: 'recipient', messageIds: [`seed-${request.worker}`], readState: sample % 2 === 0 ? 'read' : 'unread' }, store));
      if (request.kind === 'ownership') store.transact((state) => {
        state.engine.ownerEpoch = String(BigInt(state.engine.ownerEpoch) + 1n);
        state.engine.lastHeartbeatAt = new Date().toISOString();
        state.sends[`seed-${request.worker}`].revision = String(BigInt(state.sends[`seed-${request.worker}`].revision) + 1n);
      });
      if (request.kind === 'page') {
        const result = await execute('listOutboxMessages', { mailboxId: 'sender', limit: 100 }, store);
        requireSuccess(result);
        if (result.data.items.length !== 100) throw new Error('Benchmark page did not contain 100 candidates.');
      }
      measurements.push({ worker: request.worker, sample: sample + warmupPerWorker, phase: sample < 0 ? 'warmup' : 'measured', durationMs: performanceHooks.performance.now() - startedAt });
    }
    process.stdout.write(JSON.stringify(measurements));
  } finally {
    store.close();
  }
}

function spawnWorker(request) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, ['--no-warnings', scriptFilePath], { env: { ...process.env, AGENT_MAIL_BENCHMARK_WORKER: JSON.stringify(request) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let diagnostic = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { diagnostic += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code !== 0) return reject(new Error(diagnostic || `Benchmark worker exited ${code}.`));
      try { resolve(JSON.parse(output)); } catch (error) { reject(error); }
    });
  });
}

function summarizeOperation(workerMeasurements) {
  const measurements = workerMeasurements.flat();
  const measured = measurements.filter((measurement) => measurement.phase === 'measured');

  return {
    ...summarizeMeasurements(measured),
    includingWarmups: summarizeMeasurements(measurements),
    clients: workerMeasurements.map((clientMeasurements, worker) => ({
      worker,
      measured: summarizeMeasurements(clientMeasurements.filter((measurement) => measurement.phase === 'measured')),
      includingWarmups: summarizeMeasurements(clientMeasurements),
    })),
    measurements,
  };
}

function summarizeMeasurements(measurements) {
  const durations = measurements.map((measurement) => measurement.durationMs).sort((first, second) => first - second);

  return { samples: durations.length, p50Ms: percentile(durations, 0.5), p95Ms: percentile(durations, 0.95), maximumMs: durations.at(-1) };
}

function requireSuccess(result) {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
}

function percentile(values, fraction) {
  return values[Math.ceil(values.length * fraction) - 1];
}

function getSourceProvenance() {
  return {
    sourceCommit: childProcess.execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    sourceDigest: getSourceDigest(),
    workingTreeDirty: childProcess.execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0,
    harnessDigest: crypto.createHash('sha256').update(fs.readFileSync(scriptFilePath)).digest('hex'),
  };
}

function getSourceDigest() {
  const digest = crypto.createHash('sha256');
  for (const directory of ['packages/core/src', 'packages/cli/src', 'scripts']) {
    for (const name of fs.readdirSync(directory, { recursive: true }).filter((name) => name.endsWith('.mjs')).sort()) {
      digest.update(directory + '/' + name + '\0');
      digest.update(fs.readFileSync(path.join(directory, name)));
    }
  }
  return digest.digest('hex');
}
