import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as performanceHooks from 'node:perf_hooks';
import * as sqlite from 'node:sqlite';

import { AgentMailError, fail } from './errors.mjs';
import { fingerprint, parseJson } from './json.mjs';
import { collectionNames, createStore, getBodyReference, readDatabaseSchema } from './storage.mjs';

// Restore only to a fresh inspection copy. Dispatch stays blocked.
export function restoreInstance(input, options = {}) {
  const callOptions = { ...options, deadlineAtMonotonic: options.deadlineAtMonotonic ?? performanceHooks.performance.now() + (options.deadlineMs ?? 30000) };
  const snapshot = readSnapshot(input.sourceManifestFilePath, callOptions);
  const targetManifestFilePath = path.resolve(input.targetManifestFilePath);
  const targetDatabaseFilePath = path.resolve(input.targetDatabaseFilePath);

  const artifactSuffixes = ['', '.init', '.signal', '-wal', '-shm', '-journal'];
  const sourceLocations = new Set([input.sourceManifestFilePath, ...artifactSuffixes.flatMap((suffix) => [snapshot.databaseFilePath + suffix, getCanonicalLocation(snapshot.databaseFilePath) + suffix])].map(getCanonicalLocation));
  const targetLocations = [targetManifestFilePath, ...artifactSuffixes.flatMap((suffix) => [targetDatabaseFilePath + suffix, getCanonicalLocation(targetDatabaseFilePath) + suffix])].map(getCanonicalLocation);

  if (targetLocations.some((location) => sourceLocations.has(location))) fail('INVALID_INPUT', 'Target artifacts overlap the source instance. Use a separate target directory.');
  if (fs.existsSync(targetManifestFilePath) || artifactSuffixes.some((suffix) => fs.existsSync(targetDatabaseFilePath + suffix))) fail('INSTANCE_MISMATCH', 'Restore never overwrites existing target artifacts.');

  const state = snapshot.state;
  state.cursorSecret = crypto.randomBytes(32).toString('hex');
  state.instance.recoveryGeneration = crypto.randomUUID();
  state.instance.recoveryBlocked = true;
  state.instance.revision = String(BigInt(state.instance.revision) + 1n);
  state.instance.restoredAt = new Date().toISOString();
  state.engine = {
    ...state.engine,
    ownerId: null,
    leaseUntil: null,
    status: 'stopped',
    ownerEpoch: String(BigInt(state.engine.ownerEpoch) + 1n),
    lastReconciliationOwnerEpoch: null,
    inspectionExecutableFilePath: null,
    skippedRoutes: [],
  };

  for (const record of Object.values(state.sends)) {
    requireBudget(callOptions);
    for (const recipient of record.recipients) {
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

  // Commit the restored state before publishing the target manifest.
  // The source snapshot digest binds interrupted creation to that exact data.
  requireBudget(callOptions);

  try {
    const instance = createStore({
      instanceId: state.instance.instanceId,
      manifestFilePath: targetManifestFilePath,
      storage: { driver: 'sqlite', options: { databaseFilePath: targetDatabaseFilePath } },
      settings: state.instance.settings,
    }, { ...callOptions, initialState: state });

    return { instance, sourceSchemaVersion: snapshot.schemaVersion, targetManifestFilePath, targetDatabaseFilePath, quarantined: true };
  } catch (error) {
    if (!(error instanceof AgentMailError) || error.outcome !== 'unknown') throw error;

    const details = { ...error.details, recoveryAction: 'inspectTargetAndUseFreshTarget', targetManifestFilePath, targetDatabaseFilePath };
    delete details.retryOperation;

    throw new AgentMailError(error.code, 'Target creation may have left durable artifacts. Inspect the target before continuing, and use fresh target paths for another restore attempt.', details, false, 'unknown');
  }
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
    const sourceSchemaVersion = readDatabaseSchema(database);

    applyBudget(database, options);
    const row = database.prepare('SELECT content FROM state WHERE id=1').get();
    const state = parseJson(row?.content ?? 'null');

    if (state?.instance?.instanceId !== manifest.instanceId || state.instance.storageDriver !== manifest.storage.driver || state.instance.schemaVersion !== sourceSchemaVersion) fail('INSTANCE_MISMATCH', 'Source manifest and stored identity differ.');

    state.bodies = Object.create(null);
    const missingBodyReferences = new Set();

    for (const collectionName of collectionNames) state[collectionName] = Object.create(null);

    applyBudget(database, options);
    for (const record of database.prepare('SELECT collection, record_key, content FROM records').iterate()) {
      requireBudget(options);
      const value = parseJson(record.content);
      const bodyReference = getBodyReference(record.collection, value);

      if (bodyReference) missingBodyReferences.add(bodyReference);

      if (record.collection === 'messages') {
        const separator = record.record_key.indexOf('/');
        const mailboxId = record.record_key.slice(0, separator);
        state.messages[mailboxId] ??= Object.create(null);
        state.messages[mailboxId][record.record_key.slice(separator + 1)] = value;
        continue;
      }
      state[record.collection][record.record_key] = value;
    }
    for (const mailboxId of Object.keys(state.mailboxes)) state.messages[mailboxId] ??= Object.create(null);
    applyBudget(database, options);
    for (const bodyRow of database.prepare('SELECT body_ref, content FROM bodies').iterate()) {
      requireBudget(options);
      const body = parseJson(bodyRow.content);
      if (fingerprint(body) !== bodyRow.body_ref) fail('STORAGE_UNAVAILABLE', 'Source contains damaged retained content.');
      state.bodies[bodyRow.body_ref] = body;
      missingBodyReferences.delete(bodyRow.body_ref);
    }

    if (missingBodyReferences.size) fail('STORAGE_UNAVAILABLE', 'Source is missing referenced message content.');

    requireBudget(options);
    database.exec('COMMIT');
    return { state, schemaVersion: sourceSchemaVersion, databaseFilePath };
  } catch (error) {
    if (error instanceof AgentMailError) throw error;

    const details = { storageCode: typeof error.code === 'string' ? error.code : null, sqliteCode: typeof error.errcode === 'number' ? error.errcode : null };
    if (error.errcode === 5) requireBudget(options, details);

    const full = error.code === 'ENOSPC' || error.errcode === 13;
    throw new AgentMailError(full ? 'STORAGE_FULL' : 'STORAGE_UNAVAILABLE', 'The source snapshot could not be read.', details, true, 'noEffect');
  } finally {
    database?.close();
  }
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

  throw new AgentMailError('DEADLINE_EXCEEDED', 'The offline operation budget expired before target publication.', details, true, 'noEffect');
}

function applyBudget(database, options) {
  requireBudget(options);
  if (!Number.isFinite(options.deadlineAtMonotonic)) return;

  const remainingMs = Math.max(1, Math.ceil(options.deadlineAtMonotonic - performanceHooks.performance.now()));

  database.exec(`PRAGMA busy_timeout=${remainingMs}`);
}
