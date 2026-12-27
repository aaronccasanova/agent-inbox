import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as sqlite from 'node:sqlite';
import * as test from 'node:test';

import { execute } from '../packages/core/src/index.mjs';
import { fingerprint } from '../packages/core/src/json.mjs';
import { getIncomingReceipt } from '../packages/core/src/outbox.mjs';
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
  await fixture.call('createMailbox', { mailboxId: 'sender' });
  await fixture.call('createMailbox', { mailboxId: 'recipient' });
  const body = { text: 'retained-content-marker', nested: ['exact', 42] };
  const sent = await fixture.call('sendMessage', { messageId: 'message', senderMailboxId: 'sender', recipientAddresses: [{ instanceId: fixture.input.instanceId, mailboxId: 'recipient' }], body });
  assert.equal(sent.data.overall, 'accepted');

  const database = new sqlite.DatabaseSync(fixture.databaseFilePath, { readOnly: true });
  assert.equal(database.prepare('SELECT count(*) AS count FROM bodies').get().count, 1);
  assert.equal(database.prepare("SELECT count(*) AS count FROM records WHERE content LIKE '%retained-content-marker%'").get().count, 0);
  database.close();

  const route = await fixture.call('configureRoute', { requestId: 'route-body-ref', mailboxId: 'recipient', action: { kind: 'command', executableFilePath: process.execPath, arguments: [], workingDirPath: fixture.directoryPath, environment: { bodyRef: fingerprint(body) } } });
  assert.equal(route.ok, true);
  await fixture.call('deleteInboxMessages', { requestId: 'delete', mailboxId: 'recipient', messageIds: ['message'] });
  assert.deepEqual((await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'message' })).data.body, body);
  const pruned = await fixture.call('pruneOutboxMessage', { requestId: 'prune', mailboxId: 'sender', messageId: 'message' });
  assert.equal(pruned.ok, true, JSON.stringify(pruned));
  const inspection = await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'message' });
  assert.equal(inspection.data.contentAvailable, false);
  assert.equal((await fixture.call('sendMessage', { messageId: 'message', senderMailboxId: 'sender', recipientAddresses: [{ instanceId: fixture.input.instanceId, mailboxId: 'recipient' }], body })).data.overall, 'accepted');
  assert.equal((await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'message' })).error.code, 'MESSAGE_NOT_FOUND');
  const afterPruning = new sqlite.DatabaseSync(fixture.databaseFilePath, { readOnly: true });
  assert.equal(afterPruning.prepare('SELECT count(*) AS count FROM bodies').get().count, 0);
  afterPruning.close();
});

test.test('O18: body capacity rejects new commitments without erasing existing obligations', async (testContext) => {
  const fixture = await createFixture(testContext, { limits: { retainedBodyBytes: 32 } });
  await fixture.call('createMailbox', { mailboxId: 'sender' });
  await fixture.call('createMailbox', { mailboxId: 'recipient' });
  const input = { messageId: 'first', senderMailboxId: 'sender', recipientAddresses: [{ instanceId: fixture.input.instanceId, mailboxId: 'recipient' }], body: 'retained' };
  assert.equal((await fixture.call('sendMessage', input, { recipientAvailability: () => ({ code: 'TEMPORARY_TEST_UNAVAILABLE', evidence: 'notAccepted' }) })).data.overall, 'unresolved');
  const capacity = await fixture.call('sendMessage', { ...input, messageId: 'second', body: 'x'.repeat(40) });
  assert.equal(capacity.error.code, 'CAPACITY_EXCEEDED');
  assert.equal((await fixture.call('getSendStatus', { messageId: 'second' })).data.found, false);
  assert.equal((await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'first' })).data.body, 'retained');
  assert.equal((await fixture.call('sendMessage', input)).data.overall, 'accepted');
});

test.test('Opening and restoring reject a foreign database before checking its schema version', async (testContext) => {
  const fixture = await createFixture(testContext);
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  try {
    database.exec('PRAGMA application_id=12345; PRAGMA user_version=99;');
  } finally {
    database.close();
  }

  const input = {
    sourceManifestFilePath: fixture.context.instanceManifestFilePath,
    targetManifestFilePath: path.join(fixture.directoryPath, 'restored.json'),
    targetDatabaseFilePath: path.join(fixture.directoryPath, 'restored.sqlite'),
  };
  const sourceBefore = fs.readFileSync(fixture.databaseFilePath);

  for (const result of [await fixture.call('getInstance', {}), await execute('createInstance', fixture.input), await execute('restoreInstance', input)]) {
    assert.equal(result.error.code, 'INSTANCE_MISMATCH', JSON.stringify(result));
    assert.match(result.error.message, /does not belong to Agent Mail/);
    assert.equal(result.error.outcome, 'noEffect');
  }

  assert.deepEqual(fs.readFileSync(fixture.databaseFilePath), sourceBefore);
  assert.equal(fs.existsSync(input.targetManifestFilePath), false);
  assert.equal(fs.existsSync(input.targetDatabaseFilePath), false);
  assert.equal(fs.existsSync(input.targetDatabaseFilePath + '.init'), false);
});

test.test('O21/O22: restoring older history rotates generation and blocks sender and receiver replay', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createMailbox', { mailboxId: 'sender' });
  await fixture.call('createMailbox', { mailboxId: 'recipient' });
  const accepted = await fixture.call('sendMessage', { messageId: 'historical', senderMailboxId: 'sender', recipientAddresses: [{ instanceId: fixture.input.instanceId, mailboxId: 'recipient' }], body: 'accepted before backup' });
  assert.equal(accepted.data.overall, 'accepted');
  assert.equal((await fixture.call('deleteInboxMessages', { requestId: 'delete-historical-copy', mailboxId: 'recipient', messageIds: ['historical'] })).ok, true);
  const sendInput = { messageId: 'uncertain', senderMailboxId: 'sender', recipientAddresses: [{ instanceId: fixture.input.instanceId, mailboxId: 'recipient' }], body: 'recoverable' };
  await fixture.call('sendMessage', sendInput, { recipientAvailability: () => ({ evidence: 'unknown', code: 'TEST_UNKNOWN' }) });
  const store = openStore(fixture.context);
  const originalGeneration = store.read((state) => state.instance.recoveryGeneration);
  const originalReceipt = store.read((state) => getIncomingReceipt(state, { originInstanceId: state.instance.instanceId, messageId: 'historical', mailboxId: 'recipient' }));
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
  assert.equal((await fixture.call('cancelOutboxMessage', { requestId: 'later-cancellation', mailboxId: 'sender', messageId: 'uncertain' })).ok, true);
  assert.equal((await fixture.call('getSendStatus', { messageId: 'uncertain' })).data.sendResult.dispatchState, 'cancelled');
  const input = { sourceManifestFilePath: backupManifestFilePath, targetManifestFilePath: path.join(fixture.directoryPath, 'restored.json'), targetDatabaseFilePath: path.join(fixture.directoryPath, 'restored.sqlite') };
  const restored = await execute('restoreInstance', input);
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assertStorageAccelerators(input.targetDatabaseFilePath);
  assert.deepEqual(fs.readFileSync(backupDatabaseFilePath), sourceDatabaseBefore);
  assert.deepEqual(fs.readFileSync(backupManifestFilePath), sourceManifestBefore);
  assert.equal(restored.data.sourceSchemaVersion, 1);
  assert.equal(restored.data.quarantined, true);
  assert.notEqual(restored.data.instance.recoveryGeneration, originalGeneration);
  const context = { instanceManifestFilePath: input.targetManifestFilePath };
  assert.equal((await execute('getOutboxMessage', { mailboxId: 'sender', messageId: 'uncertain' }, context)).data.body, 'recoverable');
  const step = await execute('stepEngine', { inspectionExecutableFilePath: process.execPath }, context);
  assert.equal(step.ok, true, JSON.stringify(step));
  assert.equal(step.data.outboxAttemptsStarted, 0);
  const historical = await execute('getSendStatus', { messageId: 'historical' }, context);
  assert.deepEqual(historical.data.sendResult.recipients, accepted.data.recipients);
  const restoredStore = openStore(context);
  assert.deepEqual(restoredStore.read((state) => getIncomingReceipt(state, { originInstanceId: state.instance.instanceId, messageId: 'historical', mailboxId: 'recipient' })), originalReceipt);
  restoredStore.close();
  assert.equal(originalReceipt.recoveryGeneration, originalGeneration);
  assert.equal(originalReceipt.status, 'accepted');
  const replay = await execute('sendMessage', sendInput, context);
  assert.equal(replay.data.dispatchState, 'blocked');
  assert.equal(replay.data.recipients[0].status, 'unresolved');
  assert.equal((await execute('sendMessage', { ...sendInput, messageId: 'new' }, context)).error.code, 'RECOVERY_BLOCKED');
  assert.equal((await execute('getSendStatus', { messageId: 'uncertain' }, context)).data.sendResult.recipients[0].status, 'unresolved');
  assert.equal((await execute('listInboxMessages', { mailboxId: 'recipient' }, context)).data.items.length, 0);
});

test.test('O23: restore refuses source artifact collisions through aliased parents', async (testContext) => {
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

test.test('C19/O23: restore bounds locked source reads and validates explicit deadlines', async (testContext) => {
  const fixture = await createFixture(testContext);
  const sourceDatabaseFilePath = fixture.databaseFilePath;
  const input = {
    sourceManifestFilePath: fixture.context.instanceManifestFilePath,
    targetManifestFilePath: path.join(fixture.directoryPath, 'restored.json'),
    targetDatabaseFilePath: path.join(fixture.directoryPath, 'restored.sqlite'),
  };
  const invalid = await execute('restoreInstance', input, { deadlineMs: 0 });
  assert.equal(invalid.error.code, 'INVALID_INPUT');

  const database = new sqlite.DatabaseSync(sourceDatabaseFilePath);
  database.exec('PRAGMA journal_mode=DELETE');
  const sourceBefore = fs.readFileSync(sourceDatabaseFilePath);
  database.exec('BEGIN EXCLUSIVE');

  try {
    const result = await execute('restoreInstance', input, { deadlineMs: 100 });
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

test.test('A01/O23: fresh schema-1 initialization creates optional storage accelerators and repeated creation preserves them', async (testContext) => {
  const fixture = await createFixture(testContext);
  const instance = (await fixture.call('getInstance', {})).data;

  assertStorageAccelerators(fixture.databaseFilePath);
  const storageDefinition = getStorageDefinition(fixture.databaseFilePath);
  const repeated = await execute('createInstance', fixture.input);

  assert.equal(repeated.ok, true, JSON.stringify(repeated));
  assert.deepEqual(repeated.data, instance);
  assert.deepEqual(getStorageDefinition(fixture.databaseFilePath), storageDefinition);
  assert.equal((await execute('getVersion')).data.apiVersion, 2);
  assert.equal(instance.schemaVersion, 1);
});

test.test('A01/O23: existing schema-1 stores without optional accelerators remain usable without hidden creation', async (testContext) => {
  const fixture = await createFixture(testContext);

  for (const mailboxId of ['sender', 'recipient']) assert.equal((await fixture.call('createMailbox', { mailboxId })).ok, true);
  const sendInput = { messageId: 'original', senderMailboxId: 'sender', recipientAddresses: [{ instanceId: fixture.input.instanceId, mailboxId: 'recipient' }], body: { retained: 'original content' } };

  assert.equal((await fixture.call('sendMessage', sendInput)).data.overall, 'accepted');
  const instance = (await fixture.call('getInstance', {})).data;
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  database.exec('BEGIN; DROP TRIGGER record_change_insert; DROP TRIGGER record_change_update; DROP TRIGGER record_change_delete; DROP TABLE record_change_events; DROP TABLE record_change_clock; DROP INDEX bodies_reference_size; COMMIT;');
  database.close();

  const storageDefinition = getStorageDefinition(fixture.databaseFilePath);
  const optionalNames = new Set(optionalStorageObjects.map(([name]) => name));

  assert.equal(storageDefinition.userVersion, 1);
  assert.deepEqual(storageDefinition.objects.filter((object) => optionalNames.has(object.name)), []);
  const readOnlyStore = openStore(fixture.context, { readOnly: true });

  try {
    const message = await execute('getInboxMessage', { mailboxId: 'recipient', messageId: 'original' }, readOnlyStore);

    assert.equal(message.ok, true, JSON.stringify(message));
    assert.deepEqual(message.data.body, sendInput.body);
  } finally {
    readOnlyStore.close();
  }
  assert.deepEqual(getStorageDefinition(fixture.databaseFilePath), storageDefinition);

  assert.deepEqual((await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'original' })).data.body, sendInput.body);
  assert.equal((await fixture.call('sendMessage', { ...sendInput, messageId: 'later', body: 'later content' })).data.overall, 'accepted');
  assert.equal((await fixture.call('setReadState', { requestId: 'read-original', mailboxId: 'recipient', messageIds: ['original'], readState: 'read' })).ok, true);
  assert.equal((await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'original' })).data.metadata.readState, 'read');
  assert.deepEqual(getStorageDefinition(fixture.databaseFilePath), storageDefinition);

  assert.equal((await fixture.call('pruneOutboxMessage', { requestId: 'prune-original', mailboxId: 'sender', messageId: 'original' })).ok, true);
  assert.deepEqual((await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'original' })).data.body, sendInput.body);
  assert.equal((await fixture.call('deleteInboxMessages', { requestId: 'delete-original', mailboxId: 'recipient', messageIds: ['original'] })).ok, true);
  assert.equal((await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'original' })).data.contentAvailable, false);
  assert.equal((await fixture.call('sendMessage', sendInput)).data.overall, 'accepted');
  assert.equal((await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'original' })).error.code, 'MESSAGE_NOT_FOUND');
  assert.equal((await fixture.call('getInboxMessage', { mailboxId: 'recipient', messageId: 'later' })).data.body, 'later content');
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

  assert.equal(storageDefinition.userVersion, 1);
  assert.equal(storageDefinition.applicationId, 0x414d414c);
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
      applicationId: database.prepare('PRAGMA application_id').get().application_id,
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

test.test('Restore refuses missing retained content before publishing a target', async (testContext) => {
  const fixture = await createFixture(testContext);

  assert.equal((await fixture.call('createMailbox', { mailboxId: 'sender' })).ok, true);
  const sent = await fixture.call('sendMessage', { messageId: 'missing', recipientAddresses: [{ instanceId: fixture.input.instanceId, mailboxId: 'sender' }], body: 'original' });
  assert.equal(sent.data.overall, 'accepted');

  const input = {
    sourceManifestFilePath: fixture.context.instanceManifestFilePath,
    targetManifestFilePath: path.join(fixture.directoryPath, 'restored.json'),
    targetDatabaseFilePath: path.join(fixture.directoryPath, 'restored.sqlite'),
  };
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  try {
    database.exec('DELETE FROM bodies');
  } finally {
    database.close();
  }

  const result = await execute('restoreInstance', input);

  assert.equal(result.error.code, 'STORAGE_UNAVAILABLE');
  assert.equal(result.error.outcome, 'noEffect');
  assert.equal(fs.existsSync(input.targetManifestFilePath), false);
  assert.equal(fs.existsSync(input.targetDatabaseFilePath), false);
});

test.test('Restoring a handler route drops the previous host observation and retains quarantine on a capable host', async (testContext) => {
  const fixture = await createFixture(testContext);
  const mailboxId = 'events';

  assert.equal((await fixture.call('createMailbox', { mailboxId })).ok, true);
  assert.equal((await fixture.call('configureRoute', { requestId: 'configure', mailboxId, action: { kind: 'handler', name: 'publish' } })).ok, true);
  assert.equal((await fixture.call('setRouteEnabled', { requestId: 'enable', mailboxId, enabled: true })).ok, true);
  assert.equal((await fixture.call('sendMessage', { messageId: 'waiting', recipientAddresses: [{ instanceId: fixture.input.instanceId, mailboxId }], body: 'waiting' })).ok, true);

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
  assert.equal((await execute('getNotificationStatus', { mailboxId }, context)).data.nextEvaluationAt, null);
});
