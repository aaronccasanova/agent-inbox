import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import * as test from "node:test";

import { createFixture } from "../../../tests/helpers.mjs";

import { stepEngine } from "../src/engine.mjs";
import { execute } from "../src/index.mjs";
import { openStore } from "../src/storage.mjs";

const inspection = { inspectionExecutableFilePath: process.execPath };

async function createOutgoingFixture(testContext, { remote = false, evidence = "notAccepted" } = {}) {
  const fixture = await createFixture(testContext, {
    delivery: { attemptDeadlineMs: 1000, retryBaseMs: 100, retryMaximumMs: 400 },
  });
  const store = openStore(fixture.context);
  testContext.after(() => store.close());
  let now = Date.parse("2030-01-01T00:00:00.000Z");
  let monotonic = 0;
  let remoteRequests = 0;
  const clock = { now: () => now, monotonic: () => monotonic };

  async function call(operation, input, options = {}) {
    const result = await execute(operation, input, store, { clock: clock.now, ...options });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.data;
  }

  await call("createInbox", { inboxId: "sender" });
  await call("createInbox", { inboxId: "receiver" });

  if (remote) {
    const recoveryGeneration = "39d543de-e02b-4dc5-9ba1-564d5febee59";
    const server = http.createServer((request, response) => {
      remoteRequests += 1;
      request.resume();
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ protocolVersion: 1, ok: true, instanceId: "remote-instance", recoveryGeneration, receipt: null }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    testContext.after(() => new Promise((resolve) => server.close(resolve)));
    const credentialFilePath = path.join(fixture.directoryPath, "credential");
    fs.writeFileSync(credentialFilePath, "deadline-test-credential".repeat(3), { mode: 0o600 });
    await call("configurePeer", {
      requestId: "configure-peer", instanceId: "remote-instance", recoveryGeneration,
      endpointUrl: `http://127.0.0.1:${server.address().port}`, credentialFilePath,
    });
  }

  const sendResult = await call("sendMessage", {
    messageId: "pending", senderInboxId: "sender", body: "retained until acceptance",
    recipientAddresses: [{ instanceId: remote ? "remote-instance" : "test-instance", inboxId: "receiver" }],
  }, { recipientAvailability: () => ({ code: "STORAGE_UNAVAILABLE", evidence }) });
  assert.equal(sendResult.overall, "unresolved");

  return {
    store, clock,
    advance(milliseconds) { now += milliseconds; monotonic += milliseconds; },
    getRemoteRequestCount: () => remoteRequests,
    async step(selectedStore = store, options = {}) {
      return stepEngine(selectedStore, inspection, { clock, random: () => 1, deadlineMs: 3000, ...options });
    },
  };
}

test.test("Outgoing local acceptance checks elapsed time after synchronous state loading", async (testContext) => {
  for (const evidence of ["notAccepted", "unknown"]) {
    await testContext.test(evidence, async (subtestContext) => {
      const fixture = await createOutgoingFixture(subtestContext, { evidence });
      let delayLocalAcceptance = false;
      const delayedStore = {
        ...fixture.store,
        transact(callback, options) {
          return fixture.store.transact((state) => {
            if (delayLocalAcceptance) {
              delayLocalAcceptance = false;
              fixture.advance(1500);
            }
            return callback(state);
          }, options);
        },
      };
      const result = await fixture.step(delayedStore, {
        fault(phase) { if (phase === "beforeOutgoingInvocation") delayLocalAcceptance = true; },
      });

      assert.equal(result.outgoingAttemptsSettled, 1);
      const state = fixture.store.read((current) => current);
      assert.equal(Object.keys(state.messages.receiver).length, 0);
      assert.equal(Object.keys(state.acceptances).length, 0);
      const recipient = state.sends.pending.recipients[0];
      assert.equal(recipient.status, "unresolved");
      assert.equal(recipient.evidence, evidence);
      assert.equal(recipient.attemptId, null);
      assert.equal(recipient.dispatchState, "scheduled");
      assert.ok(recipient.nextAttemptAt);
    });
  }
});

test.test("Outgoing deadlines include admission commit time before local or remote invocation", async (testContext) => {
  for (const remote of [false, true]) {
    await testContext.test(remote ? "remote" : "local", async (subtestContext) => {
      const fixture = await createOutgoingFixture(subtestContext, { remote });
      let invocations = 0;
      const delayedStore = {
        ...fixture.store,
        transact(callback, options) {
          const result = fixture.store.transact(callback, options);
          if (result?.attemptId && result.destination) fixture.advance(1500);
          return result;
        },
      };
      const result = await fixture.step(delayedStore, {
        deliverOutgoing() { invocations += 1; return { kind: "unknown", code: "INJECTED_UNCERTAINTY" }; },
      });

      assert.equal(invocations, 0);
      assert.equal(fixture.getRemoteRequestCount(), 0);
      assert.equal(result.outgoingAttemptsSettled, 1);
      const state = fixture.store.read((current) => current);
      assert.equal(Object.keys(state.messages.receiver).length, 0);
      assert.equal(Object.keys(state.acceptances).length, 0);
      assert.equal(state.sends.pending.recipients[0].status, "unresolved");
      assert.equal(state.sends.pending.recipients[0].attemptId, null);
    });
  }
});

test.test("A delayed outgoing dispatch does not start remote transport after its deadline", async (testContext) => {
  const fixture = await createOutgoingFixture(testContext, { remote: true });
  let delayDispatchRead = false;
  let invocations = 0;
  const delayedStore = {
    ...fixture.store,
    read(callback, options) {
      return fixture.store.read((state) => {
        if (delayDispatchRead) {
          delayDispatchRead = false;
          fixture.advance(1500);
        }
        return callback(state);
      }, options);
    },
  };
  await fixture.step(delayedStore, {
    fault(phase) { if (phase === "beforeOutgoingInvocation") delayDispatchRead = true; },
    deliverOutgoing() { invocations += 1; return { kind: "unknown" }; },
  });

  assert.equal(invocations, 0);
  assert.equal(fixture.getRemoteRequestCount(), 0);
  const recipient = fixture.store.read((state) => state.sends.pending.recipients[0]);
  assert.equal(recipient.status, "unresolved");
  assert.equal(recipient.evidence, "notAccepted");
  assert.equal(recipient.attemptId, null);
});

test.test("An expired outgoing attempt skips receipt lookup and preserves prior uncertainty", async (testContext) => {
  const fixture = await createOutgoingFixture(testContext, { remote: true });
  await fixture.step(fixture.store, { deliverOutgoing: async () => ({ kind: "unknown", code: "RESPONSE_LOST" }) });
  fixture.advance(100);
  let invocations = 0;
  await fixture.step(fixture.store, {
    fault(phase) { if (phase === "beforeOutgoingInvocation") fixture.advance(1500); },
    deliverOutgoing() { invocations += 1; return { kind: "unknown" }; },
  });

  assert.equal(fixture.getRemoteRequestCount(), 0);
  assert.equal(invocations, 0);
  const recipient = fixture.store.read((state) => state.sends.pending.recipients[0]);
  assert.equal(recipient.status, "unresolved");
  assert.equal(recipient.evidence, "unknown");
  assert.equal(recipient.attemptCount, 2);
  assert.equal(recipient.attemptId, null);
});

test.test("A delayed outgoing invocation uses the remaining admission timeout without changing its public deadline", async (testContext) => {
  const fixture = await createOutgoingFixture(testContext, { remote: true });
  let receivedDeadlineMs;
  let receivedSignal;
  let publicDeadlineMs;
  let invokedAt;
  let abortedAt;
  const delayedStore = {
    ...fixture.store,
    transact(callback, options) {
      const result = fixture.store.transact(callback, options);
      if (result?.attemptId && result.destination) fixture.advance(925);
      return result;
    },
  };
  const result = await fixture.step(delayedStore, {
    fault(phase) {
      if (phase !== "afterOutgoingAdmissionCommit") return;
      publicDeadlineMs = fixture.store.read((state) => {
        const recipient = state.sends.pending.recipients[0];
        return Date.parse(recipient.deadlineAt) - Date.parse(recipient.lastAttemptAt);
      });
    },
    deliverOutgoing(_peer, _envelope, options) {
      receivedDeadlineMs = options.deadlineMs;
      receivedSignal = options.signal;
      invokedAt = performance.now();
      receivedSignal.addEventListener("abort", () => { abortedAt = performance.now(); }, { once: true });
      return new Promise(() => {});
    },
  });

  assert.equal(receivedDeadlineMs, 75);
  assert.equal(publicDeadlineMs, 1000);
  assert.equal(receivedSignal.aborted, true);
  assert.ok(abortedAt - invokedAt < 750);
  assert.equal(result.outgoingAttemptsSettled, 1);
  const state = fixture.store.read((current) => current);
  assert.equal(state.instance.settings.delivery.attemptDeadlineMs, 1000);
  assert.equal(state.sends.pending.recipients[0].status, "unresolved");
  assert.equal(state.sends.pending.recipients[0].evidence, "unknown");
  assert.equal(state.sends.pending.recipients[0].code, "TRANSPORT_TIMEOUT");
});

test.test("Expired outgoing ownership still fences local acceptance before deadline settlement", async (testContext) => {
  const fixture = await createOutgoingFixture(testContext);
  let expireLocalOwnership = false;
  const delayedStore = {
    ...fixture.store,
    transact(callback, options) {
      return fixture.store.transact((state) => {
        if (expireLocalOwnership) {
          expireLocalOwnership = false;
          fixture.advance(11000);
        }
        return callback(state);
      }, options);
    },
  };

  await assert.rejects(fixture.step(delayedStore, {
    fault(phase) { if (phase === "beforeOutgoingInvocation") expireLocalOwnership = true; },
  }), (error) => {
    assert.equal(error.code, "ENGINE_BUSY");
    assert.equal(error.outcome, "unknown");
    assert.equal(error.details.reason, "ownLeaseExpired");
    assert.equal(error.details.phase, "outgoingLocalAcceptance");
    return true;
  });

  const state = fixture.store.read((current) => current);
  assert.equal(Object.keys(state.messages.receiver).length, 0);
  assert.equal(Object.keys(state.acceptances).length, 0);
  assert.equal(state.sends.pending.recipients[0].status, "unresolved");
  assert.equal(state.sends.pending.recipients[0].evidence, "unknown");
  assert.ok(state.sends.pending.recipients[0].attemptId);
});
