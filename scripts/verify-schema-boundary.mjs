import * as assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';

import { execute } from '../packages/core/src/index.mjs';

await verifySchemaBoundary();

async function verifySchemaBoundary() {
  if (!process.argv[2]) throw new Error('Supply a checkout or source export of an older source revision.');

  const oldSourceDirPath = path.resolve(process.argv[2]);
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-inbox-schema-boundary-'));
  const manifestFilePath = path.join(temporaryDirPath, 'instance.json');
  const databaseFilePath = path.join(temporaryDirPath, 'state.sqlite');
  const context = { instanceManifestFilePath: manifestFilePath, defaultInboxId: 'sender' };

  try {
    assert.equal((await execute('createInstance', { instanceId: 'boundary', manifestFilePath, storage: { driver: 'sqlite', options: { databaseFilePath } } })).ok, true);
    assert.equal((await execute('createInbox', { inboxId: 'sender' }, context)).ok, true);
    assert.equal((await execute('sendMessage', { messageId: 'retained', recipientInboxIds: ['sender'], body: 'retained original content' }, context)).data.overall, 'accepted');
    // Release a real lease, then leave due work on both new kinds for a takeover attempt.
    const initialStep = await execute('stepEngine', { inspectionExecutableFilePath: process.execPath }, context);
    assert.equal(initialStep.ok, true, JSON.stringify(initialStep));
    assert.equal((await execute('createInbox', { inboxId: 'receiver' }, context)).ok, true);
    assert.equal((await execute('sendMessage', { messageId: 'also-retained', recipientInboxIds: ['receiver'], body: 'new destination' }, context)).data.overall, 'accepted');

    const routes = [
      { inboxId: 'sender', action: { kind: 'handler', name: 'publish', input: { channel: 'builds' } } },
      { inboxId: 'receiver', action: { kind: 'http', url: 'https://example.invalid/receive' } },
    ];

    for (const route of routes) {
      const configured = await execute('configureRoute', { requestId: 'configure-' + route.inboxId, ...route }, context);
      assert.equal(configured.ok, true, JSON.stringify(configured));
      assert.equal((await execute('setRouteEnabled', { requestId: 'enable-' + route.inboxId, inboxId: route.inboxId, enabled: true }, context)).ok, true);
      assert.equal((await execute('getNotificationStatus', { inboxId: route.inboxId }, context)).data.counts.due, 1);
    }

    const ownerEpoch = (await execute('getEngineStatus', {}, context)).data.ownerEpoch;
    const before = crypto.createHash('sha256').update(fs.readFileSync(databaseFilePath)).digest('hex');
    const oldSourceUrl = url.pathToFileURL(path.join(oldSourceDirPath, 'packages/core/src/index.mjs')).href;
    const child = childProcess.spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '--eval', `
      const { execute, startEngine } = await import(process.argv[1]);
      const context = JSON.parse(process.argv[2]);
      const version = await execute('getVersion', {});
      const inbox = await execute('createInbox', { inboxId: 'old-writer' }, context);
      const engine = await execute('stepEngine', { inspectionExecutableFilePath: process.execPath }, context);
      const send = await execute('sendMessage', { messageId: 'old-send', recipientInboxIds: ['sender'], senderInboxId: 'sender', body: 'must not commit' }, context);
      let startupError = null;

      if (version.data.schemaVersions.includes(3)) {
        try {
          const handle = await startEngine(context, { inspectionExecutableFilePath: process.execPath });
          await handle.stop();
        } catch (error) {
          startupError = { code: error.code, outcome: error.outcome };
        }
      }

      process.stdout.write(JSON.stringify({ version, inbox, send, engine, startupError }));
    `, oldSourceUrl, JSON.stringify(context)], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
    const oldResults = JSON.parse(child.stdout);
    assert.ok([1, 2].includes(oldResults.version.data.apiVersion));
    assert.ok(!oldResults.version.data.schemaVersions.includes(4));
    const previousSchema = oldResults.version.data.schemaVersions.includes(3);

    if (previousSchema) assert.deepEqual(oldResults.startupError, { code: 'SCHEMA_UNSUPPORTED', outcome: 'noEffect' });

    for (const result of [oldResults.inbox, oldResults.send, oldResults.engine]) {
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'SCHEMA_UNSUPPORTED');
      assert.equal(result.error.outcome, 'noEffect');
    }
    const after = crypto.createHash('sha256').update(fs.readFileSync(databaseFilePath)).digest('hex');
    assert.equal(after, before);
    const observation = (await execute('getEngineStatus', {}, context)).data;
    assert.equal(observation.ownerEpoch, ownerEpoch);
    assert.equal(observation.status, 'stopped');
    assert.equal(observation.blockedRouteCount, 0);

    for (const route of routes) {
      const status = (await execute('getNotificationStatus', { inboxId: route.inboxId }, context)).data;
      assert.equal(status.route.action.kind, route.action.kind);
      assert.equal(status.route.progress.lastAdmissionAt, null);
      assert.equal(status.counts.due, 1);
    }

    assert.equal((await execute('getMessage', { inboxId: 'sender', messageId: 'retained' }, context)).data.body, 'retained original content');
    assert.equal((await execute('getSendStatus', { messageId: 'old-send' }, context)).data.found, false);
    assert.equal((await execute('getInbox', { inboxId: 'old-writer' }, context)).error.code, 'INBOX_NOT_FOUND');
    const oldManifestFilePath = path.join(temporaryDirPath, 'old-instance.json');
    const oldDatabaseFilePath = path.join(temporaryDirPath, 'old-state.sqlite');
    const oldCreationInput = { instanceId: 'older-boundary', manifestFilePath: oldManifestFilePath, storage: { driver: 'sqlite', options: { databaseFilePath: oldDatabaseFilePath } } };
    const oldCreation = childProcess.spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '--eval', `
      const { execute } = await import(process.argv[1]);
      const result = await execute('createInstance', JSON.parse(process.argv[2]));
      process.stdout.write(JSON.stringify(result));
    `, oldSourceUrl, JSON.stringify(oldCreationInput)], { encoding: 'utf8', timeout: 10000 });
    assert.equal(oldCreation.status, 0, oldCreation.stderr);
    assert.equal(JSON.parse(oldCreation.stdout).ok, true, oldCreation.stdout);
    const oldCore = await import(oldSourceUrl);
    const oldContext = { instanceManifestFilePath: oldManifestFilePath };
    if (previousSchema) await populatePreviousInstance(oldCore, oldContext, temporaryDirPath);

    const oldBefore = crypto.createHash('sha256').update(fs.readFileSync(oldDatabaseFilePath)).digest('hex');
    const currentOldStoreResult = await execute('getInstance', {}, { instanceManifestFilePath: oldManifestFilePath });
    assert.equal(currentOldStoreResult.error.code, 'SCHEMA_UNSUPPORTED');
    assert.equal(currentOldStoreResult.error.outcome, 'noEffect');
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(oldDatabaseFilePath)).digest('hex'), oldBefore);

    if (previousSchema) {
      await verifyMigration(oldCore, oldContext, temporaryDirPath);
      assert.equal(crypto.createHash('sha256').update(fs.readFileSync(oldDatabaseFilePath)).digest('hex'), oldBefore);
    }

    const report = {
      verifiedAt: new Date().toISOString(),
      sourceRevision: childProcess.execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      oldSourceRevision: process.argv[3] ?? childProcess.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: oldSourceDirPath, encoding: 'utf8' }).trim(),
      oldApiVersion: oldResults.version.data.apiVersion,
      oldSchemaVersions: oldResults.version.data.schemaVersions,
      oldStartupError: oldResults.startupError?.code ?? null,
      migratedPreviousSchema: previousSchema,
      unchangedOwnerEpoch: ownerEpoch,
      pendingRouteKinds: routes.map((route) => route.action.kind),
      targetSchemaVersion: (await execute('getInstance', {}, context)).data.schemaVersion,
      oldCreateInboxError: oldResults.inbox.error.code,
      oldSendError: oldResults.send.error.code,
      oldEngineError: oldResults.engine.error.code,
      sourceDirty: childProcess.execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0,
      databaseBytesUnchanged: true,
      currentOldStoreError: currentOldStoreResult.error.code,
      oldDatabaseBytesUnchanged: true,
      retainedContentPreserved: true,
      newEffectsAbsent: true,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    fs.rmSync(temporaryDirPath, { recursive: true, force: true });
  }
}

async function populatePreviousInstance(oldCore, context, temporaryDirPath) {
  for (const inboxId of ['sender', 'receiver']) {
    assert.equal((await oldCore.execute('createInbox', { inboxId }, context)).ok, true);
  }

  const action = {
    kind: 'command',
    executableFilePath: process.execPath,
    arguments: ['-e', 'process.stdout.write(JSON.stringify({ version: 1, outcome: "uncertain" }))'],
    workingDirPath: temporaryDirPath,
  };
  const configured = await oldCore.execute('configureRoute', {
    requestId: 'configure', inboxId: 'receiver', action, includeEffectId: true, uncertainOutcomePolicy: 'hold',
  }, context);
  assert.equal(configured.ok, true, JSON.stringify(configured));
  assert.equal((await oldCore.execute('setRouteEnabled', { requestId: 'enable', inboxId: 'receiver', enabled: true }, context)).ok, true);

  const send = await oldCore.execute('sendMessage', {
    messageId: 'original', senderInboxId: 'sender', recipientInboxIds: ['receiver'], body: 'original body',
  }, context);
  assert.equal(send.data.overall, 'accepted');

  const step = await oldCore.execute('stepEngine', { inspectionExecutableFilePath: process.execPath }, context);
  assert.equal(step.data.attemptsSettled, 1, JSON.stringify(step));
  const attempts = await oldCore.execute('listNotificationAttempts', { inboxId: 'receiver' }, context);
  assert.equal(attempts.data.items[0].outcome, 'uncertain');
}

async function verifyMigration(oldCore, oldContext, temporaryDirPath) {
  const migration = await execute('migrateInstance', {
    sourceManifestFilePath: oldContext.instanceManifestFilePath,
    targetManifestFilePath: path.join(temporaryDirPath, 'migrated.json'),
    targetDatabaseFilePath: path.join(temporaryDirPath, 'migrated.sqlite'),
  });
  assert.equal(migration.ok, true, JSON.stringify(migration));
  assert.equal(migration.data.sourceSchemaVersion, 3);
  assert.equal(migration.data.instance.schemaVersion, 4);
  assert.equal(migration.data.instance.recoveryGeneration, (await oldCore.execute('getInstance', {}, oldContext)).data.recoveryGeneration);

  const context = { instanceManifestFilePath: migration.data.targetManifestFilePath };
  const inspection = { inboxId: 'receiver' };

  for (const [operation, input] of [
    ['getMessage', { ...inspection, messageId: 'original' }],
    ['getOutgoingMessage', { inboxId: 'sender', messageId: 'original' }],
    ['getMutationStatus', { requestId: 'configure' }],
    ['getRoute', inspection],
  ]) {
    const previous = await oldCore.execute(operation, input, oldContext);
    assert.equal(previous.ok, true, JSON.stringify(previous));
    assert.deepEqual(await execute(operation, input, context), previous);
  }

  const previousAttempts = await oldCore.execute('listNotificationAttempts', inspection, oldContext);
  const attempts = await execute('listNotificationAttempts', inspection, context);
  assert.equal(attempts.data.items.length, 1);
  assert.deepEqual(attempts.data.items, previousAttempts.data.items);
  assert.ok(attempts.data.items[0].effectId);
  assert.equal((await execute('getRoute', inspection, context)).data.route.uncertainHold.attemptId, attempts.data.items[0].attemptId);
}
