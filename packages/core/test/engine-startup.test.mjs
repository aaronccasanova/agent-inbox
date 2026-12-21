import * as assert from "node:assert/strict";
import * as test from "node:test";

import { createFixture } from "../../../tests/helpers.mjs";

import { InboxError } from "../src/errors.mjs";
import { openStore, startEngine, stepEngine } from "../src/index.mjs";

const inspection = { inspectionExecutableFilePath: process.execPath };

test.test("Startup acquisition deadline preserves noEffect and allows an immediate retry", async (testContext) => {
  const fixture = await createEngineFixture(testContext);
  const store = {
    ...fixture.store,
    transact(callback, options) {
      return fixture.store.transact(callback, { ...options, deadlineAtMonotonic: 0 });
    },
  };

  await assert.rejects(startEngine(store, inspection), (error) => {
    assert.equal(error.code, "DEADLINE_EXCEEDED");
    assert.equal(error.retryable, true);
    assert.equal(error.outcome, "noEffect");
    assert.equal(error.details.startupPhase, "acquisition");
    assert.equal(error.details.acquisitionOutcome, "notCommitted");
    assert.equal(error.details.expectedOwnerEpoch, null);
    assert.equal(error.details.statusOperation, "getEngineStatus");
    return true;
  });

  const status = await fixture.call("getEngineStatus");

  assert.equal(status.data.status, "stopped");
  assert.equal(status.data.ownerEpoch, "0");
  assert.equal(status.data.ownerId, null);

  const handle = await startEngine(fixture.store, inspection);

  assert.equal(handle.started.ownerEpoch, "1");
  await handle.stop();
  assert.equal((await handle.completion).ok, true);
});

test.test("A failed startup observation rolls back ownership and allows immediate acquisition", async (testContext) => {
  const fixture = await createEngineFixture(testContext);
  const store = {
    ...fixture.store,
    transact(callback, options) {
      return fixture.store.transact((state) => {
        // Only the observation reads this non-enumerable field.
        Object.defineProperty(state.engine, "clockAnomalyCount", {
          get() {
            throw new Error("Private observation failure");
          },
        });

        return callback(state);
      }, options);
    },
  };

  await assert.rejects(startEngine(store, inspection), (error) => {
    assert.equal(error.code, "STORAGE_UNAVAILABLE");
    assert.equal(error.outcome, "noEffect");
    assert.equal(error.details.startupPhase, "acquisition");
    assert.equal(error.details.acquisitionOutcome, "notCommitted");
    assert.equal(error.details.expectedOwnerEpoch, null);
    assert.equal(error.message.includes("Private"), false);
    return true;
  });

  const status = await fixture.call("getEngineStatus");

  assert.equal(status.data.ownerId, null);
  assert.equal(status.data.ownerEpoch, "0");
  assert.equal(status.data.lastHeartbeatAt, null);

  const retry = await startEngine(fixture.store, inspection);

  assert.equal((await retry.stop()).ok, true);
  assert.equal(retry.started.ownerEpoch, "1");
});

test.test("A delayed start reports its own acquisition even after a successor takes over", { timeout: 5000 }, async (testContext) => {
  const fixture = await createEngineFixture(testContext);
  const acquiredAt = Date.now();
  let now = acquiredAt;
  let originalOwnerId;
  const store = {
    ...fixture.store,
    transact(callback, options) {
      const result = fixture.store.transact(callback, options);

      // Simulate a pause after commit and a replacement before the response arrives.
      now += 11000;
      fixture.store.transact((state) => {
        originalOwnerId = state.engine.ownerId;
        state.engine.ownerId = "successor";
        state.engine.ownerEpoch = "2";
        state.engine.lastHeartbeatAt = new Date(now).toISOString();
        state.engine.leaseUntil = new Date(now + 10000).toISOString();
      });

      return result;
    },
  };
  const handle = await startEngine(store, inspection, { clock: () => now });
  const completion = await handle.completion;

  assert.equal(handle.started.ownerId, originalOwnerId);
  assert.equal(handle.started.ownerEpoch, "1");
  assert.equal(handle.started.observedAt, new Date(acquiredAt).toISOString());
  assert.equal(handle.started.lastHeartbeatAt, handle.started.observedAt);
  assert.equal(completion.error.code, "ENGINE_BUSY");
  assert.equal(completion.error.details.reason, "ownershipChanged");
  assert.equal(completion.error.details.expectedOwnerId, originalOwnerId);
  assert.equal(completion.error.details.observedOwnerId, "successor");
  assert.equal((await fixture.call("getEngineStatus")).data.ownerId, "successor");
});

for (const failureKind of ["deadline", "unexpected"]) {
  test.test(`The first read is for loop settings and its ${failureKind} failure preserves lease evidence`, async (testContext) => {
    const fixture = await createEngineFixture(testContext);
    let now = Date.now();
    const reads = [];
    const store = {
      ...fixture.store,
      read(callback, options) {
        reads.push(options.metadataOnly ? "metadata" : "full");
        if (failureKind === "unexpected") throw new Error("Private injected read diagnostic");

        return fixture.store.read(callback, { ...options, deadlineAtMonotonic: 0 });
      },
    };
    const handle = await startEngine(store, inspection, { clock: () => now });
    const completion = await handle.completion;

    assert.deepEqual(reads, ["metadata"]);
    assert.equal(handle.started.status, "running");
    assert.equal(handle.started.lastReconciliationOwnerEpoch, null);
    assert.equal(completion.ok, false);
    assert.equal(completion.error.code, failureKind === "deadline" ? "DEADLINE_EXCEEDED" : "INTERNAL_ERROR");
    assert.equal(completion.error.retryable, failureKind === "deadline");
    assert.equal(completion.error.outcome, "unknown");
    assert.equal(completion.error.details.startupPhase, undefined);
    assert.equal(completion.error.details.acquisitionOutcome, "committed");
    assert.equal(completion.error.details.expectedOwnerEpoch, "1");
    assert.equal(completion.error.details.expectedOwnerId, handle.started.ownerId);
    assert.equal(completion.error.details.statusOperation, "getEngineStatus");
    assert.deepEqual(completion.error.details.attemptIds, []);
    assert.equal(completion.error.message.includes("Private injected"), false);

    const status = await fixture.call("getEngineStatus");

    assert.equal(status.data.status, "running");
    assert.equal(status.data.ownerEpoch, "1");
    assert.equal(status.data.ownerId, handle.started.ownerId);

    await assert.rejects(startEngine(fixture.store, inspection, { clock: () => now }), (error) => {
      assert.equal(error.code, "ENGINE_BUSY");
      assert.equal(error.outcome, "noEffect");
      assert.equal(error.details.reason, "activeCompetingOwner");
      assert.equal(error.details.startupPhase, "acquisition");
      assert.equal(error.details.acquisitionOutcome, "notCommitted");
      assert.equal(error.details.observedOwnerId, status.data.ownerId);
      return true;
    });

    now += 11000;

    const successor = await startEngine(fixture.store, inspection, { clock: () => now });

    assert.equal((await successor.stop()).ok, true);
    assert.equal(successor.started.ownerEpoch, "2");
  });
}

test.test("An unconfirmed acquisition commit remains unknown with no invented epoch", async (testContext) => {
  const fixture = await createEngineFixture(testContext);
  const store = {
    ...fixture.store,
    transact(callback, options) {
      fixture.store.transact(callback, options);
      throw new InboxError("STORAGE_UNAVAILABLE", "Acquisition response lost", { sqliteCode: 10 }, true, "unknown");
    },
  };
  let startupError;

  await assert.rejects(startEngine(store, inspection), (error) => {
    startupError = error;
    assert.equal(error.code, "STORAGE_UNAVAILABLE");
    assert.equal(error.retryable, true);
    assert.equal(error.outcome, "unknown");
    assert.equal(error.details.sqliteCode, 10);
    assert.equal(error.details.startupPhase, "acquisition");
    assert.equal(error.details.acquisitionOutcome, "unknown");
    assert.equal(error.details.expectedOwnerEpoch, null);
    return true;
  });

  const status = await fixture.call("getEngineStatus");

  assert.equal(status.data.ownerEpoch, "1");
  assert.equal(status.data.ownerId, startupError.details.expectedOwnerId);
});

test.test("Only a committed reconciliation attributes progress to a new owner, even at the same timestamp", async (testContext) => {
  const fixture = await createEngineFixture(testContext);
  const now = Date.now();
  const clock = () => now;
  const first = await fixture.call("stepEngine", inspection, { clock });

  assert.equal(first.data.engineObservation.lastReconciliationOwnerEpoch, "1");

  const handle = await startEngine(fixture.store, inspection, { clock });

  try {
    await testContext.waitFor(async () => {
      const status = await fixture.call("getEngineStatus", {}, { clock });

      assert.equal(status.data.ownerEpoch, "2");
      assert.equal(status.data.lastReconciliationOwnerEpoch, "2");
      assert.equal(status.data.lastReconciliationAt, handle.started.lastReconciliationAt);
    }, { interval: 10, timeout: 3000 });

    assert.equal(handle.started.ownerEpoch, "2");
    assert.equal(handle.started.lastReconciliationOwnerEpoch, "1");
  } finally {
    await handle.stop();
  }
});

test.test("An untracked owner invalidates inherited reconciliation evidence even when timestamps coincide", async (testContext) => {
  const fixture = await createEngineFixture(testContext);
  const now = Date.now();
  const clock = () => now;

  const first = await fixture.call("stepEngine", inspection, { clock });

  assert.equal(first.data.engineObservation.lastReconciliationOwnerEpoch, "1");

  // Older writers advance ownership and update only the timestamp.
  fixture.store.transact((state) => {
    state.engine.ownerEpoch = "2";
    state.engine.lastReconciliationAt = new Date(now).toISOString();
  });

  const status = await fixture.call("getEngineStatus");

  assert.equal(status.data.lastReconciliationAt, new Date(now).toISOString());
  assert.equal(status.data.lastReconciliationOwnerEpoch, null);

  const handle = await startEngine(fixture.store, inspection, { clock });

  await handle.stop();
  assert.equal(handle.started.ownerEpoch, "3");
  assert.equal(handle.started.lastReconciliationOwnerEpoch, null);
});

test.test("A bounded engine failure after acquisition cannot report noEffect with zero attempts", async (testContext) => {
  const fixture = await createEngineFixture(testContext);
  let transactions = 0;
  const store = {
    ...fixture.store,
    transact(callback, options) {
      transactions += 1;
      return fixture.store.transact(callback, transactions > 1 ? { ...options, deadlineAtMonotonic: 0 } : options);
    },
  };
  const result = await stepEngine(store, inspection);

  assert.equal(result.ok, false);
  assert.equal(result.error.code, "DEADLINE_EXCEEDED");
  assert.equal(result.error.outcome, "unknown");
  assert.equal(result.error.details.acquisitionOutcome, "committed");
  assert.equal(result.error.details.expectedOwnerEpoch, "1");
  assert.deepEqual(result.error.details.attemptIds, []);
});

test.test("Owned-store cleanup preserves an ambiguous acquisition failure", async (testContext) => {
  const fixture = await createFixture(testContext);
  let closeCalls = 0;

  await assert.rejects(startEngine(fixture.context, inspection, {
    openStore(context) {
      const store = openStore(context);

      return {
        ...store,
        transact(callback, options) {
          store.transact(callback, options);
          throw new InboxError("STORAGE_UNAVAILABLE", "Acquisition response lost", {}, true, "unknown");
        },
        close() {
          closeCalls += 1;
          store.close();
          throw new Error("Private cleanup diagnostic");
        },
      };
    },
  }), (error) => {
    assert.equal(error.code, "STORAGE_UNAVAILABLE");
    assert.equal(error.outcome, "unknown");
    assert.equal(error.details.acquisitionOutcome, "unknown");
    assert.equal(error.details.expectedOwnerEpoch, null);
    assert.equal(error.details.startupPhase, "acquisition");
    return true;
  });

  assert.equal(closeCalls, 1);
});


async function createEngineFixture(testContext) {
  const fixture = await createFixture(testContext);
  const store = openStore(fixture.context);

  testContext.after(() => store.close());
  return { ...fixture, store };
}
