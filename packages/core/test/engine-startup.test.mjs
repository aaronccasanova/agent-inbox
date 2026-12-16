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

for (const failureKind of ["deadline", "unexpected"]) {
  test.test(`Startup ${failureKind} after acquisition reports committed ownership and ordinary lease recovery`, async (testContext) => {
    const fixture = await createEngineFixture(testContext);
    let now = Date.now();
    let committed = false;
    const store = {
      ...fixture.store,
      transact(callback, options) {
        const result = fixture.store.transact(callback, options);

        committed = true;
        return result;
      },
      read(callback, options) {
        if (!committed) return fixture.store.read(callback, options);
        if (failureKind === "unexpected") throw new Error("Private injected read diagnostic");

        return fixture.store.read(callback, { ...options, deadlineAtMonotonic: 0 });
      },
    };
    let startupError;

    await assert.rejects(startEngine(store, inspection, { clock: () => now }), (error) => {
      startupError = error;
      assert.equal(error.code, failureKind === "deadline" ? "DEADLINE_EXCEEDED" : "INTERNAL_ERROR");
      assert.equal(error.retryable, failureKind === "deadline");
      assert.equal(error.outcome, "unknown");
      assert.equal(error.details.startupPhase, "initialization");
      assert.equal(error.details.acquisitionOutcome, "committed");
      assert.equal(error.details.expectedOwnerEpoch, "1");
      assert.equal(error.details.statusOperation, "getEngineStatus");
      assert.equal(error.message.includes("Private injected"), false);
      return true;
    });

    const status = await fixture.call("getEngineStatus");

    assert.equal(status.data.status, "running");
    assert.equal(status.data.ownerEpoch, "1");
    assert.equal(status.data.ownerId, startupError.details.expectedOwnerId);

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

    const handle = await startEngine(fixture.store, inspection, { clock: () => now });

    assert.equal(handle.started.ownerEpoch, "2");
    await handle.stop();
    assert.equal((await handle.completion).ok, true);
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

test.test("A failure on the first loop read remains unknown before any attempt is admitted", async (testContext) => {
  const fixture = await createEngineFixture(testContext);
  let reads = 0;
  const store = {
    ...fixture.store,
    read(callback, options) {
      reads += 1;
      return fixture.store.read(callback, reads > 1 ? { ...options, deadlineAtMonotonic: 0 } : options);
    },
  };
  const handle = await startEngine(store, inspection);
  const completion = await handle.completion;

  assert.equal(completion.ok, false);
  assert.equal(completion.error.code, "DEADLINE_EXCEEDED");
  assert.equal(completion.error.outcome, "unknown");
  assert.equal(completion.error.details.acquisitionOutcome, "committed");
  assert.equal(completion.error.details.expectedOwnerEpoch, "1");
  assert.equal(completion.error.details.startupPhase, undefined);
  assert.deepEqual(completion.error.details.attemptIds, []);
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

test.test("Owned-store cleanup preserves startup ownership evidence", async (testContext) => {
  const fixture = await createFixture(testContext);
  let closeCalls = 0;
  let committed = false;

  await assert.rejects(startEngine(fixture.context, inspection, {
    openStore(context) {
      const store = openStore(context);

      return {
        ...store,
        transact(callback, options) {
          const result = store.transact(callback, options);

          committed = true;
          return result;
        },
        read(callback, options) {
          return store.read(callback, committed ? { ...options, deadlineAtMonotonic: 0 } : options);
        },
        close() {
          closeCalls += 1;
          store.close();
          throw new Error("Private cleanup diagnostic");
        },
      };
    },
  }), (error) => {
    assert.equal(error.code, "DEADLINE_EXCEEDED");
    assert.equal(error.outcome, "unknown");
    assert.equal(error.details.acquisitionOutcome, "committed");
    assert.equal(error.details.expectedOwnerEpoch, "1");
    assert.equal(error.details.startupPhase, "initialization");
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
