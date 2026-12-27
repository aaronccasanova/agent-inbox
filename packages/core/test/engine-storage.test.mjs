import * as assert from "node:assert/strict";
import * as performanceHooks from "node:perf_hooks";
import * as sqlite from "node:sqlite";
import * as test from "node:test";

import { createFixture } from "../../../tests/helpers.mjs";

import { startEngine, stepEngine } from "../src/engine.mjs";
import { AgentMailError } from "../src/errors.mjs";
import { openStore } from "../src/storage.mjs";

const inspection = { inspectionExecutableFilePath: process.execPath };

// These wrappers retain the synchronous adapter contract. Faults occur before a
// callback or after its durable commit, so their outcome classification is explicit.
test.test("Worker renewal updates only metadata and preserves retained records and bodies", { timeout: 5000 }, async (testContext) => {
  const fixture = await createWorkerFixture(testContext);
  const body = { text: "retained content", nested: [false, null, "line\nend"] };

  requireSuccess(await fixture.call("createMailbox", { mailboxId: "participant" }));
  requireSuccess(await fixture.call("sendMessage", { messageId: "retained", recipientAddresses: [{ instanceId: "test-instance", mailboxId: "participant" }], body, quiet: true }));
  requireSuccess(await fixture.call("setFocus", { requestId: "focus", mailboxId: "participant", enabled: true }));

  const database = new sqlite.DatabaseSync(fixture.databaseFilePath, { readOnly: true });
  testContext.after(() => database.close());
  const retainedRows = readRetainedRows(database);

  assert.ok(retainedRows.records.some((record) => record.collection === "sends"));
  assert.ok(retainedRows.records.some((record) => record.collection === "messages"));
  assert.ok(retainedRows.records.some((record) => record.collection === "mutations"));
  assert.ok(retainedRows.bodies.length > 0);

  let now = Date.now();
  const originalNow = now;
  let acquired = false;
  let renewals = 0;
  const store = {
    ...fixture.store,
    transact(callback, callOptions) {
      const result = fixture.store.transact((state) => {
        if (callOptions.metadataOnly) {
          renewals += 1;
          assert.equal(Object.hasOwn(state, "sends"), false);
          assert.equal(Object.hasOwn(state, "messages"), false);
          assert.equal(Object.hasOwn(state, "bodies"), false);
        }

        return callback(state);
      }, callOptions);

      if (callOptions.metadataOnly) {
        assert.deepEqual(readRetainedRows(database), retainedRows);
        assert.equal(fixture.store.read((state) => state.engine.lastHeartbeatAt), new Date(now).toISOString());
      }

      if (!acquired) {
        acquired = true;
        now += 2500;
      }

      return result;
    },
  };
  const observation = await stepEngine(store, inspection, { clock: { now: () => now, monotonic: () => now - originalNow } });

  assert.equal(renewals, 1);
  assert.equal(observation.attemptsStarted, 0);
  assert.equal(observation.engineObservation.status, "stopped");
  assert.deepEqual(readRetainedRows(database), retainedRows);
  assert.deepEqual(requireSuccess(await fixture.call("getInboxMessage", { mailboxId: "participant", messageId: "retained" })).body, body);
  assert.deepEqual(requireSuccess(await fixture.call("getOutboxMessage", { mailboxId: "participant", messageId: "retained" })).body, body);
});

test.test("A worker's short busy timeout does not leak into subsequent ordinary adapter calls", async (testContext) => {
  const fixture = await createWorkerFixture(testContext, { deadlineMs: 1234 });
  const executeSql = sqlite.DatabaseSync.prototype.exec;
  const busyTimeouts = [];

  testContext.mock.method(sqlite.DatabaseSync.prototype, "exec", function (sql) {
    const result = executeSql.call(this, sql);

    if (sql.startsWith("PRAGMA busy_timeout=")) busyTimeouts.push(this.prepare("PRAGMA busy_timeout").get().timeout);

    return result;
  });

  const workerBudget = { busyTimeoutMs: 100, deadlineAtMonotonic: performanceHooks.performance.now() + 5000 };

  fixture.store.read((state) => state.instance, workerBudget);
  assert.equal(busyTimeouts.at(-1), 100);
  fixture.store.read((state) => state.instance);
  assert.equal(busyTimeouts.at(-1), 1234);

  assert.throws(() => fixture.store.transact(() => { throw new AgentMailError("INVALID_INPUT", "Injected callback rejection"); }, workerBudget), { code: "INVALID_INPUT" });
  assert.equal(busyTimeouts.at(-1), 100);
  fixture.store.transact((state) => { state.engine.clockAnomalyCount = 1; });
  assert.ok(busyTimeouts.at(-1) > 100 && busyTimeouts.at(-1) <= 1234);
  assert.equal(fixture.store.read((state) => state.engine.clockAnomalyCount), 1);
  assert.equal(busyTimeouts.at(-1), 1234);
});

test.test("Workers retry only no-effect SQLite BUSY and LOCKED failures, including extended codes", { timeout: 5000 }, async (testContext) => {
  for (const method of ["read", "transact"]) {
    for (const sqliteCode of [5, 6, 261, 262]) {
      await testContext.test(`${method}: SQLite ${sqliteCode}`, async (caseContext) => {
        const fixture = await createWorkerFixture(caseContext);
        let failures = 0;
        let pendingCallback;
        let retriedCallback = false;
        const store = {
          ...fixture.store,
          [method](callback, callOptions) {
            if (failures < 2) {
              pendingCallback ??= callback;
              assert.equal(callback, pendingCallback);
              assert.equal(callOptions.busyTimeoutMs, 100);
              failures += 1;
              throw new AgentMailError("STORAGE_UNAVAILABLE", "Injected lock contention", { sqliteCode }, true, "noEffect");
            }

            if (callback === pendingCallback) retriedCallback = true;

            return fixture.store[method](callback, callOptions);
          },
        };
        const observation = await stepEngine(store, inspection, { deadlineMs: 2000 });

        assert.equal(failures, 2);
        assert.equal(retriedCallback, true);
        assert.equal(observation.attemptsStarted, 0);
        assert.equal(observation.engineObservation.status, "stopped");
        assert.equal(fixture.store.read((state) => state.engine.ownerEpoch), "1");
      });
    }
  }
});

test.test("Workers surface ambiguous and non-lock storage failures without retrying", { timeout: 5000 }, async (testContext) => {
  const cases = [
    { name: "ambiguous BUSY", code: "STORAGE_UNAVAILABLE", sqliteCode: 5, outcome: "unknown" },
    { name: "ambiguous LOCKED", code: "STORAGE_UNAVAILABLE", sqliteCode: 6, outcome: "unknown" },
    { name: "I/O error", code: "STORAGE_UNAVAILABLE", sqliteCode: 10, outcome: "noEffect" },
    { name: "storage full", code: "STORAGE_FULL", sqliteCode: 5, outcome: "noEffect" },
    { name: "missing SQLite code", code: "STORAGE_UNAVAILABLE", sqliteCode: null, outcome: "noEffect" },
    { name: "nonnumeric SQLite code", code: "STORAGE_UNAVAILABLE", sqliteCode: "5", outcome: "noEffect" },
  ];

  for (const errorCase of cases) {
    await testContext.test(errorCase.name, async (caseContext) => {
      const fixture = await createWorkerFixture(caseContext);
      const failure = new AgentMailError(errorCase.code, "Injected adapter failure", { sqliteCode: errorCase.sqliteCode }, true, errorCase.outcome);
      let transactions = 0;
      const store = {
        ...fixture.store,
        transact() {
          transactions += 1;
          throw failure;
        },
      };

      await assert.rejects(stepEngine(store, inspection), (error) => error === failure);
      assert.equal(transactions, 1);
      assert.equal(fixture.store.read((state) => state.engine.ownerEpoch), "0");
    });
  }
});

test.test("An ambiguous committed ownership transaction is never repeated", { timeout: 5000 }, async (testContext) => {
  const fixture = await createWorkerFixture(testContext);
  let transactions = 0;
  const failure = new AgentMailError("STORAGE_UNAVAILABLE", "Injected uncertainty after commit", { sqliteCode: 5 }, true, "unknown");
  const store = {
    ...fixture.store,
    transact(callback, callOptions) {
      transactions += 1;
      fixture.store.transact(callback, callOptions);
      throw failure;
    },
  };

  await assert.rejects(stepEngine(store, inspection), (error) => error === failure);
  assert.equal(transactions, 1);
  const engine = fixture.store.read((state) => state.engine);

  assert.equal(engine.ownerEpoch, "1");
  assert.equal(engine.status, "running");
  assert.equal(typeof engine.ownerId, "string");
});

test.test("Persistent lock contention respects the bounded step deadline without invoking a callback", { timeout: 3000 }, async (testContext) => {
  const fixture = await createWorkerFixture(testContext);
  let transactions = 0;
  const failure = new AgentMailError("STORAGE_UNAVAILABLE", "Injected persistent contention", { sqliteCode: 5 }, true, "noEffect");
  const store = {
    ...fixture.store,
    transact() {
      transactions += 1;
      throw failure;
    },
  };

  await assert.rejects(stepEngine(store, inspection, { deadlineMs: 100 }), (error) => error === failure);
  assert.ok(transactions >= 1);
  assert.equal(fixture.store.read((state) => state.engine.ownerEpoch), "0");
});

test.test("A stop during an awaited admission prevents new work in both worker lanes", { timeout: 5000 }, async (testContext) => {
  for (const lane of ["outbox", "notification"]) {
    await testContext.test(lane, async (caseContext) => {
      const fixture = await createWorkerFixture(caseContext);

      requireSuccess(await fixture.call("createMailbox", { mailboxId: "participant" }));

      if (lane === "notification") {
        requireSuccess(await fixture.call("configureRoute", {
          requestId: "configure-route", mailboxId: "participant",
          action: { kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.stdin.resume()"], workingDirPath: fixture.directoryPath },
        }));
        requireSuccess(await fixture.call("setRouteEnabled", { requestId: "enable-route", mailboxId: "participant", enabled: true }));
      }

      const sendResult = requireSuccess(await fixture.call("sendMessage", { messageId: "waiting", recipientAddresses: [{ instanceId: "test-instance", mailboxId: "participant" }], body: "pending work" }, lane === "outbox" ? { recipientAvailability: () => ({ code: "STORAGE_UNAVAILABLE", evidence: "notAccepted" }) } : {}));

      assert.equal(sendResult.overall, lane === "outbox" ? "unresolved" : "accepted");

      let handle;
      let stopRequested = false;
      let stopScheduled = false;
      let transactionsAfterStop = 0;
      let invocations = 0;
      const pendingWork = fixture.store.read((state) => ({ sends: state.sends, attempts: state.attempts, routes: state.routes }));
      const store = {
        ...fixture.store,
        changeSignalFilePath: null,
        read(callback, callOptions) {
          const result = fixture.store.read(callback, callOptions);

          if (lane === "notification" && !stopScheduled && Array.isArray(result) && result.some((candidate) => candidate.mailboxId === "participant")) scheduleStop();

          return result;
        },
        transact(callback, callOptions) {
          if (stopRequested) transactionsAfterStop += 1;

          let reconciled = false;
          const result = fixture.store.transact((state) => {
            const lastReconciliationAt = state.engine.lastReconciliationAt;
            const result = callback(state);

            reconciled = lastReconciliationAt === null && state.engine.lastReconciliationAt !== null;
            return result;
          }, callOptions);

          if (lane === "outbox" && reconciled && !stopScheduled) scheduleStop();

          return result;
        },
      };

      function scheduleStop() {
        stopScheduled = true;
        // This turn runs after admission is requested but before its adapter callback.
        setImmediate(() => {
          stopRequested = true;
          handle.stop();
        });
      }

      handle = await startEngine(store, inspection, { deliver: async () => { invocations += 1; return { outcome: "submitted" }; } });
      caseContext.after(() => handle.stop());
      const completion = await handle.completion;

      assert.equal(stopRequested, true);
      assert.equal(completion.reason, "requested");
      assert.equal(completion.engineObservation.status, "stopped");
      assert.ok(transactionsAfterStop >= 2, "The pending admission and ownership release both reached the adapter after stop");
      assert.equal(invocations, 0);
      assert.deepEqual(fixture.store.read((state) => ({ sends: state.sends, attempts: state.attempts, routes: state.routes })), pendingWork);
    });
  }
});


test.test("A stop during awaited idle evaluation skips the reconciliation wait", { timeout: 3000 }, async (testContext) => {
  const fixture = await createWorkerFixture(testContext);

  requireSuccess(await fixture.call("setInstanceSettings", { requestId: "long-reconciliation", settings: { schedule: { reconcileIntervalMs: 300000 } } }));

  let handle;
  let stoppedDuringEvaluation = false;
  const store = {
    ...fixture.store,
    changeSignalFilePath: null,
    read(callback, callOptions) {
      const result = fixture.store.read(callback, callOptions);

      if (!stoppedDuringEvaluation && result && Object.hasOwn(result, "notificationEvaluationAt")) {
        queueMicrotask(() => {
          stoppedDuringEvaluation = true;
          handle.stop();
        });
      }

      return result;
    },
  };

  handle = await startEngine(store, inspection);
  testContext.after(() => handle.stop());
  let deadlineTimer;
  const missedStop = new Promise((resolve) => {
    deadlineTimer = setTimeout(() => {
      handle.stop();
      resolve(null);
    }, 1000);
  });

  try {
    const completion = await Promise.race([handle.completion, missedStop]);

    assert.equal(stoppedDuringEvaluation, true);
    assert.notEqual(completion, null, "Stop must complete without a later wake or the five-minute reconciliation timer");
    assert.equal(completion.reason, "requested");
    assert.equal(completion.engineObservation.status, "stopped");
  } finally {
    clearTimeout(deadlineTimer);
    await handle.stop();
  }
});

test.test("An outbox timeout prevents delayed local acceptance before settlement", { timeout: 3000 }, async (testContext) => {
  const fixture = await createWorkerFixture(testContext);

  requireSuccess(await fixture.call("createMailbox", { mailboxId: "participant" }));
  requireSuccess(await fixture.call("setInstanceSettings", { requestId: "short-attempt", settings: { delivery: { attemptDeadlineMs: 100 } } }));
  const sendResult = requireSuccess(await fixture.call("sendMessage", {
    messageId: "timed-out", recipientAddresses: [{ instanceId: "test-instance", mailboxId: "participant" }], body: "must not arrive after abort",
  }, { recipientAvailability: () => ({ code: "STORAGE_UNAVAILABLE", evidence: "notAccepted" }) }));

  assert.equal(sendResult.overall, "unresolved");
  const scheduleTimeout = globalThis.setTimeout;
  let deadlineFired = false;
  let nextTimeoutIsInvocationDeadline = false;
  let invocationDeadlineMs;

  testContext.mock.method(globalThis, "setTimeout", (callback, delay, ...arguments_) => {
    const isInvocationDeadline = nextTimeoutIsInvocationDeadline;
    nextTimeoutIsInvocationDeadline = false;
    if (isInvocationDeadline) invocationDeadlineMs = delay;

    return scheduleTimeout(() => {
      if (isInvocationDeadline) deadlineFired = true;
      callback(...arguments_);
    }, delay);
  });

  let invocationStarted = false;
  let localAcceptanceCallback;
  let localAcceptanceResumed = false;
  let blockedLocalCalls = 0;
  const store = {
    ...fixture.store,
    transact(callback, callOptions) {
      if (invocationStarted && !localAcceptanceCallback) localAcceptanceCallback = callback;

      if (callback === localAcceptanceCallback) {
        if (!deadlineFired) {
          blockedLocalCalls += 1;
          throw new AgentMailError("STORAGE_UNAVAILABLE", "Local acceptance is waiting for storage", { sqliteCode: 5 }, true, "noEffect");
        }

        localAcceptanceResumed = true;
      } else if (deadlineFired && !localAcceptanceResumed) {
        // Let the expired invocation resume before settlement clears its live claim.
        throw new AgentMailError("STORAGE_UNAVAILABLE", "Settlement is waiting for storage", { sqliteCode: 5 }, true, "noEffect");
      }

      return fixture.store.transact(callback, callOptions);
    },
  };
  const observation = await stepEngine(store, inspection, {
    deadlineMs: 2000,
    fault(phase) {
      if (phase === "afterOutboxAdmissionCommit") nextTimeoutIsInvocationDeadline = true;
      if (phase === "beforeOutboxInvocation") invocationStarted = true;
    },
  });

  assert.ok(invocationDeadlineMs > 0 && invocationDeadlineMs <= 100);
  assert.equal(deadlineFired, true);
  assert.ok(blockedLocalCalls > 0);
  assert.equal(localAcceptanceResumed, true);
  assert.equal(observation.outboxAttemptsStarted, 1);
  assert.equal(observation.outboxAttemptsSettled, 1);
  const state = fixture.store.read((state) => state);

  assert.equal(Object.keys(state.messages.participant).length, 0, "A timed-out invocation must not create a recipient copy when its storage callback resumes");
  assert.equal(Object.keys(state.acceptances).length, 0);
  const recipient = state.sends["timed-out"].recipients[0];

  assert.equal(recipient.status, "unresolved");
  assert.equal(recipient.evidence, "unknown");
  assert.equal(recipient.code, "TRANSPORT_TIMEOUT");
});

async function createWorkerFixture(testContext, context = {}) {
  const fixture = await createFixture(testContext);
  const store = openStore({ ...fixture.context, ...context });
  testContext.after(() => store.close());

  return { ...fixture, store };
}

function readRetainedRows(database) {
  return {
    records: database.prepare("SELECT collection, record_key, content FROM records ORDER BY collection, record_key").all(),
    bodies: database.prepare("SELECT body_ref, content, byte_count FROM bodies ORDER BY body_ref").all(),
  };
}

function requireSuccess(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.data;
}
