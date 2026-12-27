import * as assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sqlite from 'node:sqlite';
import * as test from 'node:test';

import { execute, openStore } from '../packages/core/src/index.mjs';

import { createFixture, repositoryDirPath } from './helpers.mjs';

const workerFilePath = path.join(repositoryDirPath, 'tests/process-worker.mjs');

test.test('A01-A04 creation is recoverable at each durable boundary and never overwrites identity', async (testContext) => {
  const fixture = await createFixture(testContext);
  for (const crashPoint of ['afterInitializationRecord', 'afterStorageInitialization', 'afterManifestCommit']) {
    const input = { instanceId: crashPoint, manifestFilePath: path.join(fixture.directoryPath, `${crashPoint}.json`), storage: { driver: 'sqlite', options: { databaseFilePath: path.join(fixture.directoryPath, `${crashPoint}.sqlite`) } } };
    const crashed = await runWorker({ createDirect: true, input, crashPoint });
    assert.equal(crashed.signal, 'SIGKILL');
    const result = await execute('createInstance', input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal((await execute('createInstance', input)).ok, true);
    assert.equal((await execute('createInstance', { ...input, instanceId: 'different' })).ok, false);
    assert.equal(fs.statSync(input.manifestFilePath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(input.storage.options.databaseFilePath).mode & 0o777, 0o600);
  }
  await fixture.call('setInstanceSettings', { requestId: 'settings', settings: { limits: { bodyBytes: 20 } } });
  assert.equal((await execute('createInstance', fixture.input)).data.settings.limits.bodyBytes, 20);
  const wrongManifestFilePath = path.join(fixture.directoryPath, 'wrong.json');
  fs.writeFileSync(wrongManifestFilePath, JSON.stringify({ version: 1, instanceId: 'wrong', storage: fixture.input.storage }));
  assert.equal((await execute('getInstance', {}, { instanceManifestFilePath: wrongManifestFilePath })).error.code, 'INSTANCE_MISMATCH');
  assert.equal((await fixture.call('getInstance', {})).data.instanceId, 'test-instance');
});

test.test('S02 S09 R01 accepted send survives SIGKILL before response and event signaling', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createMailbox', { mailboxId: 'recipient' });
  const input = { messageId: 'crash', recipientAddresses: [{ instanceId: 'test-instance', mailboxId: 'recipient' }], body: { note: 'durable' } };
  const crashed = await runWorker({ operation: 'sendMessage', context: fixture.context, input, crashPoint: 'afterAcceptanceCommit' });
  assert.equal(crashed.signal, 'SIGKILL');
  assert.equal((await fixture.call('getSendStatus', { messageId: 'crash' })).data.sendResult.overall, 'accepted');
  assert.equal((await fixture.call('sendMessage', input)).data.overall, 'accepted');
  assert.equal((await fixture.call('listInboxMessages', { mailboxId: 'recipient' })).data.items.length, 1);
  assert.deepEqual((await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'crash' })).data.body, { note: 'durable' });
});

test.test('A05 S03-S04 I05-I06 L01 separate-process concurrent writes serialize identities and independent fields', async (testContext) => {
  const fixture = await createFixture(testContext);
  const creates = await Promise.all(Array.from({ length: 8 }, () => runWorker({ operation: 'createMailbox', context: fixture.context, input: { mailboxId: 'recipient' } })));
  assert.equal(creates.filter((result) => result.result.data.created).length, 1);
  const input = { messageId: 'same', recipientAddresses: [{ instanceId: 'test-instance', mailboxId: 'recipient' }], body: 'identical' };
  const sends = await Promise.all(Array.from({ length: 8 }, () => runWorker({ operation: 'sendMessage', context: fixture.context, input })));
  assert.ok(sends.every((result) => result.result.data.recipients[0].position === '1'));
  const conflicts = await Promise.all(['one', 'two'].map((body) => runWorker({ operation: 'sendMessage', context: fixture.context, input: { ...input, messageId: 'race', body } })));
  assert.equal(conflicts.filter((result) => result.result.ok).length, 1);
  assert.equal(conflicts.find((result) => !result.result.ok).result.error.code, 'INTENT_CONFLICT');
  await Promise.all([
    runWorker({ operation: 'setReadState', context: fixture.context, input: { requestId: 'read', mailboxId: 'recipient', messageIds: ['same'], readState: 'read' } }),
    runWorker({ operation: 'setPlacement', context: fixture.context, input: { requestId: 'archive', mailboxId: 'recipient', messageIds: ['same'], placement: 'archived' } }),
  ]);
  const message = (await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'same' })).data;
  assert.equal(message.metadata.readState, 'read');
  assert.equal(message.metadata.placement, 'archived');
  const arrivals = await Promise.all(Array.from({ length: 8 }, (_, index) => runWorker({ operation: 'sendMessage', context: fixture.context, input: { ...input, messageId: `message-${index}` } })));
  assert.equal(new Set(arrivals.map((result) => result.result.data.recipients[0].position)).size, 8);
});

test.test('R06 I02 atomic control survives kill after commit and rolls back kill inside transaction', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createMailbox', { mailboxId: 'recipient' });
  await fixture.call('sendMessage', { messageId: 'message', recipientAddresses: [{ instanceId: 'test-instance', mailboxId: 'recipient' }], body: 'retained' });
  const input = { requestId: 'mark', mailboxId: 'recipient', messageIds: ['message'], readState: 'read' };
  const rolledBack = await runWorker({ operation: 'setReadState', context: fixture.context, input, crashPoint: 'beforeMutationCommit' });
  assert.equal(rolledBack.signal, 'SIGKILL');
  assert.equal((await fixture.call('getMutationStatus', { requestId: 'mark' })).data.found, false);
  assert.equal((await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'message' })).data.metadata.readState, 'unread');
  const committed = await runWorker({ operation: 'setReadState', context: fixture.context, input, crashPoint: 'afterMutationCommit' });
  assert.equal(committed.signal, 'SIGKILL');
  assert.equal((await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'message' })).data.metadata.readState, 'read');
  assert.equal((await fixture.call('setReadState', input)).replayed, true);
});

for (const unsupportedVersion of [2, 3, 99]) test.test(`R15 unsupported schema ${unsupportedVersion} fails before modifying storage`, async (testContext) => {
  const fixture = await createFixture(testContext);
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);
  database.exec(`PRAGMA user_version=${unsupportedVersion}`);
  database.close();
  const before = fs.readFileSync(fixture.databaseFilePath);
  for (const [operation, input] of [['getInstance', {}], ['createMailbox', { mailboxId: 'refused' }], ['stepEngine', { inspectionExecutableFilePath: process.execPath }]]) {
    const result = await fixture.call(operation, input);
    assert.equal(result.error.code, 'SCHEMA_UNSUPPORTED');
    assert.equal(result.error.outcome, 'noEffect');
    assert.deepEqual(fs.readFileSync(fixture.databaseFilePath), before);
  }
});

test.test('I16 R10 disk capacity failure rejects new transaction while preserving accepted state', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createMailbox', { mailboxId: 'recipient' });
  await fixture.call('sendMessage', { messageId: 'before', recipientAddresses: [{ instanceId: 'test-instance', mailboxId: 'recipient' }], body: 'safe' });
  // SQLITE_FULL at a real database page limit exercises SQLite's capacity boundary without filling the host disk.
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);
  database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const pageCount = database.prepare('PRAGMA page_count').get().page_count;
  database.exec(`PRAGMA max_page_count=${pageCount}`);
  database.close();
  const result = await fixture.call('sendMessage', { messageId: 'full', recipientAddresses: [{ instanceId: 'test-instance', mailboxId: 'recipient' }], body: 'x'.repeat(512 * 1024) }, { openStore: (context) => openStore(context, { maxPageCount: pageCount }) });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'STORAGE_FULL');
  assert.equal(result.error.outcome, 'noEffect');
  assert.equal((await fixture.call('getSendStatus', { messageId: 'full' })).data.found, false);
  assert.equal((await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'before' })).data.body, 'safe');
});

test.test('C09 stdout failure after committed mutation leaves recoverable receipt', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createMailbox', { mailboxId: 'recipient' });
  const input = { requestId: 'focus', mailboxId: 'recipient', enabled: true };
  const failedOutput = await runWorker({ operation: 'setFocus', context: fixture.context, input, closeStdout: true });
  assert.notEqual(failedOutput.code, 0);
  assert.equal((await fixture.call('setFocus', input)).replayed, true);
  assert.equal((await fixture.call('getMailbox', { mailboxId: 'recipient' })).data.focus.enabled, true);
});

function runWorker(request) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, ['--no-warnings', workerFilePath], { env: { ...process.env, AGENT_MAIL_TEST_REQUEST: JSON.stringify(request) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      let result = null;
      try { if (stdout.trim()) result = JSON.parse(stdout); } catch { reject(new Error(stderr || stdout)); return; }
      resolve({ code, signal, result, stderr });
    });
  });
}

test.test('S10 absent status is only an observation while a separate send remains in flight', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createMailbox', { mailboxId: 'recipient' });
  const markerFilePath = path.join(fixture.directoryPath, 'paused');
  const pending = runWorker({ operation: 'sendMessage', input: { messageId: 'in-flight', recipientAddresses: [{ instanceId: 'test-instance', mailboxId: 'recipient' }], body: 'later' }, context: fixture.context, pauseBeforeAcceptance: true, marker: markerFilePath });
  const startedAt = Date.now();
  while (!fs.existsSync(markerFilePath) && Date.now() - startedAt < 5000) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(markerFilePath));
  assert.equal((await fixture.call('getSendStatus', { messageId: 'in-flight' })).data.found, false);
  assert.equal((await pending).result.data.overall, 'accepted');
  assert.equal((await fixture.call('getSendStatus', { messageId: 'in-flight' })).data.found, true);
});

test.test('S11 uncertain commit returns recovery cue and replay converges to durable acceptance', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createMailbox', { mailboxId: 'recipient' });
  const input = { messageId: 'uncertain', recipientAddresses: [{ instanceId: 'test-instance', mailboxId: 'recipient' }], body: 'retained' };
  const result = await fixture.call('sendMessage', input, { fault: () => { throw new Error('Injected loss after commit'); } });
  assert.equal(result.error.outcome, 'unknown');
  assert.deepEqual(result.error.details.statusQuery, { operation: 'getSendStatus', input: { messageId: 'uncertain' } });
  assert.equal((await fixture.call('sendMessage', input)).data.overall, 'accepted');
  assert.equal((await fixture.call('listInboxMessages', { mailboxId: 'recipient' })).data.items.length, 1);
});

test.test('I06 competing same-field writes have a definite receipt revision order', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createMailbox', { mailboxId: 'recipient' });
  await fixture.call('sendMessage', { messageId: 'message', recipientAddresses: [{ instanceId: 'test-instance', mailboxId: 'recipient' }], body: 'retained' });
  const results = await Promise.all(['read', 'unread'].map((readState) => runWorker({ operation: 'setReadState', context: fixture.context, input: { requestId: readState, mailboxId: 'recipient', messageIds: ['message'], readState } })));
  assert.ok(results.every((result) => result.result.ok));
  const latest = results.map((result) => result.result.data).sort((first, second) => Number(second.resources[0].revision) - Number(first.resources[0].revision))[0];
  const message = (await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'message' })).data;
  assert.equal(message.metadata.readState, latest.resources[0].changedFields.readState);
  assert.equal(message.metadata.revision, latest.resources[0].revision);
});
