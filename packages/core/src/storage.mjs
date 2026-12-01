import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as performanceHooks from 'node:perf_hooks';
import * as sqlite from 'node:sqlite';

import { InboxError, fail } from './errors.mjs';
import { fingerprint, parseJson } from './json.mjs';
import { defaults, mergeSettings } from './settings.mjs';

const schemaVersion = 1;
const applicationId = 1095323202;

/** Durable adapter boundary: synchronous consistent read and serialized atomic transaction.
 * Callbacks must not perform asynchronous work or external side effects. */
export function openStore(context, options = {}) {
  if (!context?.instanceManifestFilePath) fail('INSTANCE_REQUIRED', 'Select an explicit instance manifest.');
  if (!path.isAbsolute(context.instanceManifestFilePath)) fail('INVALID_INPUT', 'The manifest path must be absolute.');
  const manifest = readManifest(context.instanceManifestFilePath);
  if (!fs.existsSync(manifest.storage.options.databaseFilePath)) fail('INSTANCE_NOT_FOUND', 'Instance storage does not exist.');
  return connectStore(context, manifest, false, options);
}

export function createStore(input, options = {}) {
  requireBudget(options.deadlineAtMonotonic);
  const manifest = { version: 1, instanceId: input.instanceId, storage: input.storage };
  validateManifest(manifest);
  validateArtifactLocations(input.manifestFilePath, input.storage.options.databaseFilePath);
  const context = { instanceManifestFilePath: input.manifestFilePath, deadlineMs: options.deadlineMs };
  const settings = mergeSettings(defaults, input.settings);
  const creationDigest = fingerprint({ ...input, settings });
  const initializationFilePath = `${input.storage.options.databaseFilePath}.init`;
  const marker = { version: 1, instanceId: input.instanceId, creationDigest, manifestFilePath: input.manifestFilePath };

  try {
    if (fs.existsSync(input.manifestFilePath) && fingerprint(readManifest(input.manifestFilePath)) !== fingerprint(manifest)) fail('INSTANCE_MISMATCH', 'The manifest already identifies another instance or storage location.');
    fs.mkdirSync(path.dirname(input.manifestFilePath), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.dirname(input.storage.options.databaseFilePath), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(initializationFilePath)) {
      if (['', '.signal', '-wal', '-shm', '-journal'].some((suffix) => fs.existsSync(input.storage.options.databaseFilePath + suffix))) fail('INSTANCE_MISMATCH', 'Existing storage or adapter artifacts have no matching initialization identity.');
      try { writeAtomicExclusive(initializationFilePath, JSON.stringify(marker)); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const savedMarker = parseJson(readUtf8(initializationFilePath));
    if (savedMarker.creationDigest !== creationDigest || savedMarker.manifestFilePath !== input.manifestFilePath) fail('INTENT_CONFLICT', 'Instance creation identity is already bound to different intent.');
    options.fault?.('afterInitializationRecord');

    if (!fs.existsSync(input.storage.options.databaseFilePath)) {
      try { writeExclusive(input.storage.options.databaseFilePath, ''); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const store = connectStore(context, manifest, true, options);
    try {
      store.initialize(() => {
        const now = new Date().toISOString();
        return {
          instance: { instanceId: input.instanceId, schemaVersion, createdAt: now, revision: '0', storageDriver: 'sqlite', settings },
          creationDigest,
          cursorSecret: crypto.randomBytes(32).toString('hex'),
          inboxes: {}, messages: {}, sends: {}, mutations: {}, routes: {}, attempts: {},
          inboxPosition: '0', engineCursor: '0',
          engine: { ownerId: null, ownerEpoch: '0', leaseUntil: null, status: 'stopped', lastHeartbeatAt: null, lastReconciliationAt: null, inspectionExecutableFilePath: null },
        };
      });
      if (store.read((state) => state.creationDigest) !== creationDigest) fail('INTENT_CONFLICT', 'Instance creation intent differs from the saved identity.');
      options.fault?.('afterStorageInitialization');
      writeManifest(input.manifestFilePath, manifest);
      options.fault?.('afterManifestCommit');
      store.signalChanges();
      return store.read((state) => state.instance, { deadlineAtMonotonic: Infinity });
    } finally { store.close(); }
  } catch (error) {
    if (error instanceof InboxError && error.code === 'DEADLINE_EXCEEDED' && fs.existsSync(initializationFilePath)) throw new InboxError(error.code, 'Creation reached a durable initialization boundary before its budget expired. Retry the original creation input.', { retryOperation: 'createInstance' }, true, 'unknown');
    throw getStorageError(error, 'unknown');
  }
}

function connectStore(context, manifest, initializing, options = {}) {
  let database;
  const databaseFilePath = manifest.storage.options.databaseFilePath;
  try {
    database = new sqlite.DatabaseSync(databaseFilePath, { open: true, readOnly: options.readOnly ?? false, enableForeignKeyConstraints: true });
    database.exec(`PRAGMA busy_timeout=${Math.min(context.deadlineMs ?? 30000, 300000)};`);
    const sqliteVersion = database.prepare('SELECT sqlite_version() AS version').get().version.split('.').map(Number);
    if (sqliteVersion[0] < 3 || (sqliteVersion[0] === 3 && (sqliteVersion[1] < 51 || (sqliteVersion[1] === 51 && sqliteVersion[2] < 3)))) fail('STORAGE_UNSUPPORTED', 'SQLite 3.51.3 or newer is required for the concurrent WAL storage profile.');
    const storedSchema = database.prepare('PRAGMA user_version').get().user_version;
    const storedApplication = database.prepare('PRAGMA application_id').get().application_id;
    if (storedSchema > schemaVersion) fail('SCHEMA_UNSUPPORTED', 'This database requires a newer schema reader.');
    if ((!initializing && storedSchema !== schemaVersion) || (storedApplication !== applicationId && !(initializing && storedSchema === 0 && storedApplication === 0))) fail('INSTANCE_MISMATCH', 'Storage is not a compatible Agent Inbox instance.');
    if (!initializing || storedSchema !== 0) validateState(readState(), manifest);
    if (initializing && storedSchema === 0 && database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().length) fail('INSTANCE_MISMATCH', 'Initialization refuses unrelated existing database tables.');

    if (!options.readOnly) {
      if (initializing) database.exec('PRAGMA journal_mode=WAL;');
      database.exec('PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA checkpoint_fullfsync=ON;');
    }
    if (options.maxPageCount !== undefined) {
      if (!Number.isSafeInteger(options.maxPageCount) || options.maxPageCount < 1) fail('CONFIG_INVALID', 'Invalid adapter page cap.');
      database.exec(`PRAGMA max_page_count=${options.maxPageCount}`);
    }
    const changeSignalFilePath = `${databaseFilePath}.signal`;
    return {
      context,
      storageFilePath: databaseFilePath,
      changeSignalFilePath,
      read(callback, callOptions = {}) {
        try {
          const deadlineAtMonotonic = callOptions.deadlineAtMonotonic ?? options.deadlineAtMonotonic;
          applyBudget(deadlineAtMonotonic);
          const result = callback(readState());
          requireBudget(deadlineAtMonotonic);
          return result;
        }
        catch (error) { throw getStorageError(error, 'noEffect'); }
      },
      transact(callback, callOptions = {}) {
        let commitStarted = false;
        const deadlineAtMonotonic = callOptions.deadlineAtMonotonic ?? options.deadlineAtMonotonic;
        try {
          applyBudget(deadlineAtMonotonic);
          database.exec('BEGIN IMMEDIATE');
          const state = readState();
          validateState(state, manifest);
          const result = callback(state);
          if (result instanceof Promise) fail('INTERNAL_ERROR', 'Storage transactions must be synchronous.');
          const stateContent = JSON.stringify(state);
          requireBudget(deadlineAtMonotonic);
          database.prepare('UPDATE state SET content = ? WHERE id = 1').run(stateContent);
          requireBudget(deadlineAtMonotonic);
          commitStarted = true;
          database.exec('COMMIT');
          return result;
        } catch (error) {
          try { database.exec('ROLLBACK'); } catch { /* The transaction may already be closed. */ }
          throw getStorageError(error, commitStarted ? 'unknown' : 'noEffect');
        }
      },
      initialize(createState) {
        try {
          applyBudget(options.deadlineAtMonotonic);
          database.exec('BEGIN IMMEDIATE');
          database.exec('CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), content TEXT NOT NULL)');
          const row = database.prepare('SELECT content FROM state WHERE id = 1').get();
          if (!row) database.prepare('INSERT INTO state (id,content) VALUES (1,?)').run(JSON.stringify(createState()));
          requireBudget(options.deadlineAtMonotonic);
          database.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${schemaVersion}; COMMIT;`);
        } catch (error) {
          try { database.exec('ROLLBACK'); } catch { /* Initialization may not have begun. */ }
          throw error;
        }
      },
      signalChanges() {
        try {
          const signalFileHandle = fs.openSync(changeSignalFilePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
          try { fs.writeFileSync(signalFileHandle, crypto.randomUUID()); }
          finally { fs.closeSync(signalFileHandle); }
        }
        catch { /* Event hints are optional. Reconciliation reads authoritative state. */ }
      },
      close() { database.close(); },
    };
  } catch (error) {
    database?.close();
    throw getStorageError(error, 'noEffect');
  }

  function applyBudget(deadlineAtMonotonic) {
    requireBudget(deadlineAtMonotonic);
    if (Number.isFinite(deadlineAtMonotonic)) database.exec(`PRAGMA busy_timeout=${Math.max(1, Math.ceil(deadlineAtMonotonic - performanceHooks.performance.now()))}`);
  }

  function readState() {
    const row = database.prepare('SELECT content FROM state WHERE id = 1').get();
    if (!row) fail('INSTANCE_NOT_FOUND', 'Instance initialization has not committed.');
    // Storage is trusted JSON emitted by this adapter. Null prototypes prevent ID key collisions.
    return JSON.parse(row.content, (_key, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) return Object.assign(Object.create(null), value);
      return value;
    });
  }
}

function readManifest(manifestFilePath) {
  try {
    const manifest = parseJson(readUtf8(manifestFilePath));
    validateManifest(manifest);
    return manifest;
  } catch (error) {
    if (error.code === 'ENOENT') fail('INSTANCE_NOT_FOUND', 'Instance manifest does not exist.');
    throw getStorageError(error, 'noEffect');
  }
}

function validateManifest(manifest) {
  if (manifest.version !== 1) fail('UNSUPPORTED_VERSION', 'Unsupported instance manifest version.');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(manifest.instanceId ?? '')) fail('INSTANCE_MISMATCH', 'Manifest identity is invalid.');
  if (manifest.storage?.driver !== 'sqlite') fail('STORAGE_UNSUPPORTED', 'This release supports the sqlite driver.');
  if (!manifest.storage.options || typeof manifest.storage.options.databaseFilePath !== 'string' || !path.isAbsolute(manifest.storage.options.databaseFilePath) || manifest.storage.options.databaseFilePath.includes('\0')) fail('CONFIG_INVALID', 'SQLite requires an absolute databaseFilePath.');
  if (Object.keys(manifest).some((key) => !['version', 'instanceId', 'storage'].includes(key)) || Object.keys(manifest.storage).some((key) => !['driver', 'options'].includes(key)) || Object.keys(manifest.storage.options).some((key) => key !== 'databaseFilePath')) fail('CONFIG_INVALID', 'Unknown manifest or storage option.');
}

function validateState(state, manifest) {
  if (state.instance?.schemaVersion !== schemaVersion) fail('SCHEMA_UNSUPPORTED', 'Unsupported stored schema version.');
  if (state.instance.instanceId !== manifest.instanceId || state.instance.storageDriver !== manifest.storage.driver) fail('INSTANCE_MISMATCH', 'The manifest and stored instance identity differ.');
}

function writeExclusive(filePath, content) {
  const fileHandle = fs.openSync(filePath, 'wx', 0o600);
  try { fs.writeFileSync(fileHandle, content); fs.fsyncSync(fileHandle); }
  finally { fs.closeSync(fileHandle); }
  syncDirectory(path.dirname(filePath));
}

function writeManifest(manifestFilePath, manifest) {
  if (fs.existsSync(manifestFilePath)) {
    if (fingerprint(readManifest(manifestFilePath)) !== fingerprint(manifest)) fail('INSTANCE_MISMATCH', 'Existing manifest differs.');
    return;
  }
  const temporaryFilePath = `${manifestFilePath}.${crypto.randomUUID()}.tmp`;
  writeExclusive(temporaryFilePath, `${JSON.stringify(manifest, null, 2)}\n`);
  try {
    try { fs.linkSync(temporaryFilePath, manifestFilePath); }
    catch (error) {
      if (error.code !== 'EEXIST' || fingerprint(readManifest(manifestFilePath)) !== fingerprint(manifest)) throw error;
    }
    syncDirectory(path.dirname(manifestFilePath));
  } finally { fs.unlinkSync(temporaryFilePath); }
}

function syncDirectory(directoryPath) {
  const directoryHandle = fs.openSync(directoryPath, 'r');
  try { fs.fsyncSync(directoryHandle); }
  finally { fs.closeSync(directoryHandle); }
}

function getStorageError(error, outcome) {
  if (error instanceof InboxError) return error;
  const full = error.code === 'ENOSPC' || error.errcode === 13;
  return new InboxError(full ? 'STORAGE_FULL' : 'STORAGE_UNAVAILABLE', full ? 'Storage is full. Preserve the original request identity.' : 'Durable storage is unavailable. Preserve the original request identity.', { storageCode: typeof error.code === 'string' ? error.code : null, sqliteCode: typeof error.errcode === 'number' ? error.errcode : null }, true, outcome);
}

function validateArtifactLocations(manifestFilePath, databaseFilePath) {
  const manifestLocation = getCanonicalLocation(manifestFilePath);
  const databaseLocation = getCanonicalLocation(databaseFilePath);
  const suffixes = ['', '.init', '.signal', '-wal', '-shm', '-journal'];
  if (suffixes.some((suffix) => manifestLocation === getCanonicalLocation(databaseFilePath + suffix) || manifestLocation === databaseLocation + suffix)) fail('CONFIG_INVALID', 'Manifest location overlaps a reserved SQLite adapter artifact.');
}

function getCanonicalLocation(filePath) {
  const absoluteFilePath = path.resolve(filePath);
  if (fs.existsSync(absoluteFilePath)) return fs.realpathSync(absoluteFilePath);
  const parentDirPath = path.dirname(absoluteFilePath);
  if (parentDirPath === absoluteFilePath) return absoluteFilePath;
  return path.join(getCanonicalLocation(parentDirPath), path.basename(absoluteFilePath));
}

function writeAtomicExclusive(filePath, content) {
  const temporaryFilePath = `${filePath}.${crypto.randomUUID()}.tmp`;
  writeExclusive(temporaryFilePath, content);
  try {
    fs.linkSync(temporaryFilePath, filePath);
    syncDirectory(path.dirname(filePath));
  } finally { fs.unlinkSync(temporaryFilePath); }
}

function requireBudget(deadlineAtMonotonic) {
  if (deadlineAtMonotonic !== undefined && performanceHooks.performance.now() >= deadlineAtMonotonic) throw new InboxError('DEADLINE_EXCEEDED', 'The call budget expired before completion. Retry with the same identity.', {}, true, 'noEffect');
}

function readUtf8(filePath) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(filePath)); }
  catch (error) {
    if (error instanceof TypeError) fail('INVALID_INPUT', 'Configuration must contain valid UTF-8.');
    throw error;
  }
}
