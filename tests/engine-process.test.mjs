import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sqlite from 'node:sqlite';
import * as test from 'node:test';

import { openStore } from '../packages/core/src/index.mjs';

import { cliFilePath, createFixture, runProcessWorker } from './helpers.mjs';

for (const crashPoint of ['afterAdmissionCommit', 'beforeInvocation', 'afterInvocation', 'afterResultCommit']) {
  test.test(`R03-R05 R13 R17 process SIGKILL at ${crashPoint} preserves work and bounded handoffs progress`, async (testContext) => {
    const fixture = await createFixture(testContext, { schedule: { minimumIntervalMs: 100, actionDeadlineMs: 1000, failureDelaysMs: [100], repeatDelaysMs: [1000], jitterMinimumRatio: 1 } });
    const markerFilePath = path.join(fixture.directoryPath, 'effect');
    await configureFixture(fixture, markerFilePath);
    const now = Date.now() + 100;
    const request = { operation: 'stepEngine', context: fixture.context, input: { inspectionExecutableFilePath: cliFilePath }, random: 1, now };
    const crashed = await runProcessWorker({ ...request, crashPoint });
    assert.equal(crashed.signal, 'SIGKILL', crashed.stderr || JSON.stringify(crashed.result));
    assert.equal(fs.existsSync(markerFilePath), ['afterInvocation', 'afterResultCommit'].includes(crashPoint));
    const attempts = (await fixture.call('listNotificationAttempts', { inboxId: 'recipient' })).data.items;
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].outcome, crashPoint === 'afterResultCommit' ? 'submitted' : null);
    const noticeId = attempts[0].attemptId;
    assert.equal((await fixture.call('listMessages', { inboxId: 'recipient', noticeId })).data.items[0].messageId, 'message');
    const recovered = await runProcessWorker({ ...request, now: now + 11000 });
    assert.equal(recovered.result.ok, true, JSON.stringify(recovered.result));
    assert.equal(recovered.result.data.attemptsStarted, 0);
    const store = openStore(fixture.context);
    const recoveryNotBefore = store.read((state) => state.routes.recipient.recoveryNotBefore);
    store.close();
    const waiting = await runProcessWorker({ ...request, now: now + 11050 });
    assert.equal(waiting.result.data.attemptsStarted, 0);
    const progressed = await runProcessWorker({ ...request, now: now + 11101 });
    assert.equal(progressed.result.data.attemptsStarted, 1, JSON.stringify(progressed.result));
    const reopenedStore = openStore(fixture.context);
    assert.equal(reopenedStore.read((state) => state.routes.recipient.recoveryNotBefore), recoveryNotBefore);
    reopenedStore.close();
    assert.equal((await fixture.call('listMessages', { inboxId: 'recipient' })).data.items.length, 1);
    assert.equal((await fixture.call('getMessage', { inboxId: 'recipient', messageId: 'message' })).data.metadata.readState, 'unread');
  });
}

test.test('R08 separate live processes cannot own/admit one instance concurrently', async (testContext) => {
  const fixture = await createFixture(testContext, { schedule: { actionDeadlineMs: 2000 } });
  await configureFixture(fixture, path.join(fixture.directoryPath, 'effect'));
  const markerFilePath = path.join(fixture.directoryPath, 'active');
  const request = { operation: 'stepEngine', context: fixture.context, input: { inspectionExecutableFilePath: cliFilePath } };
  const first = runProcessWorker({ ...request, deliver: 'slow', marker: markerFilePath });
  const waitingStartedAt = Date.now();
  while (!fs.existsSync(markerFilePath) && Date.now() - waitingStartedAt < 5000) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(markerFilePath));
  const second = await runProcessWorker(request);
  assert.equal(second.result.error.code, 'ENGINE_BUSY');
  const settled = await first;
  assert.equal(settled.result.data.attemptsStarted, 1);
  assert.equal((await fixture.call('listNotificationAttempts', { inboxId: 'recipient' })).data.items.length, 1);
});

test.test('R07 R16 backup rollback explicitly loses later history while saved controls persist', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createInbox', { inboxId: 'recipient' });
  await fixture.call('setFocus', { requestId: 'focus', inboxId: 'recipient', enabled: true, allowBypass: true });
  await fixture.call('setNotificationMode', { requestId: 'suppress', scope: { kind: 'inbox', inboxId: 'recipient' }, notificationMode: { mode: 'suppressed' } });
  await fixture.call('sendMessage', { messageId: 'before-backup', recipientInboxIds: ['recipient'], body: 'retained' });
  const until = new Date(Date.now() + 60000).toISOString();
  await fixture.call('setNotificationMode', { requestId: 'postpone', scope: { kind: 'messages', inboxId: 'recipient', messageIds: ['before-backup'] }, notificationMode: { mode: 'postponed', until } });
  const backupFilePath = path.join(fixture.directoryPath, 'backup.sqlite');
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);
  database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  database.close();
  fs.copyFileSync(fixture.databaseFilePath, backupFilePath);
  await fixture.call('sendMessage', { messageId: 'after-backup', recipientInboxIds: ['recipient'], body: 'later' });
  assert.equal((await fixture.call('getSendStatus', { messageId: 'after-backup' })).data.found, true);
  // All connections are closed. A restore is a deliberate rollback, not restart recovery.
  for (const suffix of ['-wal', '-shm']) fs.rmSync(fixture.databaseFilePath + suffix, { force: true });
  fs.copyFileSync(backupFilePath, fixture.databaseFilePath);
  assert.equal((await fixture.call('getSendStatus', { messageId: 'after-backup' })).data.found, false);
  assert.equal((await fixture.call('getMessage', { inboxId: 'recipient', messageId: 'after-backup' })).error.code, 'MESSAGE_NOT_FOUND');
  const inbox = (await fixture.call('getInbox', { inboxId: 'recipient' })).data;
  assert.deepEqual(inbox.focus, { enabled: true, allowBypass: true });
  assert.equal(inbox.notificationMode.mode, 'suppressed');
  assert.equal((await fixture.call('getMessage', { inboxId: 'recipient', messageId: 'before-backup' })).data.metadata.notificationMode.until, until);
});

async function configureFixture(fixture, markerFilePath) {
  await fixture.call('createInbox', { inboxId: 'recipient' });
  const configuration = await fixture.call('configureRoute', { requestId: 'route', inboxId: 'recipient', action: { kind: 'command', executableFilePath: process.execPath, arguments: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "effect")', markerFilePath], workingDirPath: fixture.directoryPath } });
  assert.equal(configuration.ok, true, JSON.stringify(configuration));
  await fixture.call('setRouteEnabled', { requestId: 'enable', inboxId: 'recipient', enabled: true });
  await fixture.call('sendMessage', { messageId: 'message', recipientInboxIds: ['recipient'], body: 'retained' });
}

test.test('R07 killed engine preserves focus, inbox suppression, and item postponement', async (testContext) => {
  const fixture = await createFixture(testContext, { schedule: { minimumIntervalMs: 100, actionDeadlineMs: 1000 } });
  await configureFixture(fixture, path.join(fixture.directoryPath, 'effect'));
  const until = new Date(Date.now() + 60000).toISOString();
  await fixture.call('setNotificationMode', { requestId: 'postpone', scope: { kind: 'messages', inboxId: 'recipient', messageIds: ['message'] }, notificationMode: { mode: 'postponed', until } });
  await fixture.call('setFocus', { requestId: 'focus', inboxId: 'recipient', enabled: true, allowBypass: true });
  await fixture.call('createInbox', { inboxId: 'quiet' });
  await fixture.call('setNotificationMode', { requestId: 'suppress', scope: { kind: 'inbox', inboxId: 'quiet' }, notificationMode: { mode: 'suppressed' } });
  await fixture.call('sendMessage', { messageId: 'bypass', recipientInboxIds: ['recipient'], body: 'wake', bypassFocus: true });
  const now = Date.now();
  const request = { operation: 'stepEngine', context: fixture.context, input: { inspectionExecutableFilePath: cliFilePath }, now };
  assert.equal((await runProcessWorker({ ...request, crashPoint: 'afterAdmissionCommit' })).signal, 'SIGKILL');
  assert.equal((await runProcessWorker({ ...request, now: now + 11000 })).result.ok, true);
  assert.deepEqual((await fixture.call('getInbox', { inboxId: 'recipient' })).data.focus, { enabled: true, allowBypass: true });
  assert.equal((await fixture.call('getInbox', { inboxId: 'quiet' })).data.notificationMode.mode, 'suppressed');
  assert.equal((await fixture.call('getMessage', { inboxId: 'recipient', messageId: 'message' })).data.metadata.notificationMode.until, until);
});
