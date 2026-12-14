import * as assert from "node:assert/strict";
import * as performanceHooks from "node:perf_hooks";
import * as sqlite from "node:sqlite";
import * as test from "node:test";

import { createFixture } from "../../../tests/helpers.mjs";

import { executeOperation } from "../src/operations.mjs";
import { getBody, recordOutgoingMessage } from "../src/outbox.mjs";
import { openStore } from "../src/storage.mjs";

test.test("Concurrent commits during prefetch and before writer acquisition discard stale snapshots before one callback", async (testContext) => {
  for (const boundary of ["beforeRecordsRead", "beforeWriterBegin"]) {
    await testContext.test(boundary, async (caseContext) => {
      const fixture = await createContentionFixture(caseContext);
      let concurrentCommits = 0;
      let callbackCount = 0;
      const tracking = trackTransactions(caseContext, {
        [boundary]() {
          if (concurrentCommits > 0) return;
          concurrentCommits += 1;
          fixture.otherStore.transact((state) => {
            state.engine.clockAnomalyCount = 7;
            state.messages.receiver.original.metadata.readState = "read";
            recordOutgoingMessage(state, { messageId: "concurrent", senderInboxId: "sender", recipientInboxIds: ["receiver"], body: "new content" }, fixture.operationContext);
          });
        },
      });

      const result = fixture.store.transact((state) => {
        callbackCount += 1;
        assert.equal(state.engine.clockAnomalyCount, 7);
        assert.equal(state.messages.receiver.original.metadata.readState, "read");
        assert.equal(Object.hasOwn(state.sends, "concurrent"), true);
        state.engine.clockAnomalyCount += 1;
        state.messages.receiver.original.metadata.placement = "archived";
        return "committed once";
      });

      assert.equal(result, "committed once");
      assert.equal(concurrentCommits, 1);
      assert.equal(callbackCount, 1);
      assert.equal(tracking.writerBegins, 2);
      assert.equal(tracking.writerCommits, 1);
      assert.equal(tracking.readCommits, 2);
      assert.equal(tracking.recordScans, 2);
      assert.equal(tracking.bodySizeScans, 2);
      fixture.otherStore.read((state) => {
        assert.equal(state.engine.clockAnomalyCount, 8);
        assert.equal(state.messages.receiver.original.metadata.readState, "read");
        assert.equal(state.messages.receiver.original.metadata.placement, "archived");
        assert.equal(getBody(state, state.messages.receiver.concurrent.bodyRef), "new content");
      });
    });
  }
});

test.test("A body pruned between prefetch and writer acquisition cannot be resurrected or mixed with fresh content", async (testContext) => {
  const fixture = await createContentionFixture(testContext);
  const originalBodyRef = fixture.otherStore.read((state) => state.messages.receiver.original.bodyRef);
  let pruned = false;
  let callbackCount = 0;
  const tracking = trackTransactions(testContext, {
    beforeWriterBegin() {
      if (pruned) return;
      pruned = true;
      fixture.otherStore.transact((state) => {
        executeOperation(state, "deleteMessages", { requestId: "delete-original", inboxId: "receiver", messageIds: ["original"] }, fixture.operationContext);
        executeOperation(state, "pruneOutgoingMessage", { requestId: "prune-original", inboxId: "sender", messageId: "original" }, fixture.operationContext);
        recordOutgoingMessage(state, { messageId: "fresh", senderInboxId: "sender", recipientInboxIds: ["receiver"], body: { fresh: true } }, fixture.operationContext);
      });
    },
  });

  fixture.store.transact((state) => {
    callbackCount += 1;
    assert.equal(state.messages.receiver.original.deleted, true);
    assert.equal(state.sends.original.intent.bodyRef, null);
    assert.equal(Object.hasOwn(state.bodySizes, originalBodyRef), false);
    assert.deepEqual(getBody(state, state.messages.receiver.fresh.bodyRef), { fresh: true });
    assert.equal(Object.keys(state.bodySizes).length, 1);
    state.inboxes.receiver.focus.enabled = true;
  });

  assert.equal(callbackCount, 1);
  assert.equal(tracking.writerBegins, 2);
  fixture.otherStore.read((state) => {
    assert.equal(state.messages.receiver.original.deleted, true);
    assert.equal(state.sends.original.intent.bodyRef, null);
    assert.equal(Object.hasOwn(state.bodySizes, originalBodyRef), false);
    assert.equal(Object.keys(state.bodySizes).length, 1);
    assert.equal(state.bodyBytesTotal, Buffer.byteLength(JSON.stringify({ fresh: true })));
    assert.deepEqual(getBody(state, state.messages.receiver.fresh.bodyRef), { fresh: true });
    assert.equal(state.inboxes.receiver.focus.enabled, true);
  });
});

test.test("A one-attempt preparation limit releases the stale writer lock without invoking the callback or inventing a SQLite error", async (testContext) => {
  const fixture = await createContentionFixture(testContext);
  let interfere = true;
  let callbackCount = 0;
  const tracking = trackTransactions(testContext, {
    beforeWriterBegin() {
      if (!interfere) return;
      fixture.otherStore.transact((state) => { state.engine.clockAnomalyCount = 1; });
    },
  });

  assert.throws(() => fixture.store.transact(() => { callbackCount += 1; }, { maxSnapshotAttempts: 1 }), (error) => {
    assert.equal(error.code, "STORAGE_UNAVAILABLE");
    assert.equal(error.retryable, true);
    assert.equal(error.outcome, "noEffect");
    assert.equal(error.details.storageCode, "SNAPSHOT_CHANGED");
    assert.equal(error.details.sqliteCode, null);
    return true;
  });
  assert.equal(callbackCount, 0);
  assert.equal(tracking.writerBegins, 1);
  assert.equal(tracking.writerCommits, 0);

  interfere = false;
  fixture.otherStore.transact((state) => { state.engine.clockAnomalyCount = 2; });
  fixture.store.transact((state) => {
    callbackCount += 1;
    assert.equal(state.engine.clockAnomalyCount, 2);
    state.engine.clockAnomalyCount = 3;
  }, { maxSnapshotAttempts: 1 });

  assert.equal(callbackCount, 1);
  assert.equal(fixture.otherStore.read((state) => state.engine.clockAnomalyCount), 3);
});

test.test("Repeated stale preparations exhaust the absolute budget before callbacks and release the writer", async (testContext) => {
  const fixture = await createContentionFixture(testContext);
  let now = 0;
  let callbackCount = 0;
  let concurrentCommits = 0;

  testContext.mock.method(performanceHooks.performance, "now", () => now);
  const tracking = trackTransactions(testContext, {
    beforeWriterBegin() {
      concurrentCommits += 1;
      fixture.otherStore.transact((state) => { state.engine.clockAnomalyCount = concurrentCommits; });
      now += 50;
    },
  });

  assert.throws(() => fixture.store.transact(() => { callbackCount += 1; }, { deadlineAtMonotonic: 120 }), { code: "DEADLINE_EXCEEDED", outcome: "noEffect" });
  assert.equal(callbackCount, 0);
  assert.equal(concurrentCommits, 3);
  assert.equal(tracking.writerCommits, 0);
  assert.equal(tracking.recordScans, 3);
  assert.equal(tracking.bodySizeScans, 3);
  fixture.otherStore.transact((state) => { state.engine.clockAnomalyCount = 4; });
  assert.equal(fixture.otherStore.read((state) => state.engine.clockAnomalyCount), 4);
});

test.test("Preparation expiry after a matching writer version check prevents the callback and releases the lock", async (testContext) => {
  const fixture = await createContentionFixture(testContext);
  let now = 0;
  let callbackCount = 0;

  testContext.mock.method(performanceHooks.performance, "now", () => now);
  const tracking = trackTransactions(testContext, { afterWriterVersion() { now = 120; } });

  assert.throws(() => fixture.store.transact(() => { callbackCount += 1; }, { deadlineAtMonotonic: 120 }), { code: "DEADLINE_EXCEEDED", outcome: "noEffect" });
  assert.equal(callbackCount, 0);
  assert.equal(tracking.writerBegins, 1);
  assert.equal(tracking.writerCommits, 0);
  fixture.otherStore.transact((state) => { state.engine.clockAnomalyCount = 1; });
  assert.equal(fixture.otherStore.read((state) => state.engine.clockAnomalyCount), 1);
});

test.test("The default preparation budget does not become a callback deadline while explicit transaction budgets still apply", async (testContext) => {
  for (const explicitDeadline of [false, true]) {
    await testContext.test(explicitDeadline ? "explicit deadline" : "preparation-only default", async (caseContext) => {
      const fixture = await createContentionFixture(caseContext);
      let now = 0;
      let callbackCount = 0;

      caseContext.mock.method(performanceHooks.performance, "now", () => now);
      const tracking = trackTransactions(caseContext);
      const callback = (state) => {
        callbackCount += 1;
        state.engine.clockAnomalyCount = 1;
        now = 31000;
        return "prepared before deadline";
      };

      if (explicitDeadline) {
        assert.throws(() => fixture.store.transact(callback, { deadlineAtMonotonic: 120 }), { code: "DEADLINE_EXCEEDED", outcome: "noEffect" });
      } else {
        assert.equal(fixture.store.transact(callback), "prepared before deadline");
      }

      assert.equal(callbackCount, 1);
      assert.equal(tracking.writerCommits, explicitDeadline ? 0 : 1);
      assert.equal(fixture.otherStore.read((state) => state.engine.clockAnomalyCount ?? 0), explicitDeadline ? 0 : 1);
    });
  }
});

test.test("Preparation completion, callback failure, and uncertain write completion never replay a callback", async (testContext) => {
  for (const failurePhase of ["readCommit", "callbackBusy", "callbackLocked", "writeCommit"]) {
    await testContext.test(failurePhase, async (caseContext) => {
      const fixture = await createContentionFixture(caseContext);
      let callbackCount = 0;
      const failure = Object.assign(new Error("Injected SQLite boundary failure"), { code: "ERR_SQLITE_ERROR", errcode: failurePhase === "callbackLocked" ? 6 : 5 });
      const tracking = trackTransactions(caseContext, {
        afterReadCommit() { if (failurePhase === "readCommit") throw failure; },
        afterWriteCommit() { if (failurePhase === "writeCommit") throw failure; },
      });

      assert.throws(() => fixture.store.transact((state) => {
        callbackCount += 1;
        state.engine.clockAnomalyCount = 1;
        if (failurePhase.startsWith("callback")) throw failure;
      }), (error) => {
        assert.equal(error.code, "STORAGE_UNAVAILABLE");
        assert.equal(error.outcome, failurePhase === "writeCommit" ? "unknown" : "noEffect");
        assert.equal(error.details.storageCode, "ERR_SQLITE_ERROR");
        assert.equal(error.details.sqliteCode, failure.errcode);
        return true;
      });
      assert.equal(callbackCount, failurePhase === "readCommit" ? 0 : 1);
      assert.equal(tracking.writerCommits, failurePhase === "writeCommit" ? 1 : 0);
      assert.equal(fixture.otherStore.read((state) => state.engine.clockAnomalyCount ?? 0), failurePhase === "writeCommit" ? 1 : 0);
      fixture.otherStore.transact((state) => { state.engine.clockAnomalyCount = 2; });
      assert.equal(fixture.otherStore.read((state) => state.engine.clockAnomalyCount), 2);
    });
  }
});

test.test("Metadata-only transactions acquire the writer without full record or body-size scans", async (testContext) => {
  const fixture = await createContentionFixture(testContext);
  const tracking = trackTransactions(testContext);
  let callbackCount = 0;

  fixture.store.transact((state) => {
    callbackCount += 1;
    state.engine.clockAnomalyCount = 1;
  }, { metadataOnly: true });

  assert.equal(callbackCount, 1);
  assert.equal(tracking.writerBegins, 1);
  assert.equal(tracking.writerCommits, 1);
  assert.equal(tracking.readCommits, 0);
  assert.equal(tracking.recordScans, 0);
  assert.equal(tracking.bodySizeScans, 0);
  fixture.otherStore.read((state) => {
    assert.equal(state.engine.clockAnomalyCount, 1);
    assert.equal(getBody(state, state.messages.receiver.original.bodyRef), "original content");
  });
});

async function createContentionFixture(testContext) {
  const fixture = await createFixture(testContext);

  for (const inboxId of ["sender", "receiver"]) assert.equal((await fixture.call("createInbox", { inboxId })).ok, true);
  assert.equal((await fixture.call("sendMessage", { messageId: "original", senderInboxId: "sender", recipientInboxIds: ["receiver"], body: "original content" })).ok, true);

  const store = openStore(fixture.context);
  const otherStore = openStore(fixture.context);

  testContext.after(() => { store.close(); otherStore.close(); });
  return { ...fixture, store, otherStore, operationContext: { ...fixture.context, now: "2026-01-01T00:00:00.000Z" } };
}

function trackTransactions(testContext, hooks = {}) {
  const exec = sqlite.DatabaseSync.prototype.exec;
  const prepare = sqlite.DatabaseSync.prototype.prepare;
  const tracking = { writerBegins: 0, writerCommits: 0, readCommits: 0, recordScans: 0, bodySizeScans: 0 };
  let primaryDatabase;
  let phase = "idle";

  testContext.mock.method(sqlite.DatabaseSync.prototype, "exec", function (sql, ...argumentsRest) {
    primaryDatabase ??= this;
    if (this !== primaryDatabase) return exec.call(this, sql, ...argumentsRest);

    const statement = sql.trim().replace(/;$/, "").toUpperCase();

    if (statement === "BEGIN IMMEDIATE") hooks.beforeWriterBegin?.();

    const previousPhase = phase;
    const result = exec.call(this, sql, ...argumentsRest);

    if (statement === "BEGIN") phase = "read";
    if (statement === "BEGIN IMMEDIATE") { phase = "writer"; tracking.writerBegins += 1; }
    if (statement === "ROLLBACK" || statement === "COMMIT") phase = "idle";
    if (statement === "COMMIT" && previousPhase === "read") {
      tracking.readCommits += 1;
      hooks.afterReadCommit?.();
    }
    if (statement === "COMMIT" && previousPhase === "writer") {
      tracking.writerCommits += 1;
      hooks.afterWriteCommit?.();
    }
    return result;
  });
  testContext.mock.method(sqlite.DatabaseSync.prototype, "prepare", function (sql, ...argumentsRest) {
    primaryDatabase ??= this;
    if (this !== primaryDatabase) return prepare.call(this, sql, ...argumentsRest);

    const isRecordScan = /^SELECT collection, record_key, content FROM records$/.test(sql);
    const isBodySizeScan = /^SELECT body_ref, byte_count FROM bodies$/.test(sql);

    if (isRecordScan) hooks.beforeRecordsRead?.();
    if (isRecordScan || isBodySizeScan) assert.equal(phase, "read", `Full snapshot query prepared in ${phase} phase: ${sql}`);

    const statement = prepare.call(this, sql, ...argumentsRest);

    if (sql === "PRAGMA data_version") {
      const get = statement.get;

      testContext.mock.method(statement, "get", function (...queryArguments) {
        const row = get.apply(this, queryArguments);

        if (phase === "writer") hooks.afterWriterVersion?.();
        return row;
      });
    }

    if (!isRecordScan && !isBodySizeScan) return statement;

    const iterate = statement.iterate;

    testContext.mock.method(statement, "iterate", function* (...iterationArguments) {
      assert.equal(phase, "read", `Full snapshot query executed in ${phase} phase: ${sql}`);
      if (isRecordScan) tracking.recordScans += 1;
      if (isBodySizeScan) tracking.bodySizeScans += 1;
      for (const row of iterate.apply(this, iterationArguments)) {
        assert.equal(phase, "read");
        yield row;
      }
    });
    return statement;
  });
  return tracking;
}
