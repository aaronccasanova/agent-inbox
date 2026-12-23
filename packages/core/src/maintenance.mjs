import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as performanceHooks from 'node:perf_hooks';
import * as sqlite from 'node:sqlite';

import { InboxError, fail } from './errors.mjs';
import { fingerprint, parseJson } from './json.mjs';
import { defaults, mergeSettings } from './settings.mjs';
import { createStore, getBodyReference, schemaVersion } from './storage.mjs';

/** Offline adoption always creates a separate copy. It never upgrades a live source. */
export function migrateInstance(input, options = {}) {
  return adoptInstance(input, false, options);
}

/** History-loss restoration creates an inspection copy with dispatch quarantined. */
export function restoreInstance(input, options = {}) {
  return adoptInstance(input, true, options);
}

function adoptInstance(input, quarantine, options) {
  const callOptions = { ...options, deadlineAtMonotonic: options.deadlineAtMonotonic ?? performanceHooks.performance.now() + (options.deadlineMs ?? 30000) };
  const snapshot = readSnapshot(input.sourceManifestFilePath, callOptions);
  const targetManifestFilePath = path.resolve(input.targetManifestFilePath);
  const targetDatabaseFilePath = path.resolve(input.targetDatabaseFilePath);

  if (quarantine && ![3, schemaVersion].includes(snapshot.schemaVersion)) fail('SCHEMA_UNSUPPORTED', 'Restore requires a schema 3 or 4 backup.');
  if (!quarantine && ![1, 3].includes(snapshot.schemaVersion)) fail('SCHEMA_UNSUPPORTED', 'Migration requires a schema 1 or 3 source.');

  const artifactSuffixes = ['', '.init', '.signal', '-wal', '-shm', '-journal'];
  const sourceLocations = new Set([input.sourceManifestFilePath, ...artifactSuffixes.flatMap((suffix) => [snapshot.databaseFilePath + suffix, getCanonicalLocation(snapshot.databaseFilePath) + suffix])].map(getCanonicalLocation));
  const targetLocations = [targetManifestFilePath, ...artifactSuffixes.flatMap((suffix) => [targetDatabaseFilePath + suffix, getCanonicalLocation(targetDatabaseFilePath) + suffix])].map(getCanonicalLocation);

  if (targetLocations.some((location) => sourceLocations.has(location))) fail('INVALID_INPUT', 'Target artifacts overlap the source instance. Use a separate target directory.');
  if (fs.existsSync(targetManifestFilePath) || artifactSuffixes.some((suffix) => fs.existsSync(targetDatabaseFilePath + suffix))) fail('INSTANCE_MISMATCH', 'Offline adoption never overwrites existing target artifacts.');
  if (!quarantine) requireStoppedSource(snapshot.state);

  const state = snapshot.schemaVersion === 1 ? migrateLegacyState(snapshot.state, callOptions) : snapshot.state;
  const legacySendCount = Object.values(state.sends).filter((record) => record.legacy).length;

  state.instance.schemaVersion = schemaVersion;
  state.instance.settings = mergeSettings(defaults, state.instance.settings);
  state.cursorSecret = crypto.randomBytes(32).toString('hex');

  // Intact schema 3 history already has peers and pending sends pinned to its generation.
  if (quarantine || snapshot.schemaVersion === 1) state.instance.recoveryGeneration = crypto.randomUUID();

  state.instance.recoveryBlocked = quarantine;
  state.instance.revision = String(BigInt(state.instance.revision) + 1n);
  state.instance.restoredAt = quarantine ? new Date().toISOString() : null;
  state.engine = {
    ...state.engine,
    ownerId: null,
    leaseUntil: null,
    status: 'stopped',
    ownerEpoch: String(BigInt(state.engine.ownerEpoch ?? '0') + 1n),
    inspectionExecutableFilePath: null,
    skippedRoutes: [],
  };

  if (quarantine) {
    for (const record of Object.values(state.sends)) {
      requireBudget(callOptions);
      for (const recipient of record.recipients ?? []) {
        if (recipient.status !== 'unresolved') continue;
        recipient.dispatchState = record.cancelledAt ? 'cancelled' : 'blocked';
        recipient.lastError = { code: 'RECOVERY_BLOCKED', message: 'Restored history requires external reconciliation.' };
        recipient.attemptId = null;
        recipient.ownerId = null;
        recipient.ownerEpoch = null;
        recipient.deadlineAt = null;
        recipient.nextAttemptAt = null;
      }
    }
  }

  // Full adopted state commits before the target manifest becomes visible.
  // The source snapshot digest binds interrupted creation to that exact data.
  requireBudget(callOptions);

  try {
    const instance = createStore({ instanceId: state.instance.instanceId, manifestFilePath: targetManifestFilePath, storage: { driver: 'sqlite', options: { databaseFilePath: targetDatabaseFilePath } }, settings: state.instance.settings }, { ...callOptions, initialState: { ...state, bodies: { ...snapshot.bodies, ...state.bodies } } });

    return { instance, sourceSchemaVersion: snapshot.schemaVersion, targetManifestFilePath, targetDatabaseFilePath, legacySendCount, quarantined: quarantine };
  } catch (error) {
    if (!(error instanceof InboxError) || error.outcome !== 'unknown') throw error;

    const details = { ...error.details, recoveryAction: 'inspectTargetAndUseFreshTarget', targetManifestFilePath, targetDatabaseFilePath };
    delete details.retryOperation;

    throw new InboxError(error.code, 'Target creation may have left durable artifacts. Inspect the target before continuing, and use fresh target paths for another adoption attempt.', details, false, 'unknown');
  }
}

function requireStoppedSource(state) {
  if (state.instance.recoveryBlocked) fail('RECOVERY_BLOCKED', 'Use restore to copy quarantined history. Migration cannot clear a quarantine.');

  if (state.engine?.ownerId) fail('ENGINE_BUSY', 'Stop the source engine before migration.', { phase: 'migration', reason: 'sourceOwnerPresent' });

  const activeAttempt = Object.values(state.attempts).some((attempt) => attempt.outcome === null)
    || Object.values(state.routes).some((route) => route.progress?.activeAttemptId)
    || Object.values(state.sends).some((record) => record.recipients?.some((recipient) => recipient.attemptId));

  if (activeAttempt) fail('ENGINE_BUSY', 'Recover outstanding claims with the source engine before migration.', { phase: 'migration', reason: 'sourceClaimsPresent' });
}

function readSnapshot(manifestFilePath, options) {
  let database;

  try {
    requireBudget(options);
    const manifest = parseJson(fs.readFileSync(manifestFilePath, 'utf8'));

    if (manifest.version !== 1 || manifest.storage?.driver !== 'sqlite' || !path.isAbsolute(manifest.storage.options?.databaseFilePath ?? '')) fail('INSTANCE_MISMATCH', 'Source manifest is not a supported SQLite instance.');

    const databaseFilePath = path.resolve(manifest.storage.options.databaseFilePath);
    requireBudget(options);
    database = new sqlite.DatabaseSync(databaseFilePath, { readOnly: true });

    applyBudget(database, options);
    database.exec('BEGIN');
    const sourceSchemaVersion = database.prepare('PRAGMA user_version').get().user_version;
    applyBudget(database, options);
    const applicationId = database.prepare('PRAGMA application_id').get().application_id;

    if (applicationId !== 1095323202 || ![1, 3, schemaVersion].includes(sourceSchemaVersion)) fail('SCHEMA_UNSUPPORTED', 'Source is not a supported Agent Inbox schema.');

    applyBudget(database, options);
    const row = database.prepare('SELECT content FROM state WHERE id=1').get();
    const state = parseJson(row?.content ?? 'null');

    if (state?.instance?.instanceId !== manifest.instanceId || state.instance.schemaVersion !== sourceSchemaVersion) fail('INSTANCE_MISMATCH', 'Source manifest and stored identity differ.');

    const bodies = Object.create(null);

    if (sourceSchemaVersion !== 1) {
      const missingBodyReferences = new Set();

      for (const name of ['inboxes', 'messages', 'sends', 'mutations', 'routes', 'attempts', 'acceptances', 'peers']) state[name] = Object.create(null);
      applyBudget(database, options);
      for (const record of database.prepare('SELECT collection, record_key, content FROM records').iterate()) {
        requireBudget(options);
        const value = parseJson(record.content);
        const bodyReference = getBodyReference(record.collection, value);

        if (bodyReference) missingBodyReferences.add(bodyReference);

        if (record.collection === 'messages') {
          const separator = record.record_key.indexOf('/');
          const inboxId = record.record_key.slice(0, separator);
          state.messages[inboxId] ??= Object.create(null);
          state.messages[inboxId][record.record_key.slice(separator + 1)] = value;
          continue;
        }
        state[record.collection][record.record_key] = value;
      }
      for (const inboxId of Object.keys(state.inboxes)) state.messages[inboxId] ??= Object.create(null);
      applyBudget(database, options);
      for (const bodyRow of database.prepare('SELECT body_ref, content FROM bodies').iterate()) {
        requireBudget(options);
        const body = parseJson(bodyRow.content);
        if (fingerprint(body) !== bodyRow.body_ref) fail('STORAGE_UNAVAILABLE', 'Source contains damaged retained content.');
        bodies[bodyRow.body_ref] = body;
        missingBodyReferences.delete(bodyRow.body_ref);
      }

      if (missingBodyReferences.size) fail('STORAGE_UNAVAILABLE', 'Source is missing referenced message content.');
    }

    requireBudget(options);
    database.exec('COMMIT');
    return { state, bodies, schemaVersion: sourceSchemaVersion, databaseFilePath };
  } catch (error) {
    if (error instanceof InboxError) throw error;

    const details = { storageCode: typeof error.code === 'string' ? error.code : null, sqliteCode: typeof error.errcode === 'number' ? error.errcode : null };
    if (error.errcode === 5) requireBudget(options, details);

    const full = error.code === 'ENOSPC' || error.errcode === 13;
    throw new InboxError(full ? 'STORAGE_FULL' : 'STORAGE_UNAVAILABLE', 'The source snapshot could not be read.', details, true, 'noEffect');
  } finally {
    database?.close();
  }
}

function migrateLegacyState(state, options) {
  const instanceId = state.instance.instanceId;

  state.bodies = Object.create(null);
  state.bodySizes = Object.create(null);
  state.bodyBytesTotal = 0;
  state.acceptances = Object.create(null);
  state.peers = Object.create(null);

  for (const inbox of Object.values(state.inboxes)) inbox.outgoingPosition = '0';

  for (const [messageId, record] of Object.entries(state.sends)) {
    requireBudget(options);
    const recipients = record.result.recipients.map((recipient) => ({ ...recipient, instanceId, dispatchState: recipient.status === 'unresolved' ? 'blocked' : 'complete', nextAttemptAt: null }));
    const sendResult = { ...record.result, originInstanceId: instanceId, outgoingRecorded: false, dispatchState: recipients.some((recipient) => recipient.status === 'unresolved') ? 'blocked' : 'complete', recipients, historicalContentUnavailable: true };

    delete sendResult.intentRegistered;
    state.sends[messageId] = { legacy: true, digest: record.digest, result: sendResult };
    state.acceptances[`${instanceId}/${messageId}`] = Object.create(null);

    for (const recipient of recipients) {
      if (recipient.status === 'unresolved') continue;
      state.acceptances[`${instanceId}/${messageId}`][recipient.inboxId] = { digest: record.digest, result: { ...recipient, digest: record.digest, recoveryGeneration: null } };
    }
  }

  for (const items of Object.values(state.messages)) {
    for (const item of Object.values(items)) {
      requireBudget(options);
      item.metadata.originInstanceId = instanceId;
      if (item.deleted) continue;

      item.metadata.senderInstanceId = item.metadata.senderInboxId ? instanceId : null;
      item.metadata.replyInstanceId = item.metadata.replyInboxId ? instanceId : null;
      item.metadata.inReplyToOriginInstanceId = item.metadata.inReplyToMessageId ? instanceId : null;
      item.recipientAddresses = item.recipientInboxIds.map((inboxId) => ({ instanceId, inboxId }));
      item.bodyRef = fingerprint(item.body);
      state.bodies[item.bodyRef] = item.body;
      delete item.body;
      delete item.recipientInboxIds;
    }
  }

  for (const attempt of Object.values(state.attempts)) {
    requireBudget(options);
    for (const member of attempt.coverage ?? []) member.originInstanceId = instanceId;
  }

  for (const mutation of Object.values(state.mutations)) mutation.result.version = 2;
  return state;
}

function getCanonicalLocation(filePath) {
  const absoluteFilePath = path.resolve(filePath);
  if (fs.existsSync(absoluteFilePath)) return fs.realpathSync(absoluteFilePath);
  const parentDirPath = path.dirname(absoluteFilePath);
  if (parentDirPath === absoluteFilePath) return absoluteFilePath;
  return path.join(getCanonicalLocation(parentDirPath), path.basename(absoluteFilePath));
}

function requireBudget(options, details = {}) {
  if (performanceHooks.performance.now() < options.deadlineAtMonotonic) return;

  throw new InboxError('DEADLINE_EXCEEDED', 'The offline operation budget expired before target publication.', details, true, 'noEffect');
}

function applyBudget(database, options) {
  requireBudget(options);
  if (!Number.isFinite(options.deadlineAtMonotonic)) return;

  const remainingMs = Math.max(1, Math.ceil(options.deadlineAtMonotonic - performanceHooks.performance.now()));

  database.exec(`PRAGMA busy_timeout=${remainingMs}`);
}
