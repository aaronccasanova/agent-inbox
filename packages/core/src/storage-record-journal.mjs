const recordJournalClockSql = "CREATE TABLE record_change_clock (singleton INTEGER PRIMARY KEY CHECK(singleton=1), format_version INTEGER NOT NULL CHECK(format_version=1), last_sequence INTEGER NOT NULL CHECK(typeof(last_sequence)='integer' AND last_sequence>=0), retained_after INTEGER NOT NULL CHECK(typeof(retained_after)='integer' AND retained_after>=0 AND retained_after<=last_sequence))";
const recordJournalEventsSql = "CREATE TABLE record_change_events (sequence INTEGER PRIMARY KEY CHECK(typeof(sequence)='integer' AND sequence>0), collection TEXT NOT NULL, record_key TEXT NOT NULL, previous_collection TEXT, previous_record_key TEXT)";
const recordJournalTriggerNames = ['record_change_insert', 'record_change_update', 'record_change_delete'];
const recordJournalTriggerSql = [
  ['INSERT', 'NEW.collection', 'NEW.record_key', 'NULL', 'NULL'],
  ['UPDATE', 'NEW.collection', 'NEW.record_key', "CASE WHEN OLD.collection<>NEW.collection OR OLD.record_key<>NEW.record_key THEN OLD.collection END", "CASE WHEN OLD.collection<>NEW.collection OR OLD.record_key<>NEW.record_key THEN OLD.record_key END"],
  ['DELETE', 'OLD.collection', 'OLD.record_key', 'NULL', 'NULL'],
].map(([event, collection, recordKey, previousCollection, previousRecordKey], index) => `CREATE TRIGGER ${recordJournalTriggerNames[index]} AFTER ${event} ON records BEGIN
  SELECT CASE WHEN (SELECT count(*) FROM record_change_clock WHERE singleton=1)<>1 THEN RAISE(ABORT, 'Record change clock is missing') END;
  UPDATE record_change_clock SET last_sequence=last_sequence+1, retained_after=max(0,last_sequence+1-1024) WHERE singleton=1;
  INSERT INTO record_change_events SELECT last_sequence, ${collection}, ${recordKey}, ${previousCollection}, ${previousRecordKey} FROM record_change_clock WHERE singleton=1;
  DELETE FROM record_change_events WHERE sequence <= (SELECT retained_after FROM record_change_clock WHERE singleton=1);
END`);
const recordJournalDefinitions = [
  { name: 'record_change_clock', sql: recordJournalClockSql },
  { name: 'record_change_events', sql: recordJournalEventsSql },
  ...recordJournalTriggerSql.map((sql, index) => ({ name: recordJournalTriggerNames[index], sql })),
].sort((first, second) => first.name.localeCompare(second.name));
const recordJournalSchemaNames = recordJournalDefinitions.map((definition) => definition.name);
const recordJournalSchemaQuery = `SELECT name,sql FROM main.sqlite_schema WHERE name IN (${recordJournalSchemaNames.map(() => '?').join(',')}) ORDER BY name`;
const recordJournalKeysQuery = `WITH changed_keys AS (
  SELECT collection,record_key FROM main.record_change_events WHERE sequence>? AND sequence<=?
  UNION SELECT previous_collection,previous_record_key FROM main.record_change_events WHERE sequence>? AND sequence<=? AND previous_collection IS NOT NULL
) SELECT changed_keys.collection,changed_keys.record_key,records.content FROM changed_keys
LEFT JOIN main.records ON records.collection=changed_keys.collection AND records.record_key=changed_keys.record_key`;

export function initializeRecordJournal(database) {
  database.exec(recordJournalClockSql);
  database.exec(recordJournalEventsSql);
  database.exec('INSERT INTO record_change_clock VALUES (1,1,0,0)');

  for (const sql of recordJournalTriggerSql) database.exec(sql);
}

// Call only inside the preparation read transaction. The raw image never escapes that preparation.
export function captureRecordRows(database, preparationRecords) {
  const schemaVersion = database.prepare('PRAGMA main.schema_version').get().schema_version;
  const schemaRows = database.prepare(recordJournalSchemaQuery).all(...recordJournalSchemaNames);
  const coverageValid = schemaRows.length === recordJournalDefinitions.length && schemaRows.every((row, index) => (
    row.name === recordJournalDefinitions[index].name && row.sql === recordJournalDefinitions[index].sql
  ));

  // An absent or unfamiliar optional journal must not prepare queries against its tables.
  const clock = coverageValid ? database.prepare('SELECT format_version AS formatVersion, CAST(last_sequence AS TEXT) AS lastSequence, CAST(retained_after AS TEXT) AS retainedAfter FROM main.record_change_clock WHERE singleton=1').get() : null;
  const clockValid = clock?.formatVersion === 1
    && /^(0|[1-9][0-9]*)$/.test(clock.lastSequence)
    && /^(0|[1-9][0-9]*)$/.test(clock.retainedAfter)
    && BigInt(clock.retainedAfter) <= BigInt(clock.lastSequence);
  const highSequence = clockValid ? BigInt(clock.lastSequence) : null;
  let reason = null;

  if (!preparationRecords.rows) reason = 'initial';
  else if (preparationRecords.disabled || !coverageValid || !clockValid) reason = 'coverage';
  // Recreated triggers cannot prove that intervening writes were logged.
  else if (preparationRecords.schemaVersion !== schemaVersion) reason = 'schema';
  else if (preparationRecords.sequence < BigInt(clock.retainedAfter) || preparationRecords.sequence > highSequence) reason = 'gap';
  else {
    const expectedCount = highSequence - preparationRecords.sequence;
    const interval = database.prepare('SELECT CAST(count(*) AS TEXT) AS count, CAST(min(sequence) AS TEXT) AS first, CAST(max(sequence) AS TEXT) AS last FROM main.record_change_events WHERE sequence>? AND sequence<=?').get(preparationRecords.sequence, highSequence);

    if (BigInt(interval.count) !== expectedCount || (expectedCount > 0n && (
      BigInt(interval.first) !== preparationRecords.sequence + 1n || BigInt(interval.last) !== highSequence
    ))) reason = 'continuity';
  }

  if (reason) {
    const rows = database.prepare('SELECT collection, record_key, content FROM main.records').all();

    preparationRecords.rows = new Map(rows.map((row) => [`${row.collection}\0${row.record_key}`, row]));
    preparationRecords.disabled = preparationRecords.disabled || reason !== 'initial' || !coverageValid || !clockValid;
  } else {
    const rows = database.prepare(recordJournalKeysQuery).all(preparationRecords.sequence, highSequence, preparationRecords.sequence, highSequence);

    for (const row of rows) {
      const key = `${row.collection}\0${row.record_key}`;

      if (row.content === null) preparationRecords.rows.delete(key);
      else preparationRecords.rows.set(key, row);
    }
  }

  preparationRecords.sequence = highSequence;
  preparationRecords.schemaVersion = schemaVersion;

  return preparationRecords.rows.values();
}
