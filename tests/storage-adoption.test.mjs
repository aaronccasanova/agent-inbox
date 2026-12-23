import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sqlite from 'node:sqlite';
import * as test from 'node:test';

import { execute } from '../packages/core/src/index.mjs';
import { fingerprint } from '../packages/core/src/json.mjs';
import { getIncomingReceipt } from '../packages/core/src/outbox.mjs';
import { defaults } from '../packages/core/src/settings.mjs';
import { openStore } from '../packages/core/src/storage.mjs';

import { createFixture } from './helpers.mjs';

const optionalStorageObjects = [
  ['bodies_reference_size', 'index'],
  ['record_change_clock', 'table'],
  ['record_change_events', 'table'],
  ['record_change_insert', 'trigger'],
  ['record_change_update', 'trigger'],
  ['record_change_delete', 'trigger'],
];

test.test('O16: sender and recipient retain independent references to immutable content', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createInbox', { inboxId: 'sender' });
  await fixture.call('createInbox', { inboxId: 'recipient' });
  const body = { text: 'retained-content-marker', nested: ['exact', 42] };
  const sent = await fixture.call('sendMessage', { messageId: 'message', senderInboxId: 'sender', recipientInboxIds: ['recipient'], body });
  assert.equal(sent.data.overall, 'accepted');

  const database = new sqlite.DatabaseSync(fixture.databaseFilePath, { readOnly: true });
  assert.equal(database.prepare('SELECT count(*) AS count FROM bodies').get().count, 1);
  assert.equal(database.prepare("SELECT count(*) AS count FROM records WHERE content LIKE '%retained-content-marker%'").get().count, 0);
  database.close();

  const route = await fixture.call('configureRoute', { requestId: 'route-body-ref', inboxId: 'recipient', action: { kind: 'command', executableFilePath: process.execPath, arguments: [], workingDirPath: fixture.directoryPath, environment: { bodyRef: fingerprint(body) } } });
  assert.equal(route.ok, true);
  await fixture.call('deleteMessages', { requestId: 'delete', inboxId: 'recipient', messageIds: ['message'] });
  assert.deepEqual((await fixture.call('getOutgoingMessage', { inboxId: 'sender', messageId: 'message' })).data.body, body);
  const pruned = await fixture.call('pruneOutgoingMessage', { requestId: 'prune', inboxId: 'sender', messageId: 'message' });
  assert.equal(pruned.ok, true, JSON.stringify(pruned));
  const inspection = await fixture.call('getOutgoingMessage', { inboxId: 'sender', messageId: 'message' });
  assert.equal(inspection.data.contentAvailable, false);
  assert.equal((await fixture.call('sendMessage', { messageId: 'message', senderInboxId: 'sender', recipientInboxIds: ['recipient'], body })).data.overall, 'accepted');
  assert.equal((await fixture.call('getMessage', { inboxId: 'recipient', messageId: 'message' })).error.code, 'MESSAGE_NOT_FOUND');
  const afterPruning = new sqlite.DatabaseSync(fixture.databaseFilePath, { readOnly: true });
  assert.equal(afterPruning.prepare('SELECT count(*) AS count FROM bodies').get().count, 0);
  afterPruning.close();
});

test.test('O18: body capacity rejects new commitments without erasing existing obligations', async (testContext) => {
  const fixture = await createFixture(testContext, { limits: { retainedBodyBytes: 32 } });
  await fixture.call('createInbox', { inboxId: 'sender' });
  await fixture.call('createInbox', { inboxId: 'recipient' });
  const input = { messageId: 'first', senderInboxId: 'sender', recipientInboxIds: ['recipient'], body: 'retained' };
  assert.equal((await fixture.call('sendMessage', input, { recipientAvailability: () => ({ code: 'TEMPORARY_TEST_UNAVAILABLE', evidence: 'notAccepted' }) })).data.outgoingRecorded, true);
  const capacity = await fixture.call('sendMessage', { ...input, messageId: 'second', body: 'x'.repeat(40) });
  assert.equal(capacity.error.code, 'CAPACITY_EXCEEDED');
  assert.equal((await fixture.call('getSendStatus', { messageId: 'second' })).data.found, false);
  assert.equal((await fixture.call('getOutgoingMessage', { inboxId: 'sender', messageId: 'first' })).data.body, 'retained');
  assert.equal((await fixture.call('sendMessage', input)).data.overall, 'accepted');
});

test.test('O23: offline migration preserves v1 facts without inventing recoverable outgoing history', async (testContext) => {
  const fixture = await createFixture(testContext);
  const sourceManifestFilePath = path.join(fixture.directoryPath, 'legacy.json');
  const sourceDatabaseFilePath = path.join(fixture.directoryPath, 'legacy.sqlite');
  createLegacySnapshot(sourceManifestFilePath, sourceDatabaseFilePath);
  const sourceBefore = fs.readFileSync(sourceDatabaseFilePath);
  const sourceManifestBefore = fs.readFileSync(sourceManifestFilePath);
  const rejectedOpen = await execute('getInstance', {}, { instanceManifestFilePath: sourceManifestFilePath });
  assert.equal(rejectedOpen.error.code, 'SCHEMA_UNSUPPORTED');

  const input = { sourceManifestFilePath, targetManifestFilePath: path.join(fixture.directoryPath, 'migrated.json'), targetDatabaseFilePath: path.join(fixture.directoryPath, 'migrated.sqlite') };
  const migrated = await execute('migrateInstance', input);
  assert.equal(migrated.ok, true, JSON.stringify(migrated));
  assertStorageAccelerators(input.targetDatabaseFilePath);
  assert.deepEqual(fs.readFileSync(sourceManifestFilePath), sourceManifestBefore);
  assert.equal(migrated.data.legacySendCount, 1);
  assert.equal(migrated.data.quarantined, false);
  assert.deepEqual(fs.readFileSync(sourceDatabaseFilePath), sourceBefore);
  const context = { instanceManifestFilePath: input.targetManifestFilePath };
  assert.equal((await execute('getMessage', { inboxId: 'recipient', messageId: 'old-message' }, context)).data.body, 'legacy exact content');
  const reply = await execute('resolveReply', { inboxId: 'recipient', messageId: 'old-message' }, context);
  assert.equal(reply.error.code, 'NO_REPLY_DESTINATION');
  assert.equal(reply.error.outcome, 'noEffect');
  const status = await execute('getSendStatus', { messageId: 'old-message' }, context);
  assert.equal(status.data.sendResult.overall, 'accepted');
  assert.equal(status.data.sendResult.outgoingRecorded, false);
  assert.equal(status.data.sendResult.historicalContentUnavailable, true);
  assert.equal((await execute('listOutgoingMessages', { inboxId: 'recipient' }, context)).data.items.length, 0);
  assert.equal((await execute('sendMessage', { messageId: 'old-message', senderInboxId: 'recipient', recipientInboxIds: ['recipient'], body: 'legacy exact content' }, context)).error.code, 'HISTORY_UNAVAILABLE');
  assert.equal((await execute('migrateInstance', input)).error.code, 'INSTANCE_MISMATCH');
});

test.test('O21/O22: restoring older history rotates generation and blocks sender and receiver replay', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createInbox', { inboxId: 'sender' });
  await fixture.call('createInbox', { inboxId: 'recipient' });
  const accepted = await fixture.call('sendMessage', { messageId: 'historical', senderInboxId: 'sender', recipientInboxIds: ['recipient'], body: 'accepted before backup' });
  assert.equal(accepted.data.overall, 'accepted');
  assert.equal((await fixture.call('deleteMessages', { requestId: 'delete-historical-copy', inboxId: 'recipient', messageIds: ['historical'] })).ok, true);
  const sendInput = { messageId: 'uncertain', senderInboxId: 'sender', recipientInboxIds: ['recipient'], body: 'recoverable' };
  await fixture.call('sendMessage', sendInput, { recipientAvailability: () => ({ evidence: 'unknown', code: 'TEST_UNKNOWN' }) });
  const store = openStore(fixture.context);
  const originalGeneration = store.read((state) => state.instance.recoveryGeneration);
  const originalReceipt = store.read((state) => getIncomingReceipt(state, { originInstanceId: state.instance.instanceId, messageId: 'historical', inboxId: 'recipient' }));
  store.close();
  const backupDatabaseFilePath = path.join(fixture.directoryPath, 'before-cancellation.sqlite');
  const backupManifestFilePath = path.join(fixture.directoryPath, 'before-cancellation.json');
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);
  database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  database.close();
  fs.copyFileSync(fixture.databaseFilePath, backupDatabaseFilePath);
  const backupManifest = JSON.parse(fs.readFileSync(fixture.context.instanceManifestFilePath, 'utf8'));
  backupManifest.storage.options.databaseFilePath = backupDatabaseFilePath;
  fs.writeFileSync(backupManifestFilePath, JSON.stringify(backupManifest));
  const sourceDatabaseBefore = fs.readFileSync(backupDatabaseFilePath);
  const sourceManifestBefore = fs.readFileSync(backupManifestFilePath);
  assert.equal((await fixture.call('cancelOutgoingMessage', { requestId: 'later-cancellation', inboxId: 'sender', messageId: 'uncertain' })).ok, true);
  assert.equal((await fixture.call('getSendStatus', { messageId: 'uncertain' })).data.sendResult.dispatchState, 'cancelled');
  const input = { sourceManifestFilePath: backupManifestFilePath, targetManifestFilePath: path.join(fixture.directoryPath, 'restored.json'), targetDatabaseFilePath: path.join(fixture.directoryPath, 'restored.sqlite') };
  const restored = await execute('restoreInstance', input);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assertStorageAccelerators(input.targetDatabaseFilePath);
  assert.deepEqual(fs.readFileSync(backupDatabaseFilePath), sourceDatabaseBefore);
  assert.deepEqual(fs.readFileSync(backupManifestFilePath), sourceManifestBefore);
  assert.equal(restored.data.quarantined, true);
  assert.notEqual(restored.data.instance.recoveryGeneration, originalGeneration);
  const context = { instanceManifestFilePath: input.targetManifestFilePath };
  assert.equal((await execute('getOutgoingMessage', { inboxId: 'sender', messageId: 'uncertain' }, context)).data.body, 'recoverable');
  const step = await execute('stepEngine', { inspectionExecutableFilePath: process.execPath }, context);
  assert.equal(step.ok, true, JSON.stringify(step));
  assert.equal(step.data.outgoingAttemptsStarted, 0);
  const historical = await execute('getSendStatus', { messageId: 'historical' }, context);
  assert.deepEqual(historical.data.sendResult.recipients, accepted.data.recipients);
  const restoredStore = openStore(context);
  assert.deepEqual(restoredStore.read((state) => getIncomingReceipt(state, { originInstanceId: state.instance.instanceId, messageId: 'historical', inboxId: 'recipient' })), originalReceipt);
  restoredStore.close();
  assert.equal(originalReceipt.recoveryGeneration, originalGeneration);
  assert.equal(originalReceipt.status, 'accepted');
  const replay = await execute('sendMessage', sendInput, context);
  assert.equal(replay.data.dispatchState, 'blocked');
  assert.equal(replay.data.recipients[0].status, 'unresolved');
  assert.equal((await execute('sendMessage', { ...sendInput, messageId: 'new' }, context)).error.code, 'RECOVERY_BLOCKED');
  assert.equal((await execute('getSendStatus', { messageId: 'uncertain' }, context)).data.sendResult.recipients[0].status, 'unresolved');
  assert.equal((await execute('listMessages', { inboxId: 'recipient' }, context)).data.items.length, 0);
});

test.test('O23: offline adoption refuses source artifact collisions through aliased parents', async (testContext) => {
  const fixture = await createFixture(testContext);
  const aliasDirPath = path.join(fixture.directoryPath, 'source-alias');
  fs.symlinkSync(fixture.directoryPath, aliasDirPath, 'dir');
  const sourceDatabaseAlias = path.join(aliasDirPath, path.basename(fixture.databaseFilePath));
  const directAliasFilePath = path.join(fixture.directoryPath, 'database-alias.sqlite');
  fs.symlinkSync(fixture.databaseFilePath, directAliasFilePath);
  const aliasedManifestFilePath = path.join(fixture.directoryPath, 'database-alias.json');
  const manifest = JSON.parse(fs.readFileSync(fixture.context.instanceManifestFilePath, 'utf8'));
  manifest.storage.options.databaseFilePath = directAliasFilePath;
  fs.writeFileSync(aliasedManifestFilePath, JSON.stringify(manifest));
  const directAliasResult = await execute('restoreInstance', { sourceManifestFilePath: aliasedManifestFilePath, targetManifestFilePath: fixture.databaseFilePath + '-journal', targetDatabaseFilePath: path.join(fixture.directoryPath, 'target.sqlite') });
  assert.equal(directAliasResult.error.code, 'INVALID_INPUT');


  for (const suffix of ['', '.init', '.signal', '-wal', '-shm', '-journal']) {
    for (const collisionField of ['targetManifestFilePath', 'targetDatabaseFilePath']) {
      const input = { sourceManifestFilePath: fixture.context.instanceManifestFilePath, targetManifestFilePath: path.join(fixture.directoryPath, 'target.json'), targetDatabaseFilePath: path.join(fixture.directoryPath, 'target.sqlite') };
      input[collisionField] = sourceDatabaseAlias + suffix;
      const result = await execute('restoreInstance', input);
      assert.equal(result.error.code, 'INVALID_INPUT', JSON.stringify({ suffix, collisionField, result }));
      assert.equal(fs.existsSync(path.join(fixture.directoryPath, 'target.json')), false);
      assert.equal(fs.existsSync(path.join(fixture.directoryPath, 'target.sqlite')), false);
    }
  }
});


test.test('C19/O23: offline adoption bounds locked source reads and validates explicit deadlines', async (testContext) => {
  const fixture = await createFixture(testContext);
  const sourceLegacyManifestFilePath = path.join(fixture.directoryPath, 'deadline-legacy.json');
  const sourceLegacyDatabaseFilePath = path.join(fixture.directoryPath, 'deadline-legacy.sqlite');
  createLegacySnapshot(sourceLegacyManifestFilePath, sourceLegacyDatabaseFilePath);

  for (const operation of ['migrateInstance', 'restoreInstance']) {
    const sourceManifestFilePath = operation === 'migrateInstance' ? sourceLegacyManifestFilePath : fixture.context.instanceManifestFilePath;
    const sourceDatabaseFilePath = operation === 'migrateInstance' ? sourceLegacyDatabaseFilePath : fixture.databaseFilePath;
    const input = { sourceManifestFilePath, targetManifestFilePath: path.join(fixture.directoryPath, `${operation}.json`), targetDatabaseFilePath: path.join(fixture.directoryPath, `${operation}.sqlite`) };
    const invalid = await execute(operation, input, { deadlineMs: 0 });
    assert.equal(invalid.error.code, 'INVALID_INPUT');

    const database = new sqlite.DatabaseSync(sourceDatabaseFilePath);
    database.exec('PRAGMA journal_mode=DELETE');
    const sourceBefore = fs.readFileSync(sourceDatabaseFilePath);
    database.exec('BEGIN EXCLUSIVE');

    try {
      const result = await execute(operation, input, { deadlineMs: 100 });
      assert.equal(result.error.code, 'DEADLINE_EXCEEDED', JSON.stringify(result));
      assert.equal(result.error.outcome, 'noEffect');
      assert.equal(result.error.details.storageCode, 'ERR_SQLITE_ERROR');
      assert.equal(result.error.details.sqliteCode, 5);
      assert.equal(fs.existsSync(input.targetManifestFilePath), false);
      assert.equal(fs.existsSync(input.targetDatabaseFilePath), false);
      assert.equal(fs.existsSync(input.targetDatabaseFilePath + '.init'), false);
    } finally {
      database.exec('ROLLBACK');
      database.close();
    }

    assert.deepEqual(fs.readFileSync(sourceDatabaseFilePath), sourceBefore);
  }
});

test.test('C19/O23: offline target budget expiry preserves artifacts and gives accurate recovery guidance', async (testContext) => {
  const fixture = await createFixture(testContext);
  const input = { sourceManifestFilePath: fixture.context.instanceManifestFilePath, targetManifestFilePath: path.join(fixture.directoryPath, 'expired-target.json'), targetDatabaseFilePath: path.join(fixture.directoryPath, 'expired-target.sqlite') };
  const sourceBefore = fs.readFileSync(fixture.databaseFilePath);
  let initializationReached = false;
  const result = await execute('restoreInstance', input, { deadlineMs: 100 }, {
    fault(phase) {
      if (phase !== 'afterInitializationRecord') return;
      initializationReached = true;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    },
  });

  assert.equal(initializationReached, true);
  assert.equal(result.error.code, 'DEADLINE_EXCEEDED', JSON.stringify(result));
  assert.equal(result.error.outcome, 'unknown');
  assert.equal(result.error.retryable, false);
  assert.equal(result.error.details.recoveryAction, 'inspectTargetAndUseFreshTarget');
  assert.equal(Object.hasOwn(result.error.details, 'retryOperation'), false);
  assert.equal(fs.existsSync(input.targetManifestFilePath), false);
  assert.equal(fs.existsSync(input.targetDatabaseFilePath + '.init'), true);
  assert.deepEqual(fs.readFileSync(fixture.databaseFilePath), sourceBefore);
  assert.equal((await execute('restoreInstance', input)).error.code, 'INSTANCE_MISMATCH');

  const retried = await execute('restoreInstance', { ...input, targetManifestFilePath: path.join(fixture.directoryPath, 'fresh-target.json'), targetDatabaseFilePath: path.join(fixture.directoryPath, 'fresh-target.sqlite') });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(retried.data.quarantined, true);
  assert.deepEqual(fs.readFileSync(fixture.databaseFilePath), sourceBefore);
});

test.test('O23: source snapshot failures preserve storage diagnostics without target effects', async (testContext) => {
  const fixture = await createFixture(testContext);
  const input = { sourceManifestFilePath: path.join(fixture.directoryPath, 'missing-source.json'), targetManifestFilePath: path.join(fixture.directoryPath, 'unused-target.json'), targetDatabaseFilePath: path.join(fixture.directoryPath, 'unused-target.sqlite') };
  const result = await execute('restoreInstance', input);

  assert.equal(result.error.code, 'STORAGE_UNAVAILABLE');
  assert.equal(result.error.outcome, 'noEffect');
  assert.equal(result.error.details.storageCode, 'ENOENT');
  assert.equal(fs.existsSync(input.targetManifestFilePath), false);
  assert.equal(fs.existsSync(input.targetDatabaseFilePath), false);
});

test.test('A01/O23: fresh schema-4 initialization creates optional storage accelerators and repeated creation preserves them', async (testContext) => {
  const fixture = await createFixture(testContext);
  const instance = (await fixture.call('getInstance', {})).data;

  assertStorageAccelerators(fixture.databaseFilePath);
  const storageDefinition = getStorageDefinition(fixture.databaseFilePath);
  const repeated = await execute('createInstance', fixture.input);

  assert.equal(repeated.ok, true, JSON.stringify(repeated));
  assert.deepEqual(repeated.data, instance);
  assert.deepEqual(getStorageDefinition(fixture.databaseFilePath), storageDefinition);
  assert.equal((await execute('getVersion')).data.apiVersion, 2);
  assert.equal(instance.schemaVersion, 4);
});

test.test('A01/O23: existing schema-4 stores without optional accelerators remain usable without hidden creation', async (testContext) => {
  const fixture = await createFixture(testContext);

  for (const inboxId of ['sender', 'recipient']) assert.equal((await fixture.call('createInbox', { inboxId })).ok, true);
  const sendInput = { messageId: 'original', senderInboxId: 'sender', recipientInboxIds: ['recipient'], body: { retained: 'original content' } };

  assert.equal((await fixture.call('sendMessage', sendInput)).data.overall, 'accepted');
  const instance = (await fixture.call('getInstance', {})).data;
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  database.exec('BEGIN; DROP TRIGGER record_change_insert; DROP TRIGGER record_change_update; DROP TRIGGER record_change_delete; DROP TABLE record_change_events; DROP TABLE record_change_clock; DROP INDEX bodies_reference_size; COMMIT;');
  database.close();

  const storageDefinition = getStorageDefinition(fixture.databaseFilePath);
  const optionalNames = new Set(optionalStorageObjects.map(([name]) => name));

  assert.equal(storageDefinition.userVersion, 4);
  assert.deepEqual(storageDefinition.objects.filter((object) => optionalNames.has(object.name)), []);
  const readOnlyStore = openStore(fixture.context, { readOnly: true });

  try {
    const message = await execute('getMessage', { inboxId: 'recipient', messageId: 'original' }, readOnlyStore);

    assert.equal(message.ok, true, JSON.stringify(message));
    assert.deepEqual(message.data.body, sendInput.body);
  } finally {
    readOnlyStore.close();
  }
  assert.deepEqual(getStorageDefinition(fixture.databaseFilePath), storageDefinition);

  assert.deepEqual((await fixture.call('getMessage', { inboxId: 'recipient', messageId: 'original' })).data.body, sendInput.body);
  assert.equal((await fixture.call('sendMessage', { ...sendInput, messageId: 'later', body: 'later content' })).data.overall, 'accepted');
  assert.equal((await fixture.call('setReadState', { requestId: 'read-original', inboxId: 'recipient', messageIds: ['original'], readState: 'read' })).ok, true);
  assert.equal((await fixture.call('getMessage', { inboxId: 'recipient', messageId: 'original' })).data.metadata.readState, 'read');
  assert.deepEqual(getStorageDefinition(fixture.databaseFilePath), storageDefinition);

  assert.equal((await fixture.call('pruneOutgoingMessage', { requestId: 'prune-original', inboxId: 'sender', messageId: 'original' })).ok, true);
  assert.deepEqual((await fixture.call('getMessage', { inboxId: 'recipient', messageId: 'original' })).data.body, sendInput.body);
  assert.equal((await fixture.call('deleteMessages', { requestId: 'delete-original', inboxId: 'recipient', messageIds: ['original'] })).ok, true);
  assert.equal((await fixture.call('getOutgoingMessage', { inboxId: 'sender', messageId: 'original' })).data.contentAvailable, false);
  assert.equal((await fixture.call('sendMessage', sendInput)).data.overall, 'accepted');
  assert.equal((await fixture.call('getMessage', { inboxId: 'recipient', messageId: 'original' })).error.code, 'MESSAGE_NOT_FOUND');
  assert.equal((await fixture.call('getMessage', { inboxId: 'recipient', messageId: 'later' })).data.body, 'later content');
  assert.deepEqual(getStorageDefinition(fixture.databaseFilePath), storageDefinition);

  const repeated = await execute('createInstance', fixture.input);

  assert.equal(repeated.ok, true, JSON.stringify(repeated));
  assert.deepEqual(repeated.data, instance);
  assert.deepEqual(getStorageDefinition(fixture.databaseFilePath), storageDefinition);
});

function assertStorageAccelerators(databaseFilePath) {
  const storageDefinition = getStorageDefinition(databaseFilePath);
  const optionalNames = new Set(optionalStorageObjects.map(([name]) => name));
  const presentObjects = storageDefinition.objects.filter((object) => optionalNames.has(object.name)).map((object) => [object.name, object.type]);

  assert.equal(storageDefinition.userVersion, 4);
  assert.deepEqual(presentObjects.sort(), [...optionalStorageObjects].sort());
  const coveringIndex = storageDefinition.bodyIndexes.find((index) => index.name === 'bodies_reference_size');

  assert.equal(coveringIndex.unique, 0);
  assert.equal(coveringIndex.partial, 0);
  assert.deepEqual(storageDefinition.bodyIndexColumns, ['body_ref', 'byte_count']);
}

function getStorageDefinition(databaseFilePath) {
  const database = new sqlite.DatabaseSync(databaseFilePath, { readOnly: true });

  try {
    return {
      userVersion: database.prepare('PRAGMA user_version').get().user_version,
      schemaVersion: database.prepare('PRAGMA schema_version').get().schema_version,
      objects: database.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all().map((row) => ({ ...row })),
      bodyIndexes: database.prepare('PRAGMA index_list(bodies)').all().map((row) => ({ ...row })),
      bodyIndexColumns: database.prepare('PRAGMA index_info(bodies_reference_size)').all().map((row) => row.name),
    };
  } finally {
    database.close();
  }
}

function createLegacySnapshot(manifestFilePath, databaseFilePath) {
  const now = '2026-01-01T00:00:00.000Z';
  const settings = structuredClone(defaults);
  delete settings.delivery;
  delete settings.limits.retainedBodyBytes;
  delete settings.limits.messageIdentityCount;
  const metadata = { messageId: 'old-message', inboxId: 'recipient', senderInboxId: null, replyInboxId: null, inReplyToMessageId: null, recipientCount: 1, bypassFocus: false, quiet: true, acceptedAt: now, position: '1', bodyBytes: 22, readState: 'unread', placement: 'inbox', notificationMode: { mode: 'suppressed' }, revision: '0', updatedAt: now };
  const intent = { messageId: 'old-message', recipientInboxIds: ['recipient'], senderInboxId: null, replyInboxId: null, inReplyToMessageId: null, body: 'legacy exact content', quiet: true, bypassFocus: false };
  const state = {
    instance: { instanceId: 'legacy-instance', schemaVersion: 1, createdAt: now, revision: '0', storageDriver: 'sqlite', settings },
    creationDigest: 'legacy-creation', cursorSecret: 'legacy-cursor-secret', inboxPosition: '1', engineCursor: '0',
    inboxes: { recipient: { inboxId: 'recipient', createdAt: now, registrationPosition: '1', revision: '0', notificationMode: { mode: 'active' }, focus: { enabled: false, allowBypass: false }, controlRevision: '0', messagePosition: '1', attemptPosition: '0' } },
    messages: { recipient: { 'old-message': { metadata, body: 'legacy exact content', recipientInboxIds: ['recipient'], generation: '1', controlRevision: '0', dueAt: now, repeatStage: 0, deleted: false } } },
    sends: { 'old-message': { digest: fingerprint(intent), result: { messageId: 'old-message', intentRegistered: true, overall: 'accepted', recipients: [{ inboxId: 'recipient', status: 'accepted', code: null, evidence: 'terminal', acceptedAt: now, position: '1' }], recordedAt: now } } },
    mutations: {}, routes: {}, attempts: {}, engine: { ownerId: null, ownerEpoch: '0', leaseUntil: null, status: 'stopped', lastHeartbeatAt: null, lastReconciliationAt: null, inspectionExecutableFilePath: null },
  };
  const database = new sqlite.DatabaseSync(databaseFilePath);
  database.exec('CREATE TABLE state (id INTEGER PRIMARY KEY CHECK(id=1), content TEXT NOT NULL); PRAGMA application_id=1095323202; PRAGMA user_version=1;');
  database.prepare('INSERT INTO state VALUES (1,?)').run(JSON.stringify(state));
  database.close();
  fs.writeFileSync(manifestFilePath, JSON.stringify({ version: 1, instanceId: 'legacy-instance', storage: { driver: 'sqlite', options: { databaseFilePath } } }));
}

test.test('Schema 3 migration retains pending delivery and invalidates old cursors. Restore quarantines the same source.', async (testContext) => {
  const fixture = await createFixture(testContext);

  for (const inboxId of ['sender', 'recipient']) assert.equal((await fixture.call('createInbox', { inboxId })).ok, true);

  const input = { messageId: 'pending', senderInboxId: 'sender', recipientInboxIds: ['recipient'], body: 'retained intent' };
  const pending = await fixture.call('sendMessage', input, { recipientAvailability: () => ({ evidence: 'notAccepted' }) });
  const source = (await fixture.call('getInstance', {})).data;
  const cursor = (await fixture.call('listInboxes', { limit: 1 })).data.nextCursor;

  assert.equal(pending.data.overall, 'unresolved');
  assert.ok(cursor);

  const migration = prepareSchemaThreeFixture(fixture);
  const sourceBefore = fs.readFileSync(fixture.databaseFilePath);
  const migrated = await execute('migrateInstance', migration);

  assert.equal(migrated.ok, true, JSON.stringify(migrated));
  assert.equal(migrated.data.sourceSchemaVersion, 3);
  assert.equal(migrated.data.instance.schemaVersion, 4);
  assert.equal(migrated.data.instance.recoveryGeneration, source.recoveryGeneration);
  assert.equal(migrated.data.quarantined, false);
  assertStorageAccelerators(migration.targetDatabaseFilePath);

  const context = { instanceManifestFilePath: migration.targetManifestFilePath };
  assert.equal((await execute('listInboxes', { cursor }, context)).error.code, 'CURSOR_INVALID');
  assert.deepEqual((await execute('getSendStatus', { messageId: input.messageId }, context)).data.sendResult, pending.data);

  const stepped = await execute('stepEngine', { inspectionExecutableFilePath: process.execPath }, context);
  assert.equal(stepped.data.outgoingAttemptsSettled, 1);
  assert.equal((await execute('getMessage', { messageId: input.messageId, inboxId: 'recipient' }, context)).data.body, input.body);

  const restored = await execute('restoreInstance', {
    ...migration,
    targetManifestFilePath: path.join(fixture.directoryPath, 'restored.json'),
    targetDatabaseFilePath: path.join(fixture.directoryPath, 'restored.sqlite'),
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.data.sourceSchemaVersion, 3);
  assert.equal(restored.data.quarantined, true);
  assert.notEqual(restored.data.instance.recoveryGeneration, source.recoveryGeneration);
  assert.deepEqual(fs.readFileSync(fixture.databaseFilePath), sourceBefore);
});

test.test('Schema 3 migration refuses a recorded owner, an unsettled claim, or quarantine before creating a target', async (testContext) => {
  for (const reason of ['owner', 'claim', 'quarantine']) {
    const fixture = await createFixture(testContext);
    const store = openStore(fixture.context);

    try {
      store.transact((state) => {
        if (reason === 'owner') state.engine.ownerId = 'source-owner';
        if (reason === 'claim') state.attempts.pending = { outcome: null };
        if (reason === 'quarantine') state.instance.recoveryBlocked = true;
      });
    } finally {
      store.close();
    }

    const migration = prepareSchemaThreeFixture(fixture);
    const sourceBefore = fs.readFileSync(fixture.databaseFilePath);
    const result = await execute('migrateInstance', migration);

    assert.equal(result.error.code, reason === 'quarantine' ? 'RECOVERY_BLOCKED' : 'ENGINE_BUSY');
    assert.equal(result.error.outcome, 'noEffect');
    assert.equal(fs.existsSync(migration.targetManifestFilePath), false);
    assert.equal(fs.existsSync(migration.targetDatabaseFilePath), false);
    assert.equal(fs.existsSync(migration.targetDatabaseFilePath + '.init'), false);
    assert.deepEqual(fs.readFileSync(fixture.databaseFilePath), sourceBefore);
  }
});

test.test('Schema 3 migration refuses missing retained content before publishing a target', async (testContext) => {
  const fixture = await createFixture(testContext);

  assert.equal((await fixture.call('createInbox', { inboxId: 'sender' })).ok, true);
  const sent = await fixture.call('sendMessage', { messageId: 'missing', recipientInboxIds: ['sender'], body: 'original' });
  assert.equal(sent.data.overall, 'accepted');

  const migration = prepareSchemaThreeFixture(fixture);
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  try {
    database.exec('DELETE FROM bodies');
  } finally {
    database.close();
  }

  const result = await execute('migrateInstance', migration);

  assert.equal(result.error.code, 'STORAGE_UNAVAILABLE');
  assert.equal(result.error.outcome, 'noEffect');
  assert.equal(fs.existsSync(migration.targetManifestFilePath), false);
  assert.equal(fs.existsSync(migration.targetDatabaseFilePath), false);
});

test.test('Restoring a handler route drops the previous host observation and retains quarantine on a capable host', async (testContext) => {
  const fixture = await createFixture(testContext);
  const inboxId = 'events';

  assert.equal((await fixture.call('createInbox', { inboxId })).ok, true);
  assert.equal((await fixture.call('configureRoute', { requestId: 'configure', inboxId, action: { kind: 'handler', name: 'publish' } })).ok, true);
  assert.equal((await fixture.call('setRouteEnabled', { requestId: 'enable', inboxId, enabled: true })).ok, true);
  assert.equal((await fixture.call('sendMessage', { messageId: 'waiting', recipientInboxIds: [inboxId], body: 'waiting' })).ok, true);

  const skipped = await fixture.call('stepEngine', { inspectionExecutableFilePath: process.execPath });
  assert.equal(skipped.data.engineObservation.skippedRoutes[0].reason, 'missingHandler');

  const restored = await execute('restoreInstance', {
    sourceManifestFilePath: fixture.context.instanceManifestFilePath,
    targetManifestFilePath: path.join(fixture.directoryPath, 'restored.json'),
    targetDatabaseFilePath: path.join(fixture.directoryPath, 'restored.sqlite'),
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));

  const context = { instanceManifestFilePath: restored.data.targetManifestFilePath };
  const observation = (await execute('getEngineStatus', {}, context)).data;
  assert.deepEqual(observation.skippedRoutes, []);
  assert.equal(observation.inspectionExecutableFilePath, null);

  const publish = testContext.mock.fn(() => ({ outcome: 'submitted' }));
  const stepped = await execute('stepEngine', {}, context, { handlers: { publish } });

  assert.equal(stepped.data.attemptsStarted, 0);
  assert.equal(publish.mock.callCount(), 0);
  assert.equal((await execute('getNotificationStatus', { inboxId }, context)).data.nextEvaluationAt, null);
});

// Schemas 3 and 4 share these tables. Only test fixtures without new action kinds
// use synthetic markers. verify-schema-boundary.mjs also runs the prior implementation.
function prepareSchemaThreeFixture(fixture) {
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  try {
    database.exec("BEGIN; UPDATE state SET content=json_set(content, '$.instance.schemaVersion', 3); PRAGMA user_version=3; COMMIT;");
  } finally {
    database.close();
  }

  return {
    sourceManifestFilePath: fixture.context.instanceManifestFilePath,
    targetManifestFilePath: path.join(fixture.directoryPath, 'migrated.json'),
    targetDatabaseFilePath: path.join(fixture.directoryPath, 'migrated.sqlite'),
  };
}
