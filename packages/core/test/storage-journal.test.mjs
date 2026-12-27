import * as assert from "node:assert/strict";
import * as sqlite from "node:sqlite";
import * as test from "node:test";

import { createFixture } from "../../../tests/helpers.mjs";

import { recordOutboxMessage } from "../src/outbox.mjs";
import { openStore } from "../src/storage.mjs";

test.test("Journal retries refresh concurrent changes before one callback and preserve independent snapshots", async (testContext) => {
  const fixture = await createJournalFixture(testContext);
  const escaped = fixture.store.read((state) => state);
  let concurrentCommits = 0;
  let callbackCount = 0;
  const tracking = observePreparations(testContext, {
    beforeWriterBegin() {
      if (concurrentCommits >= 2) return;
      concurrentCommits += 1;
      fixture.otherStore.transact((state) => {
        state.engine.clockAnomalyCount = concurrentCommits;
        state.peers.constructor.marker = "concurrent-" + concurrentCommits;
        state.messages.receiver.original.metadata.readState = "read";
        if (concurrentCommits === 1) {
          delete state.mailboxes.transient;
          delete state.messages.transient;
          return;
        }
        delete state.peers.move;
        state.peers.__proto__ = { marker: "own property" };
        recordOutboxMessage(state, { messageId: "new-message", senderMailboxId: "sender", recipientAddresses: [{ instanceId: "test-instance", mailboxId: "receiver" }], body: { fresh: true } }, fixture.operationContext);
      });
    },
  });

  fixture.store.transact((state) => {
    callbackCount += 1;
    assert.equal(typeof Object.getOwnPropertyDescriptor(state.peers, "__proto__").get, "function");
    assert.deepEqual(structuredClone(state), fixture.otherStore.read((fresh) => structuredClone(fresh)));
    assert.equal(state.engine.clockAnomalyCount, 2);
    assert.equal(state.peers.constructor.marker, "concurrent-2");
    assert.equal(Object.hasOwn(state.peers, "move"), false);
    assert.equal(Object.hasOwn(state.mailboxes, "transient"), false);
    assert.equal(Object.hasOwn(state.messages, "transient"), false);
    assert.equal(state.messages.receiver.original.metadata.readState, "read");
    assert.equal(state.messages.receiver["new-message"].metadata.messageId, "new-message");
    assert.notEqual(state.messages.receiver.original, escaped.messages.receiver.original);
    state.peers.constructor.marker = "committed";
  });

  assert.equal(callbackCount, 1);
  assert.equal(concurrentCommits, 2);
  assert.equal(tracking.fullCaptures, 1);
  assert.equal(tracking.deltaReads, 2);
  assert.equal(escaped.peers.constructor.marker, "initial");
  assert.equal(escaped.messages.receiver.original.metadata.readState, "unread");
  assert.equal(Object.hasOwn(escaped.mailboxes, "transient"), true);
  escaped.peers.constructor.marker = "escaped mutation";
  assert.equal(fixture.otherStore.read((state) => state.peers.constructor.marker), "committed");
});

test.test("Journal deltas resolve key moves, replacement, deletion, and reinsertion from current rows", async (testContext) => {
  const fixture = await createJournalFixture(testContext);
  let changed = false;
  const tracking = observePreparations(testContext, {
    beforeWriterBegin() {
      if (changed) return;
      changed = true;
      fixture.database.exec("BEGIN IMMEDIATE");
      fixture.database.prepare("UPDATE records SET record_key='moved' WHERE collection='peers' AND record_key='move'").run();
      fixture.database.prepare("UPDATE records SET collection='routes', record_key='routed' WHERE collection='peers' AND record_key='moved'").run();
      fixture.database.prepare("DELETE FROM records WHERE collection='peers' AND record_key='constructor'").run();
      fixture.database.prepare("INSERT INTO records VALUES ('peers','constructor',?)").run(JSON.stringify({ marker: "reinserted" }));
      fixture.database.prepare("INSERT OR REPLACE INTO records VALUES ('peers','constructor',?)").run(JSON.stringify({ marker: "replaced" }));
      fixture.database.exec("COMMIT");
    },
  });

  let callbackCount = 0;
  fixture.store.transact((state) => {
    callbackCount += 1;
    assert.deepEqual(structuredClone(state), fixture.otherStore.read((fresh) => structuredClone(fresh)));
    assert.equal(Object.hasOwn(state.peers, "move"), false);
    assert.equal(Object.hasOwn(state.peers, "moved"), false);
    assert.equal(state.routes.routed.marker, "move");
    assert.equal(state.peers.constructor.marker, "replaced");
    state.peers.constructor.marker = "callback change";
  });

  assert.equal(callbackCount, 1);
  assert.equal(tracking.fullCaptures, 1);
  assert.equal(tracking.deltaReads, 1);
  assert.equal(fixture.otherStore.read((state) => state.peers.constructor.marker), "callback change");
});

test.test("Journal retention permits exactly 1024 events and falls back after 1025", async (testContext) => {
  for (const eventCount of [1024, 1025]) {
    await testContext.test(String(eventCount), async (caseContext) => {
      const fixture = await createJournalFixture(caseContext);
      let changed = false;
      let callbackCount = 0;
      const tracking = observePreparations(caseContext, {
        beforeWriterBegin() {
          if (changed) return;
          changed = true;
          writePeerChanges(fixture.database, eventCount);
        },
      });

      fixture.store.transact((state) => {
        callbackCount += 1;
        assert.equal(state.peers.constructor.marker, eventCount - 1);
        state.engine.clockAnomalyCount = 1;
      });

      assert.equal(callbackCount, 1);
      assert.equal(tracking.fullCaptures, eventCount === 1024 ? 1 : 2);
      assert.equal(tracking.deltaReads, eventCount === 1024 ? 1 : 0);
      assert.equal(fixture.database.prepare("SELECT count(*) AS count FROM record_change_events").get().count, 1024);
      assert.equal(fixture.otherStore.read((state) => state.peers.constructor.marker), eventCount - 1);
    });
  }
});

test.test("A missing journal event forces a full capture before the callback", async (testContext) => {
  const fixture = await createJournalFixture(testContext);
  let changed = false;
  const tracking = observePreparations(testContext, {
    beforeWriterBegin() {
      if (changed) return;
      changed = true;
      const sequence = readSequence(fixture.database);
      writePeerChanges(fixture.database, 3);
      fixture.database.prepare("DELETE FROM record_change_events WHERE sequence=?").run(sequence + 2n);
    },
  });

  let callbackCount = 0;
  fixture.store.transact((state) => {
    callbackCount += 1;
    assert.equal(state.peers.constructor.marker, 2);
  });

  assert.equal(callbackCount, 1);
  assert.equal(tracking.fullCaptures, 2);
  assert.equal(tracking.deltaReads, 0);
});

test.test("Missing or modified journal schema and trigger recreation force authoritative full capture", async (testContext) => {
  for (const change of ["missing tables", "missing trigger", "modified trigger", "recreated trigger", "initially modified trigger"]) {
    await testContext.test(change, async (caseContext) => {
      const fixture = await createJournalFixture(caseContext);
      const triggerSql = fixture.database.prepare("SELECT sql FROM sqlite_schema WHERE name='record_change_update'").get().sql;
      const replaceWithNoop = () => fixture.database.exec("DROP TRIGGER record_change_update; CREATE TRIGGER record_change_update AFTER UPDATE ON records BEGIN SELECT 1; END");

      if (change === "initially modified trigger") replaceWithNoop();

      let changed = false;
      let callbackCount = 0;
      const tracking = observePreparations(caseContext, {
        beforeWriterBegin() {
          if (changed) return;
          changed = true;
          if (change === "missing tables") {
            fixture.database.exec("DROP TRIGGER record_change_insert; DROP TRIGGER record_change_update; DROP TRIGGER record_change_delete; DROP TABLE record_change_events; DROP TABLE record_change_clock");
          } else if (change === "modified trigger") {
            replaceWithNoop();
          } else if (change !== "initially modified trigger") {
            fixture.database.exec("DROP TRIGGER record_change_update");
          }
          fixture.database.prepare("UPDATE records SET content=? WHERE collection='peers' AND record_key='constructor'").run(JSON.stringify({ marker: "unlogged" }));
          if (change === "recreated trigger") fixture.database.exec(triggerSql);
        },
      });

      fixture.store.transact((state) => {
        callbackCount += 1;
        assert.equal(state.peers.constructor.marker, "unlogged");
        state.engine.clockAnomalyCount = 1;
      });

      assert.equal(callbackCount, 1);
      assert.equal(tracking.fullCaptures, 2);
      assert.equal(tracking.deltaReads, 0);
      assert.equal(fixture.otherStore.read((state) => state.peers.constructor.marker), "unlogged");
    });
  }
});

test.test("Journal sequence comparisons remain exact across the JavaScript safe-integer boundary", async (testContext) => {
  const fixture = await createJournalFixture(testContext);
  const initialSequence = 9007199254740991n;

  fixture.database.prepare("UPDATE record_change_clock SET last_sequence=?, retained_after=? WHERE singleton=1").run(initialSequence, initialSequence - 1024n);

  let changed = false;
  const tracking = observePreparations(testContext, {
    beforeWriterBegin() {
      if (changed) return;
      changed = true;
      writePeerChanges(fixture.database, 3);
    },
  });

  let callbackCount = 0;
  fixture.store.transact((state) => {
    callbackCount += 1;
    assert.equal(state.peers.constructor.marker, 2);
  });

  assert.equal(callbackCount, 1);
  assert.equal(readSequence(fixture.database), initialSequence + 3n);
  assert.equal(tracking.fullCaptures, 1);
  assert.equal(tracking.deltaReads, 1);
});

test.test("Journal refresh failures do not invoke callbacks or leak the preparation image into later calls", async (testContext) => {
  const fixture = await createJournalFixture(testContext);
  let changed = false;
  let failDelta = true;
  let callbackCount = 0;
  const failure = Object.assign(new Error("Injected journal read failure"), { code: "ERR_SQLITE_ERROR", errcode: 10 });
  const tracking = observePreparations(testContext, {
    beforeWriterBegin() {
      if (changed) return;
      changed = true;
      writePeerChanges(fixture.database, 1);
    },
    afterDeltaRead() { if (failDelta) throw failure; },
  });

  assert.throws(() => fixture.store.transact(() => { callbackCount += 1; }), (error) => {
    assert.equal(error.code, "STORAGE_UNAVAILABLE");
    assert.equal(error.outcome, "noEffect");
    assert.equal(error.details.sqliteCode, 10);
    return true;
  });
  assert.equal(callbackCount, 0);

  failDelta = false;
  writePeerChanges(fixture.database, 2);
  fixture.store.transact((state) => {
    callbackCount += 1;
    assert.equal(state.peers.constructor.marker, 1);
    state.peers.constructor.marker = "next call";
  });

  assert.equal(callbackCount, 1);
  assert.equal(tracking.fullCaptures, 2);
  assert.equal(tracking.deltaReads, 1);
  assert.equal(fixture.otherStore.read((state) => state.peers.constructor.marker), "next call");
});

test.test("A failure after a native record write rolls back its journal events without replaying the callback", async (testContext) => {
  const fixture = await createJournalFixture(testContext);
  const before = captureDurableRows(fixture.database);
  let failWrite = true;
  let callbackCount = 0;
  let writtenSequence;
  observePreparations(testContext, {
    afterRecordWrite(database) {
      if (!failWrite) return;
      writtenSequence = readSequence(database);
      throw Object.assign(new Error("Injected failure after record and journal writes"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    },
  });

  assert.throws(() => fixture.store.transact((state) => {
    callbackCount += 1;
    state.peers.constructor.marker = "rolled back";
  }), { code: "STORAGE_UNAVAILABLE", outcome: "noEffect" });

  assert.equal(callbackCount, 1);
  assert.equal(writtenSequence, BigInt(before.clock.last_sequence) + 1n);
  assert.deepEqual(captureDurableRows(fixture.database), before);
  failWrite = false;
  fixture.store.transact((state) => { state.peers.constructor.marker = "next commit"; });
  assert.equal(fixture.otherStore.read((state) => state.peers.constructor.marker), "next commit");
});

test.test("Missing clock and sequence overflow reject writes without partially changing records or journal", async (testContext) => {
  for (const failure of ["missing clock", "overflow"]) {
    await testContext.test(failure, async (caseContext) => {
      const fixture = await createJournalFixture(caseContext);

      if (failure === "missing clock") fixture.database.exec("DELETE FROM record_change_clock");
      else fixture.database.prepare("UPDATE record_change_clock SET last_sequence=?, retained_after=? WHERE singleton=1").run(9223372036854775807n, 9223372036854774783n);

      const before = captureDurableRows(fixture.database);
      let callbackCount = 0;

      assert.throws(() => fixture.store.transact((state) => {
        callbackCount += 1;
        state.peers.constructor.marker = "must roll back";
      }), { code: "STORAGE_UNAVAILABLE", outcome: "noEffect" });

      assert.equal(callbackCount, 1);
      assert.deepEqual(captureDurableRows(fixture.database), before);
    });
  }
});

test.test("Engine snapshots refresh both sides of notification eligibility and keep the settled outbox cursor", async (testContext) => {
  const fixture = await createJournalFixture(testContext);
  const options = { engineWork: true, maxSnapshotAttempts: 1 };
  const original = fixture.store.read((state) => state, options);

  assert.deepEqual(Object.keys(original.sends), []);
  assert.equal(original.messages.receiver.original.metadata.readState, "unread");

  fixture.otherStore.transact((state) => {
    state.messages.receiver.original.metadata.readState = "read";
    state.messages.transient["transient-message"].metadata.placement = "archived";
    state.outboxCursor = "original/test-instance/receiver";
  });

  fixture.store.transact((state) => {
    assert.deepEqual(Object.keys(state.messages.receiver), []);
    assert.deepEqual(Object.keys(state.messages.transient), []);
    assert.deepEqual(Object.keys(state.sends), ["original"]);
    assert.equal(state.sends.original.recipients[0].status, "accepted");
    state.peers.constructor.marker = "observed";
  }, options);

  fixture.store.transact((state) => {
    assert.equal(state.peers.constructor.marker, "observed");
    assert.equal(state.messages.receiver.original.metadata.readState, "read");
    state.messages.receiver.original.metadata.readState = "unread";
    state.messages.transient["transient-message"].metadata.placement = "inbox";
    state.outboxCursor = null;
  });

  const current = fixture.store.read((state) => state, options);

  assert.deepEqual(Object.keys(current.sends), []);
  assert.deepEqual(Object.keys(current.messages.receiver), ["original"]);
  assert.deepEqual(Object.keys(current.messages.transient), ["transient-message"]);
  assert.equal(original.peers.constructor.marker, "initial");
});

test.test("Engine snapshots rebuild once after journal rollover and fall back when coverage disappears", async (testContext) => {
  const fixture = await createJournalFixture(testContext);
  const tracking = observePreparations(testContext);
  const readWork = () => fixture.store.read((state) => state, { engineWork: true });

  assert.equal(readWork().peers.constructor.marker, "initial");
  fixture.otherStore.transact((state) => { state.messages.receiver.original.metadata.readState = "read"; });
  writePeerChanges(fixture.database, 1025);

  const rebuilt = readWork();

  assert.equal(rebuilt.peers.constructor.marker, 1024);
  assert.deepEqual(Object.keys(rebuilt.messages.receiver), []);
  assert.equal(tracking.fullCaptures, 2);

  fixture.otherStore.transact((state) => { state.messages.receiver.original.metadata.readState = "unread"; });
  assert.deepEqual(Object.keys(readWork().messages.receiver), ["original"]);
  assert.equal(tracking.fullCaptures, 2);
  assert.equal(tracking.deltaReads, 1);

  fixture.database.exec("DROP TRIGGER record_change_update");
  writePeerChanges(fixture.database, 1);

  const fallback = readWork();

  assert.equal(fallback.peers.constructor.marker, 0);
  assert.ok(fallback.bodySizes);
  assert.equal(tracking.fullCaptures, 3);
});

async function createJournalFixture(testContext) {
  const fixture = await createFixture(testContext);

  for (const mailboxId of ["sender", "receiver", "transient"]) {
    assert.equal((await fixture.call("createMailbox", { mailboxId })).ok, true);
  }
  for (const [messageId, mailboxId] of [["original", "receiver"], ["transient-message", "transient"]]) {
    assert.equal((await fixture.call("sendMessage", { messageId, senderMailboxId: "sender", recipientAddresses: [{ instanceId: "test-instance", mailboxId }], body: messageId })).ok, true);
  }

  const store = openStore(fixture.context);
  const otherStore = openStore(fixture.context);
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  testContext.after(() => { store.close(); otherStore.close(); database.close(); });
  store.transact((state) => {
    state.peers.constructor = { marker: "initial" };
    state.peers.move = { marker: "move" };
  });

  return { ...fixture, store, otherStore, database, operationContext: { ...fixture.context, now: "2026-01-01T00:00:00.000Z" } };
}

function writePeerChanges(database, count) {
  const update = database.prepare("UPDATE records SET content=? WHERE collection='peers' AND record_key='constructor'");

  database.exec("BEGIN IMMEDIATE");
  for (let index = 0; index < count; index += 1) update.run(JSON.stringify({ marker: index }));
  database.exec("COMMIT");
}

function readSequence(database) {
  return BigInt(database.prepare("SELECT CAST(last_sequence AS TEXT) AS sequence FROM record_change_clock WHERE singleton=1").get().sequence);
}

function captureDurableRows(database) {
  return {
    metadata: database.prepare("SELECT content FROM state WHERE id=1").get().content,
    records: database.prepare("SELECT collection,record_key,content FROM records ORDER BY collection,record_key").all(),
    clock: database.prepare("SELECT format_version,CAST(last_sequence AS TEXT) AS last_sequence,CAST(retained_after AS TEXT) AS retained_after FROM record_change_clock WHERE singleton=1").get(),
    events: database.prepare("SELECT CAST(sequence AS TEXT) AS sequence,collection,record_key,previous_collection,previous_record_key FROM record_change_events ORDER BY sequence").all(),
  };
}

function observePreparations(testContext, hooks = {}) {
  const exec = sqlite.DatabaseSync.prototype.exec;
  const prepare = sqlite.DatabaseSync.prototype.prepare;
  const tracking = { fullCaptures: 0, deltaReads: 0 };
  let primaryDatabase;
  let phase = "idle";

  testContext.mock.method(sqlite.DatabaseSync.prototype, "exec", function (sql, ...argumentsRest) {
    primaryDatabase ??= this;
    if (this !== primaryDatabase) return exec.call(this, sql, ...argumentsRest);

    const normalizedSql = sql.trim().replace(/;$/, "").toUpperCase();

    if (normalizedSql === "BEGIN IMMEDIATE") hooks.beforeWriterBegin?.();
    const result = exec.call(this, sql, ...argumentsRest);
    if (normalizedSql === "BEGIN") phase = "read";
    if (normalizedSql === "BEGIN IMMEDIATE") phase = "writer";
    if (normalizedSql === "COMMIT" || normalizedSql === "ROLLBACK") phase = "idle";
    return result;
  });
  testContext.mock.method(sqlite.DatabaseSync.prototype, "prepare", function (sql, ...argumentsRest) {
    primaryDatabase ??= this;
    const statement = prepare.call(this, sql, ...argumentsRest);
    if (this !== primaryDatabase) return statement;

    const normalizedSql = sql.trim().replace(/\s+/g, " ");
    const isFullCapture = /^SELECT collection, record_key, content FROM (?:main\.)?records$/i.test(normalizedSql);
    const isDeltaRead = normalizedSql.includes("record_change_events") && /\bJOIN (?:main\.)?records\b/i.test(normalizedSql);

    if (/^INSERT INTO records\b/i.test(normalizedSql) && hooks.afterRecordWrite) {
      const run = statement.run;
      const database = this;

      testContext.mock.method(statement, "run", function (...queryArguments) {
        const result = run.apply(this, queryArguments);
        hooks.afterRecordWrite(database);
        return result;
      });
    }
    if (!isFullCapture && !isDeltaRead) return statement;

    assert.equal(phase, "read", "Snapshot query prepared outside a read transaction");
    function trackRead() {
      assert.equal(phase, "read", "Snapshot query executed outside a read transaction");
      if (isFullCapture) tracking.fullCaptures += 1;
      if (isDeltaRead) tracking.deltaReads += 1;
    }
    const all = statement.all;

    testContext.mock.method(statement, "all", function (...queryArguments) {
      trackRead();
      const rows = all.apply(this, queryArguments);
      if (isDeltaRead) hooks.afterDeltaRead?.();
      assert.equal(phase, "read");
      return rows;
    });
    const iterate = statement.iterate;

    testContext.mock.method(statement, "iterate", function* (...queryArguments) {
      trackRead();
      for (const row of iterate.apply(this, queryArguments)) {
        assert.equal(phase, "read");
        yield row;
      }
      if (isDeltaRead) hooks.afterDeltaRead?.();
    });
    return statement;
  });
  return tracking;
}
