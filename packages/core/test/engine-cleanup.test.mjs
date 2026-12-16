import * as assert from "node:assert/strict";
import * as test from "node:test";

import { createFixture } from "../../../tests/helpers.mjs";

import { execute, InboxError, openStore, startEngine } from "../src/index.mjs";

const inspection = { inspectionExecutableFilePath: process.execPath };

for (const operation of ["stepEngine", "runEngine"]) {
  test.test(`${operation} preserves committed ownership when its read and owned close both fail`, async (testContext) => {
    const fixture = await createFixture(testContext);
    const faultingStore = createFaultingStore(fixture.context, operation === "runEngine" ? 2 : 1);
    const options = { openStore: () => faultingStore.store };
    const result = operation === "stepEngine"
      ? await execute(operation, inspection, fixture.context, options)
      : await (await startEngine(fixture.context, inspection, options)).completion;

    assert.equal(result.ok, false);
    assert.equal(result.error.code, "DEADLINE_EXCEEDED");
    assert.equal(result.error.outcome, "unknown");
    assert.equal(result.error.details.acquisitionOutcome, "committed");
    assert.equal(result.error.details.expectedOwnerEpoch, "1");
    assert.equal(result.error.details.statusOperation, "getEngineStatus");
    assert.deepEqual(result.error.details.attemptIds, []);
    assert.equal(faultingStore.closeCalls, 1);

    const status = await fixture.call("getEngineStatus");

    assert.equal(status.data.status, "running");
    assert.equal(status.data.ownerId, result.error.details.expectedOwnerId);
  });

  test.test(`${operation} reports cleanup-only failure after a successful release`, async (testContext) => {
    const fixture = await createFixture(testContext);
    const faultingStore = createFaultingStore(fixture.context);
    const options = { openStore: () => faultingStore.store };
    let result;

    if (operation === "stepEngine") {
      result = await execute(operation, inspection, fixture.context, options);
    } else {
      const handle = await startEngine(fixture.context, inspection, options);
      const stopped = handle.stop();

      handle.completion.catch(() => {});
      assert.equal(stopped, handle.completion);
      result = await stopped;
    }

    assert.equal(result.ok, false);
    assert.equal(result.error.code, "INTERNAL_ERROR");
    assert.equal(result.error.outcome, "unknown");
    assert.equal(result.error.details.phase, "cleanup");
    assert.equal(result.error.details.cleanupOperation, "closeStore");
    assert.equal(result.error.details.acquisitionOutcome, "committed");
    assert.equal(result.error.details.statusOperation, "getEngineStatus");
    assert.equal(result.error.details.engineObservation.status, "stopped");
    assert.equal(result.error.details.engineObservation.ownerEpoch, "1");
    assert.deepEqual(result.error.details.uncertainAttemptIds, []);
    assert.equal(JSON.stringify(result).includes("Private cleanup diagnostic"), false);
    assert.equal(faultingStore.closeCalls, 1);
  });

  test.test(`${operation} leaves supplied stores caller-owned on success and failure`, async (testContext) => {
    for (const failReadAt of [Infinity, operation === "runEngine" ? 2 : 1]) {
      const fixture = await createFixture(testContext);
      const faultingStore = createFaultingStore(fixture.context, failReadAt);

      testContext.after(() => faultingStore.closeUnderlyingStore());

      let result;

      if (operation === "stepEngine") {
        result = await execute(operation, inspection, faultingStore.store);
      } else {
        const handle = await startEngine(faultingStore.store, inspection);

        if (failReadAt === Infinity) handle.stop();
        result = await handle.completion;
      }

      assert.equal(result.ok, failReadAt === Infinity);
      assert.equal(faultingStore.closeCalls, 0);
    }
  });
}

test.test("Bounded cleanup preserves proven refusals and gives successful mutations an inspection cue", async (testContext) => {
  const fixture = await createFixture(testContext);
  const refusalStore = createFaultingStore(fixture.context);
  const refusal = await execute("getInbox", { inboxId: "missing" }, fixture.context, { openStore: () => refusalStore.store });

  assert.equal(refusal.error.code, "INBOX_NOT_FOUND");
  assert.equal(refusal.error.outcome, "noEffect");
  assert.equal(refusal.error.details.phase, undefined);
  assert.equal(refusalStore.closeCalls, 1);

  await fixture.call("createInbox", { inboxId: "recipient" });

  const mutationStore = createFaultingStore(fixture.context);
  const mutation = await execute("setFocus", { requestId: "focus", inboxId: "recipient", enabled: true }, fixture.context, { openStore: () => mutationStore.store });

  assert.equal(mutation.error.outcome, "unknown");
  assert.deepEqual(mutation.error.details.statusQuery, { operation: "getMutationStatus", input: { requestId: "focus" } });
  assert.equal(mutationStore.closeCalls, 1);

  const status = await fixture.call("getMutationStatus", { requestId: "focus" });

  assert.equal(status.data.found, true);
  assert.equal(status.data.error, null);
  assert.notEqual(status.data.receipt, null);
});

test.test("Cleanup-only read failure remains noEffect and does not expose successful message data", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.call("createInbox", { inboxId: "recipient" });
  await fixture.call("sendMessage", { messageId: "message", recipientInboxIds: ["recipient"], body: "Private message body" });

  const faultingStore = createFaultingStore(fixture.context);
  const result = await execute("getMessage", { inboxId: "recipient", messageId: "message" }, fixture.context, { openStore: () => faultingStore.store });

  assert.equal(result.ok, false);
  assert.equal(result.error.outcome, "noEffect");
  assert.equal(result.error.details.phase, "cleanup");
  assert.equal(JSON.stringify(result).includes("Private message body"), false);
  assert.equal(faultingStore.closeCalls, 1);
});

test.test("Owned stores close even when constructing the failure envelope throws", async (testContext) => {
  for (const operation of ["getInstance", "runEngine"]) {
    const fixture = await createFixture(testContext);
    let closeCalls = 0;
    let reads = 0;
    const options = {
      openStore(context) {
        const store = openStore(context);

        return {
          ...store,
          read(callback, budget) {
            reads += 1;
            if (operation === "runEngine" && reads === 1) return store.read(callback, budget);

            throw new InboxError("STORAGE_UNAVAILABLE", "Unserializable diagnostic", { invalidDetail: () => {} }, false, "unknown");
          },
          close() {
            closeCalls += 1;
            store.close();
            throw new Error("Secondary close failure");
          },
        };
      },
    };

    if (operation === "getInstance") {
      await assert.rejects(execute(operation, {}, fixture.context, options), { name: "DataCloneError" });
    } else {
      const handle = await startEngine(fixture.context, inspection, options);

      await assert.rejects(handle.completion, { name: "DataCloneError" });
    }

    assert.equal(closeCalls, 1);
  }
});


function createFaultingStore(context, failReadAt = Infinity) {
  const store = openStore(context);
  let committed = false;
  let readsAfterCommit = 0;
  let closeCalls = 0;

  return {
    get closeCalls() { return closeCalls; },
    closeUnderlyingStore() { store.close(); },
    store: {
      ...store,
      transact(callback, options) {
        const result = store.transact(callback, options);

        committed = true;
        return result;
      },
      read(callback, options) {
        if (committed) readsAfterCommit += 1;

        return store.read(callback, readsAfterCommit >= failReadAt ? { ...options, deadlineAtMonotonic: 0 } : options);
      },
      close() {
        closeCalls += 1;
        store.close();
        throw new Error("Private cleanup diagnostic");
      },
    },
  };
}
