import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as performanceHooks from 'node:perf_hooks';
import * as sqlite from 'node:sqlite';

import { AgentMailError, fail } from './errors.mjs';
import { fingerprint, parseJson } from './json.mjs';
import { defaults, mergeSettings } from './settings.mjs';
import { captureRecordRows, initializeRecordJournal, readRecordJournalClock, validateRecordJournal } from './storage-record-journal.mjs';

export const schemaVersion = 1;
export const collectionNames = ['mailboxes', 'messages', 'sends', 'mutations', 'routes', 'attempts', 'acceptances', 'peers'];
const applicationId = 0x414d414c;
const bodySizeIndexSql = 'CREATE INDEX bodies_reference_size ON bodies (body_ref, byte_count)';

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
  const creationDigest = fingerprint({ ...input, settings, ...(options.initialState ? { restoreDigest: fingerprint(options.initialState) } : {}) });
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
        if (options.initialState) return { ...structuredClone(options.initialState), creationDigest };
        return {
          instance: { instanceId: input.instanceId, schemaVersion, createdAt: now, revision: '0', storageDriver: 'sqlite', settings, recoveryGeneration: crypto.randomUUID(), recoveryBlocked: false },
          creationDigest,
          cursorSecret: crypto.randomBytes(32).toString('hex'),
          mailboxes: {}, messages: {}, sends: {}, mutations: {}, routes: {}, attempts: {}, acceptances: {}, peers: {},
          bodies: {}, bodySizes: {}, bodyBytesTotal: 0,
          mailboxPosition: '0', engineCursor: '0',
          engine: { ownerId: null, ownerEpoch: '0', leaseUntil: null, status: 'stopped', lastHeartbeatAt: null, lastReconciliationAt: null, lastReconciliationOwnerEpoch: null, inspectionExecutableFilePath: null, skippedRoutes: [] },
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
    if (error instanceof AgentMailError && error.code === 'DEADLINE_EXCEEDED' && fs.existsSync(initializationFilePath)) throw new AgentMailError(error.code, 'Creation reached a durable initialization boundary before its budget expired. Retry the original creation input.', { retryOperation: 'createInstance' }, true, 'unknown');
    throw getStorageError(error, 'unknown');
  }
}

export function readDatabaseSchema(database, initializing = false) {
  const storedApplication = database.prepare('PRAGMA application_id').get().application_id;

  if (storedApplication !== applicationId) {
    if (initializing && storedApplication === 0 && database.prepare('PRAGMA user_version').get().user_version === 0) return 0;
    fail('INSTANCE_MISMATCH', 'This database does not belong to Agent Mail.');
  }

  const storedSchema = database.prepare('PRAGMA user_version').get().user_version;

  if (storedSchema !== schemaVersion) fail('SCHEMA_UNSUPPORTED', 'Unsupported Agent Mail storage schema.');

  validateStorageLayout(database);
  readRecordJournalClock(database);
  return storedSchema;
}

function validateStorageLayout(database) {
  const index = database.prepare("SELECT sql FROM main.sqlite_schema WHERE type='index' AND name='bodies_reference_size'").get();

  if (index?.sql !== bodySizeIndexSql) fail('SCHEMA_UNSUPPORTED', 'The Agent Mail body size index is missing or has an unexpected definition.');
  validateRecordJournal(database);
}

function connectStore(context, manifest, initializing, options = {}) {
  let database;
  let observedDataVersion;
  let validatedSchemaVersion;
  let workVersion;
  const recordSnapshots = new WeakMap();
  const engineRecords = {};
  const databaseFilePath = manifest.storage.options.databaseFilePath;
  try {
    database = new sqlite.DatabaseSync(databaseFilePath, { open: true, readOnly: options.readOnly ?? false, enableForeignKeyConstraints: true });
    database.exec(`PRAGMA busy_timeout=${Math.min(context.deadlineMs ?? 30000, 300000)};`);
    const sqliteVersion = database.prepare('SELECT sqlite_version() AS version').get().version.split('.').map(Number);
    if (sqliteVersion[0] < 3 || (sqliteVersion[0] === 3 && (sqliteVersion[1] < 51 || (sqliteVersion[1] === 51 && sqliteVersion[2] < 3)))) fail('STORAGE_UNSUPPORTED', 'SQLite 3.51.3 or newer is required for the concurrent WAL storage profile.');
    const databaseSchema = readDatabaseSchema(database, initializing);

    if (databaseSchema === 0) {
      if (database.prepare("SELECT name FROM sqlite_master WHERE type='table'").get()) fail('INSTANCE_MISMATCH', 'Initialization refuses unrelated existing database tables.');
    } else {
      const metadataRow = database.prepare('SELECT content FROM state WHERE id=1').get();
      if (!metadataRow) fail('INSTANCE_NOT_FOUND', 'Instance initialization has not committed.');
      validateState(JSON.parse(metadataRow.content), manifest);
    }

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
      instanceId: manifest.instanceId,
      storageFilePath: databaseFilePath,
      changeSignalFilePath,
      read(callback, callOptions = {}) {
        try {
          const deadlineAtMonotonic = callOptions.deadlineAtMonotonic ?? options.deadlineAtMonotonic;
          applyBudget(deadlineAtMonotonic, callOptions.busyTimeoutMs);
          database.exec('BEGIN');
          try {
            // Sample before reading state. An intervening commit can then only
            // invalidate the observation early, never hide unobserved work.
            const version = callOptions.trackChanges ? getWorkVersion() : undefined;
            const state = callOptions.metadataOnly ? readMetadata().state : readState(null, callOptions.engineWork);
            const result = callOptions.trackChanges ? callback(state, version) : callback(state);
            if (result instanceof Promise) fail('INTERNAL_ERROR', 'Storage reads must be synchronous.');
            requireBudget(deadlineAtMonotonic);
            database.exec('COMMIT');
            return result;
          } catch (error) {
            try { database.exec('ROLLBACK'); } catch { /* Preserve the original read error. */ }
            throw error;
          }
        }
        catch (error) { throw getStorageError(error, 'noEffect'); }
      },
      transact(callback, callOptions = {}) {
        let commitStarted = false;
        const deadlineAtMonotonic = callOptions.deadlineAtMonotonic ?? options.deadlineAtMonotonic;
        try {
          let state;

          if (callOptions.metadataOnly) {
            applyBudget(deadlineAtMonotonic, callOptions.busyTimeoutMs);
            database.exec('BEGIN IMMEDIATE');
            state = readMetadata().state;
          } else {
            const preparationDeadlineAtMonotonic = Math.min(deadlineAtMonotonic ?? Infinity, performanceHooks.performance.now() + (context.deadlineMs ?? 30000));

            state = prepareTransactionState(preparationDeadlineAtMonotonic, callOptions);
          }

          validateState(state, manifest);
          const result = callback(state);
          if (result instanceof Promise) fail('INTERNAL_ERROR', 'Storage transactions must be synchronous.');
          const stateContent = callOptions.metadataOnly ? JSON.stringify(state) : persistState(state);
          requireBudget(deadlineAtMonotonic);
          database.prepare('UPDATE state SET content = ? WHERE id = 1').run(stateContent);
          requireBudget(deadlineAtMonotonic);
          // SQLite's data_version excludes this connection's own writes.
          // Invalidate before COMMIT in case its outcome is uncertain.
          if (!callOptions.metadataOnly || !callOptions.engineMaintenance) workVersion = undefined;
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
          database.exec('CREATE TABLE IF NOT EXISTS bodies (body_ref TEXT PRIMARY KEY, content TEXT NOT NULL, byte_count INTEGER NOT NULL)');
          database.exec('CREATE TABLE IF NOT EXISTS records (collection TEXT NOT NULL, record_key TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY(collection, record_key)) WITHOUT ROWID');
          const row = database.prepare('SELECT content FROM state WHERE id = 1').get();
          if (!row) {
            database.exec(bodySizeIndexSql);
            initializeRecordJournal(database);
            const state = createState();
            database.prepare('INSERT INTO state (id,content) VALUES (1,?)').run(persistState(state));
          }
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

  function getWorkVersion() {
    const dataVersion = database.prepare('PRAGMA data_version').get().data_version;

    if (!workVersion || observedDataVersion !== dataVersion) {
      observedDataVersion = dataVersion;
      workVersion = Symbol();
    }

    return workVersion;
  }

  function applyBudget(deadlineAtMonotonic, busyTimeoutMs) {
    requireBudget(deadlineAtMonotonic);
    const remainingMs = Number.isFinite(deadlineAtMonotonic) ? deadlineAtMonotonic - performanceHooks.performance.now() : context.deadlineMs ?? 30000;
    const waitMs = Math.max(1, Math.ceil(Math.min(remainingMs, busyTimeoutMs ?? remainingMs)));
    database.exec(`PRAGMA busy_timeout=${waitMs}`);
  }

  function prepareTransactionState(deadlineAtMonotonic, callOptions) {
    const maxSnapshotAttempts = callOptions.maxSnapshotAttempts ?? Infinity;

    if (maxSnapshotAttempts !== Infinity && (!Number.isSafeInteger(maxSnapshotAttempts) || maxSnapshotAttempts < 1)) {
      fail('CONFIG_INVALID', 'Invalid adapter snapshot-attempt cap.');
    }

    const preparationRecords = maxSnapshotAttempts === 1 ? null : {};

    for (let snapshotAttempt = 1; ; snapshotAttempt += 1) {
      applyBudget(deadlineAtMonotonic, callOptions.busyTimeoutMs);

      // The token precedes the read snapshot, so a concurrent commit can only cause a conservative retry.
      const dataVersion = database.prepare('PRAGMA data_version').get().data_version;

      database.exec('BEGIN');

      const state = readState(preparationRecords, callOptions.engineWork);

      requireBudget(deadlineAtMonotonic);
      database.exec('COMMIT');
      applyBudget(deadlineAtMonotonic, callOptions.busyTimeoutMs);
      database.exec('BEGIN IMMEDIATE');

      const currentDataVersion = database.prepare('PRAGMA data_version').get().data_version;

      requireBudget(deadlineAtMonotonic);
      if (currentDataVersion === dataVersion) return state;

      database.exec('ROLLBACK');

      if (snapshotAttempt >= maxSnapshotAttempts) {
        throw new AgentMailError('STORAGE_UNAVAILABLE', 'Concurrent changes prevented a current transaction snapshot. Retry the original request.', { storageCode: 'SNAPSHOT_CHANGED', sqliteCode: null }, true, 'noEffect');
      }
    }
  }

  function readMetadata() {
    // An open handle can outlive a schema change on another connection.
    const currentSchemaVersion = database.prepare('PRAGMA main.schema_version').get().schema_version;

    if (validatedSchemaVersion !== currentSchemaVersion) {
      validateStorageLayout(database);
      validatedSchemaVersion = currentSchemaVersion;
    }

    const clock = readRecordJournalClock(database);
    const row = database.prepare('SELECT content FROM state WHERE id = 1').get();
    if (!row) fail('INSTANCE_NOT_FOUND', 'Instance initialization has not committed.');
    return { state: JSON.parse(row.content), clock, currentSchemaVersion };
  }

  function readState(preparationRecords, engineWork) {
    const { state, clock, currentSchemaVersion } = readMetadata();
    const recordSnapshot = new Map();

    for (const collectionName of collectionNames) state[collectionName] = Object.create(null);
    const workRows = engineWork ? captureRecordRows(database, engineRecords, clock, currentSchemaVersion, isEngineRecord) : null;
    const rawRecords = workRows ?? (preparationRecords ? captureRecordRows(database, preparationRecords, clock, currentSchemaVersion) : database.prepare('SELECT collection, record_key, content FROM records').iterate());

    for (const record of rawRecords) loadRecord(record);

    // A completed send can still anchor the fair rotation of unresolved recipients.
    if (workRows && state.outboxCursor) {
      const [messageId] = state.outboxCursor.split('/');

      if (!Object.hasOwn(state.sends, messageId)) {
        const cursor = database.prepare("SELECT collection, record_key, content FROM records WHERE collection='sends' AND record_key=?").get(messageId);

        if (cursor) loadRecord(cursor);
      }
    }

    function loadRecord(record) {
      let records = state[record.collection];
      let recordKey = record.record_key;

      if (record.collection === 'messages') {
        const separator = record.record_key.indexOf('/');
        const mailboxId = record.record_key.slice(0, separator);

        recordKey = record.record_key.slice(separator + 1);
        state.messages[mailboxId] ??= Object.create(null);
        records = state.messages[mailboxId];
      }

      // Capture this snapshot's bytes. Copied descriptors materialize on their own receiver.
      const savedRecord = {
        content: record.content,
        get() {
          const parsedRecord = JSON.parse(record.content);
          const value = record.collection === 'acceptances' ? Object.assign(Object.create(null), parsedRecord) : parsedRecord;

          Object.defineProperty(this, recordKey, { value, enumerable: true, writable: true, configurable: true });
          return value;
        },
        set(value) {
          Object.defineProperty(this, recordKey, { value, enumerable: true, writable: true, configurable: true });
        },
      };

      Object.defineProperty(records, recordKey, { get: savedRecord.get, set: savedRecord.set, enumerable: true, configurable: true });
      recordSnapshot.set(`${record.collection}\0${record.record_key}`, savedRecord);
    }
    for (const mailboxId of Object.keys(state.mailboxes)) state.messages[mailboxId] ??= Object.create(null);
    state.bodies = Object.create(null);
    if (!workRows) {
      state.bodySizes = Object.create(null);
      state.bodyBytesTotal = 0;
      for (const bodyRow of database.prepare('SELECT body_ref, byte_count FROM bodies').iterate()) {
        state.bodySizes[bodyRow.body_ref] = bodyRow.byte_count;
        state.bodyBytesTotal += bodyRow.byte_count;
      }
    }
    recordSnapshots.set(state, recordSnapshot);
    Object.defineProperty(state, 'loadBody', {
      configurable: true,
      value(bodyRef) {
        if (Object.hasOwn(state.bodies, bodyRef)) return structuredClone(state.bodies[bodyRef]);
        const bodyRow = database.prepare('SELECT content FROM bodies WHERE body_ref = ?').get(bodyRef);
        if (!bodyRow) throw new AgentMailError('STORAGE_UNAVAILABLE', 'Retained content is missing from durable storage.', { bodyRef }, false, 'noEffect');
        return JSON.parse(bodyRow.content);
      },
    });
    return state;
  }

  function persistState(state) {
    const previousRecords = recordSnapshots.get(state) ?? new Map();
    const currentKeys = new Set();
    const bodyReferences = new Set();
    const removedBodyReferences = new Set();
    const upsertRecord = database.prepare('INSERT INTO records (collection, record_key, content) VALUES (?, ?, ?) ON CONFLICT(collection, record_key) DO UPDATE SET content=excluded.content');

    function persistRecord(collectionName, recordKey, records, propertyKey) {
      const key = `${collectionName}\0${recordKey}`;
      const previousRecord = previousRecords.get(key);
      const descriptor = Object.getOwnPropertyDescriptor(records, propertyKey);

      currentKeys.add(key);
      if (previousRecord && descriptor.get === previousRecord.get && descriptor.set === previousRecord.set) return;

      const value = records[propertyKey];
      const content = JSON.stringify(value);
      const bodyRef = getBodyReference(collectionName, value);

      if (bodyRef) bodyReferences.add(bodyRef);
      if (previousRecord?.content === content) return;

      if (previousRecord && (collectionName === 'sends' || collectionName === 'messages')) {
        const previousBodyRef = getBodyReference(collectionName, JSON.parse(previousRecord.content));

        if (previousBodyRef && previousBodyRef !== bodyRef) removedBodyReferences.add(previousBodyRef);
      }

      upsertRecord.run(collectionName, recordKey, content);
    }

    for (const collectionName of collectionNames) {
      const records = state[collectionName] ?? {};

      for (const recordKey of Object.keys(records)) {
        if (collectionName === 'messages') {
          const items = records[recordKey];

          for (const itemKey of Object.keys(items)) persistRecord(collectionName, `${recordKey}/${itemKey}`, items, itemKey);
          continue;
        }

        persistRecord(collectionName, recordKey, records, recordKey);
      }
    }

    const deleteRecord = database.prepare('DELETE FROM records WHERE collection=? AND record_key=?');

    for (const [key, previousRecord] of previousRecords) {
      if (currentKeys.has(key)) continue;

      const separator = key.indexOf('\0');
      const collectionName = key.slice(0, separator);

      if (collectionName === 'sends' || collectionName === 'messages') {
        const bodyRef = getBodyReference(collectionName, JSON.parse(previousRecord.content));

        if (bodyRef) removedBodyReferences.add(bodyRef);
      }

      deleteRecord.run(collectionName, key.slice(separator + 1));
    }

    persistBodies(state, bodyReferences, removedBodyReferences);

    const metadata = Object.fromEntries(Object.entries(state).filter(([key]) => !collectionNames.includes(key) && !['bodies', 'bodySizes', 'bodyBytesTotal'].includes(key)));

    return JSON.stringify(metadata);
  }

  function persistBodies(state, bodyReferences, removedBodyReferences) {
    state.bodySizes ??= Object.create(null);
    state.bodyBytesTotal ??= Object.values(state.bodySizes).reduce((total, size) => total + size, 0);

    const bodyCandidates = new Set([...removedBodyReferences, ...Object.keys(state.bodies ?? {})]);

    if (!recordSnapshots.has(state)) {
      for (const bodyRef of Object.keys(state.bodySizes)) bodyCandidates.add(bodyRef);
    }

    if (!bodyCandidates.size) return;

    // The record patch is complete. Resolve only removals or staged bodies with no known owner.
    if ([...bodyCandidates].some((bodyRef) => !bodyReferences.has(bodyRef))) {
      const retainedBodies = database.prepare(`
        SELECT json_extract(content, '$.intent.bodyRef') AS body_ref FROM records
        WHERE collection='sends' AND json_type(content, '$.intent.bodyRef')='text'
        UNION ALL
        SELECT json_extract(content, '$.bodyRef') AS body_ref FROM records
        WHERE collection='messages' AND json_extract(content, '$.deleted') IS NOT TRUE
          AND json_type(content, '$.bodyRef')='text'
      `);

      for (const row of retainedBodies.iterate()) {
        if (bodyCandidates.has(row.body_ref)) bodyReferences.add(row.body_ref);
      }
    }

    const insertBody = database.prepare('INSERT OR IGNORE INTO bodies (body_ref, content, byte_count) VALUES (?, ?, ?)');

    for (const [bodyRef, body] of Object.entries(state.bodies ?? {})) {
      if (!bodyReferences.has(bodyRef)) continue;

      const content = JSON.stringify(body);

      if (fingerprint(body) !== bodyRef) fail('INTERNAL_ERROR', 'Retained body does not match its immutable reference.');

      const bodyBytes = Buffer.byteLength(content);

      insertBody.run(bodyRef, content, bodyBytes);
      state.bodyBytesTotal += bodyBytes - (state.bodySizes[bodyRef] ?? 0);
      state.bodySizes[bodyRef] = bodyBytes;
    }

    const deleteBody = database.prepare('DELETE FROM bodies WHERE body_ref = ?');

    for (const bodyRef of bodyCandidates) {
      if (bodyReferences.has(bodyRef)) continue;

      deleteBody.run(bodyRef);
      state.bodyBytesTotal -= state.bodySizes[bodyRef] ?? 0;
      delete state.bodySizes[bodyRef];
    }
  }
}

export function getBodyReference(collectionName, record) {
  const bodyRef = collectionName === 'sends' ? record?.intent?.bodyRef
    : collectionName === 'messages' && !record?.deleted ? record?.bodyRef : null;

  return typeof bodyRef === 'string' ? bodyRef : null;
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

function isEngineRecord(row) {
  if (row.collection === 'messages') {
    const item = JSON.parse(row.content);

    return !item.deleted && item.metadata.readState === 'unread' && item.metadata.placement === 'inbox';
  }

  if (row.collection === 'sends') {
    return JSON.parse(row.content).recipients.some((recipient) => recipient.status === 'unresolved' || recipient.attemptId);
  }

  return row.collection === 'mailboxes' || row.collection === 'routes' || row.collection === 'attempts' || row.collection === 'peers';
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
  if (error instanceof AgentMailError) return error;
  const full = error.code === 'ENOSPC' || error.errcode === 13;
  return new AgentMailError(full ? 'STORAGE_FULL' : 'STORAGE_UNAVAILABLE', full ? 'Storage is full. Preserve the original request identity.' : 'Durable storage is unavailable. Preserve the original request identity.', { storageCode: typeof error.code === 'string' ? error.code : null, sqliteCode: typeof error.errcode === 'number' ? error.errcode : null }, true, outcome);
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
  if (deadlineAtMonotonic !== undefined && performanceHooks.performance.now() >= deadlineAtMonotonic) throw new AgentMailError('DEADLINE_EXCEEDED', 'The call budget expired before completion. Retry with the same identity.', {}, true, 'noEffect');
}

function readUtf8(filePath) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(filePath)); }
  catch (error) {
    if (error instanceof TypeError) fail('INVALID_INPUT', 'Configuration must contain valid UTF-8.');
    throw error;
  }
}
