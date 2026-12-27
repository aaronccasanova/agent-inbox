import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as test from "node:test";

import { cliFilePath, createFixture } from "../../../tests/helpers.mjs";

import { execute, signalNotificationReady, startEngine } from "../src/index.mjs";
import { getSchema, validateSchema } from "../src/schema.mjs";

const mailboxId = "receiver";

for (const outcome of ["temporaryFailure", "busy"]) {
  test.test(`Unsignaled ${outcome} keeps the full retry deadline across arrivals and reopen`, async (testContext) => {
    const fixture = await createReceiver(testContext);

    for (const delayMs of [5000, 15000, 30000, 60000, 120000, 300000]) {
      assert.equal((await fixture.step(outcome)).attemptsSettled, 1);
      const status = await fixture.status();

      assert.equal(Date.parse(status.retryNotBefore) - fixture.now(), delayMs);
      assert.equal(status.messages[0].repeatStage, 0);
      fixture.advance(delayMs - 1);

      if (delayMs === 300000) await fixture.send("B");
      assert.equal((await fixture.step()).attemptsStarted, 0);
      fixture.advance(1);
    }

    assert.equal((await fixture.step()).attemptsSettled, 1);
    assert.deepEqual(await fixture.members(), ["A", "B"]);
  });
}

test.test("A busy refusal grants one early check with current membership and durable pacing", async (testContext) => {
  const fixture = await createReceiver(testContext, { schedule: { failureDelaysMs: [300000] } });

  await fixture.step("busy");
  const refusal = await fixture.status();
  const signal = fixture.signal();

  assert.deepEqual(refusal.route.readiness, { attemptId: signal.attemptId, routeRevision: refusal.route.revision, signaledAt: null });
  assert.equal(Date.parse(refusal.retryNotBefore) - fixture.now(), 300000);
  await fixture.send("B");
  assert.equal((await fixture.step()).attemptsStarted, 0);

  const receipt = await fixture.call("signalNotificationReady", signal);
  const ready = await fixture.status();

  assert.equal(receipt.changed, true);
  assert.equal(ready.route.readiness.signaledAt, receipt.recordedAt);
  assert.equal(ready.route.revision, refusal.route.revision);
  assert.equal(ready.retryNotBefore, refusal.retryNotBefore);
  assert.equal(ready.route.progress.consecutiveFailures, 1);
  assert.equal(Date.parse(ready.nextEvaluationAt) - fixture.now(), 5000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  await fixture.expectConflict({ ...signal, requestId: "duplicate" });
  fixture.advance(5000);
  assert.equal((await fixture.step()).attemptsSettled, 1);
  assert.deepEqual(await fixture.members(), ["A", "B"]);
  assert.equal((await fixture.status()).route.readiness, null);
  assert.equal((await fixture.status()).route.progress.consecutiveFailures, 0);
  assert.equal((await fixture.status()).counts.unreadInbox, 2);
  assert.equal((await fixture.step()).attemptsStarted, 0);
});

for (const gate of ["focus", "read", "muted"]) {
  test.test(`An early check spent while ${gate} cannot be banked for later work`, async (testContext) => {
    const fixture = await createReceiver(testContext, { schedule: { failureDelaysMs: [300000] } });

    await fixture.step("busy");
    const signal = fixture.signal();
    const refusal = await fixture.status();

    await fixture.call("signalNotificationReady", signal);
    if (gate === "focus") await fixture.call("setFocus", { requestId: "focus", mailboxId, enabled: true });
    if (gate === "read") await fixture.call("setReadState", { requestId: "read", mailboxId, messageIds: ["A"], readState: "read" });
    if (gate === "muted") await fixture.call("setNotificationMode", {
      requestId: "mute", scope: { kind: "messages", mailboxId, messageIds: ["A"] }, notificationMode: { mode: "muted" },
    });

    fixture.advance(5000);
    assert.equal((await fixture.step()).attemptsStarted, 0);
    assert.equal((await fixture.status()).route.readiness, null);
    assert.equal((await fixture.status()).retryNotBefore, refusal.retryNotBefore);
    await fixture.expectConflict({ ...signal, requestId: "again" });
    if (gate === "focus") await fixture.call("setFocus", { requestId: "resume", mailboxId, enabled: false });
    await fixture.send("B");
    assert.equal((await fixture.step()).attemptsStarted, 0);
    fixture.advance(295000);
    assert.equal((await fixture.step()).attemptsSettled, 1);
    assert.deepEqual(await fixture.members(), gate === "focus" ? ["A", "B"] : ["B"]);
  });
}

test.test("Recheck membership and consume the signal even when the new attempt fails", async (testContext) => {
  const fixture = await createReceiver(testContext, { schedule: { failureDelaysMs: [60000, 120000] }, engine: { attemptHistoryCount: 1 } });

  await fixture.step("busy");
  const signal = fixture.signal();
  const lost = await execute("signalNotificationReady", signal, fixture.context, {
    clock: fixture.now,
    fault(phase) { if (phase === "afterMutationCommit") throw new Error("Lost response"); },
  });

  assert.equal(lost.error.outcome, "unknown");
  assert.equal(lost.error.details.statusQuery.operation, "getMutationStatus");
  const saved = await fixture.call("getMutationStatus", { requestId: signal.requestId });

  assert.equal(saved.receipt.changed, true);
  await fixture.call("setReadState", { requestId: "read", mailboxId, messageIds: ["A"], readState: "read" });
  await fixture.send("B");
  fixture.advance(5000);
  let activeConflict;

  await fixture.step("busy", async () => {
    activeConflict = await execute("signalNotificationReady", { ...signal, requestId: "active" }, fixture.context, { clock: fixture.now });
  });
  assert.equal(activeConflict.error.code, "NOTIFICATION_READINESS_CONFLICT");
  assert.deepEqual(await fixture.members(), ["B"]);
  const second = await fixture.status();

  assert.equal(second.route.progress.consecutiveFailures, 2);
  assert.equal(Date.parse(second.retryNotBefore) - fixture.now(), 120000);
  assert.notEqual(second.route.readiness.attemptId, signal.attemptId);
  await fixture.expectConflict({ ...signal, requestId: "stale" });
  const replay = await execute("signalNotificationReady", signal, fixture.context, { clock: fixture.now });

  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.data, saved.receipt);
  assert.equal((await fixture.status()).route.readiness.signaledAt, null);
  fixture.advance(5000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  await fixture.call("signalNotificationReady", fixture.signal("second"));
  assert.equal((await fixture.step()).attemptsSettled, 1);
});

test.test("A signal racing settlement can retry the same request only after explicit refusal", async (testContext) => {
  const fixture = await createReceiver(testContext, { schedule: { failureDelaysMs: [60000] } });
  let pending;

  await fixture.step("busy", async () => {
    pending = await execute("signalNotificationReady", fixture.signal(), fixture.context, { clock: fixture.now });
  });

  assert.equal(pending.error.code, "NOTIFICATION_ATTEMPT_PENDING");
  assert.equal(pending.error.retryable, true);
  assert.equal((await fixture.call("getMutationStatus", { requestId: "ready" })).found, false);
  await fixture.call("signalNotificationReady", fixture.signal());
  fixture.advance(5000);
  assert.equal((await fixture.step("temporaryFailure")).attemptsSettled, 1);
  await fixture.expectConflict(fixture.signal("generic"));
  fixture.advance(5000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
});

test.test("The deadline and route revision fence pending and late signals, including command replacement and restoration", async (testContext) => {
  const fixture = await createReceiver(testContext, { schedule: { failureDelaysMs: [60000] } });

  await fixture.step("busy");
  fixture.advance(60000);
  await fixture.expectConflict(fixture.signal("expired"));
  await fixture.step("busy");
  const signal = fixture.signal();

  await fixture.call("signalNotificationReady", signal);
  await fixture.call("configureRoute", { requestId: "change", mailboxId, action: { ...fixture.action, environment: { ENDPOINT: "other" } } });
  await fixture.call("configureRoute", { requestId: "restore", mailboxId, action: fixture.action });
  fixture.advance(5000);
  assert.equal((await fixture.status()).route.readiness, null);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  await fixture.expectConflict({ ...signal, requestId: "stale" });
  fixture.advance(55000);
  let staleSignal;

  await fixture.step("busy", async () => {
    await fixture.call("setRouteEnabled", { requestId: "disable", mailboxId, enabled: false });
    await fixture.call("setRouteEnabled", { requestId: "enable-again", mailboxId, enabled: true });
    staleSignal = await execute("signalNotificationReady", fixture.signal("stale-active"), fixture.context, { clock: fixture.now });
  });
  assert.equal(staleSignal.error.code, "NOTIFICATION_READINESS_CONFLICT");
  await fixture.expectConflict(fixture.signal("stale-settlement"));
  assert.equal((await fixture.status()).route.readiness, null);
});

test.test("A signal cannot release a hold or turn uncertainty into proof of refusal", async (testContext) => {
  const fixture = await createReceiver(testContext, { schedule: { failureDelaysMs: [60000] } });

  await fixture.call("configureRoute", { requestId: "hold", mailboxId, action: fixture.action, uncertainOutcomePolicy: "hold" });
  await fixture.step("busy");
  const signal = fixture.signal();

  await fixture.call("signalNotificationReady", signal);
  fixture.advance(5000);
  await fixture.step("uncertain");
  await fixture.expectConflict(fixture.signal("uncertain"));
  await fixture.expectConflict({ ...signal, requestId: "old" });
  assert.equal((await fixture.status()).route.uncertainHold.attemptId, fixture.signal().attemptId);
  fixture.advance(60000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  assert.equal((await fixture.status()).counts.unreadInbox, 1);
});

test.test("A nonzero busy command and CLI readiness flags, JSON and SDK share a receipt", async (testContext) => {
  const fixture = await createReceiver(testContext, { schedule: { failureDelaysMs: [300000] } }, Date.now());

  const step = await execute("stepEngine", { inspectionExecutableFilePath: process.execPath }, fixture.context);
  assert.equal(step.data.attemptsSettled, 1);
  const attempts = await execute("listNotificationAttempts", { mailboxId }, fixture.context);

  assert.equal(attempts.data.items[0].outcome, "busy");
  validateSchema(attempts, getSchema().operations.listNotificationAttempts.result);
  const signal = { mailboxId, requestId: "ready-cli", attemptId: attempts.data.items[0].attemptId, expectedRevision: attempts.data.items[0].routeRevision };
  const argumentsBase = [cliFilePath, "notification", "ready", "--instance", fixture.context.instanceManifestFilePath];
  const execution = childProcess.spawnSync(process.execPath, [
    ...argumentsBase, "--mailbox", mailboxId, "--request-id", signal.requestId, "--attempt-id", signal.attemptId, "--expected-revision", signal.expectedRevision,
  ], { encoding: "utf8" });

  assert.equal(execution.status, 0, execution.stdout || execution.stderr);
  const result = JSON.parse(execution.stdout);

  validateSchema(result, getSchema().operations.signalNotificationReady.result);
  const replayed = await execute("signalNotificationReady", signal, fixture.context);

  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.data, result.data);
  const jsonExecution = childProcess.spawnSync(process.execPath, [...argumentsBase, "--input", "-"], { encoding: "utf8", input: JSON.stringify(signal) });

  assert.equal(jsonExecution.status, 0, jsonExecution.stdout || jsonExecution.stderr);
  assert.deepEqual(JSON.parse(jsonExecution.stdout), replayed);
});

for (const changedBatch of [false, true]) {
  test.test(`Readiness after an uncertain effect and a busy retry with ${changedBatch ? "expanded" : "unchanged"} coverage`, async (testContext) => {
    const fixture = await createReceiver(testContext, { schedule: { failureDelaysMs: [60000] } });

    await fixture.call("configureRoute", { requestId: "effects", mailboxId, action: fixture.action, includeEffectId: true });
    await fixture.step("uncertain");
    fixture.advance(60000);
    await fixture.step("busy");
    await fixture.call("signalNotificationReady", fixture.signal());
    if (changedBatch) await fixture.send("B");
    fixture.advance(5000);
    await fixture.step();
    const history = await fixture.call("listNotificationAttempts", { mailboxId });

    assert.deepEqual(history.items.map((attempt) => attempt.outcome), ["uncertain", "busy", "submitted"]);
    assert.equal(new Set(history.items.map((attempt) => attempt.attemptId)).size, 3);
    assert.ok(history.items[0].effectId);
    assert.equal(history.items[0].effectId, history.items[1].effectId);
    assert.equal(history.items[1].effectId === history.items[2].effectId, !changedBatch);
    assert.deepEqual(await fixture.members(), changedBatch ? ["A", "B"] : ["A"]);
  });
}

test.test("The foreground engine picks up a separately committed readiness signal", { timeout: 15000 }, async (testContext) => {
  const fixture = await createReceiver(testContext, {
    schedule: { minimumIntervalMs: 100, failureDelaysMs: [300000], eventTargetMs: 10, reconcileIntervalMs: 250 },
  }, Date.now());
  const inspection = { inspectionExecutableFilePath: process.execPath };
  const step = await execute("stepEngine", inspection, fixture.context);

  assert.equal(step.data.attemptsSettled, 1);
  const status = await execute("getNotificationStatus", { mailboxId }, fixture.context);
  const refusal = status.data.route.readiness;
  const delivered = Promise.withResolvers();
  const handle = await startEngine(fixture.context, inspection, {
    deliver(_action, notice) {
      delivered.resolve(notice);
      return { outcome: "submitted" };
    },
  });

  testContext.after(() => handle.stop());
  const signal = await signalNotificationReady(fixture.context, { mailboxId, requestId: "ready-running", attemptId: refusal.attemptId });

  assert.equal(signal.ok, true, JSON.stringify(signal));
  const notice = await delivered.promise;

  assert.notEqual(notice.noticeId, refusal.attemptId);
  assert.ok(notice.createdAt < status.data.retryNotBefore);
  assert.ok(Date.parse(notice.createdAt) - Date.parse(status.data.route.progress.lastAdmissionAt) >= 100);
  assert.equal((await handle.stop()).ok, true);
  const history = await execute("listNotificationAttempts", { mailboxId }, fixture.context);

  assert.deepEqual(history.data.items.map((attempt) => attempt.outcome), ["busy", "submitted"]);
});

async function createReceiver(testContext, settings = {}, now = Date.parse("2030-01-01T00:00:00Z")) {
  const fixture = await createFixture(testContext, settings);
  const action = {
    kind: "command", executableFilePath: process.execPath, workingDirPath: fixture.directoryPath,
    arguments: ["-e", 'process.stdin.resume(); console.log(JSON.stringify({ version: 1, outcome: "busy" })); process.exitCode = 1;'],
  };
  let attemptId;
  const clock = () => now;
  const call = async (operation, input, options = {}) => {
    const result = await execute(operation, input, fixture.context, { clock, random: () => 1, ...options });

    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.data;
  };
  const send = (messageId) => call("sendMessage", { messageId, senderMailboxId: mailboxId, recipientAddresses: [{ instanceId: "test-instance", mailboxId }], body: messageId });

  await call("createMailbox", { mailboxId });
  await call("configureRoute", { requestId: "configure", mailboxId, action });
  await call("setRouteEnabled", { requestId: "enable", mailboxId, enabled: true });
  await send("A");

  return {
    ...fixture, action, call, send, now: clock,
    advance(milliseconds) { now += milliseconds; },
    status: () => call("getNotificationStatus", { mailboxId, messageIds: ["A"] }),
    signal: (requestId = "ready") => ({ mailboxId, requestId, attemptId }),
    async step(outcome = "submitted", onDelivery) {
      return call("stepEngine", { inspectionExecutableFilePath: process.execPath }, {
        async deliver(_action, notice) {
          attemptId = notice.noticeId;
          await onDelivery?.();
          return { outcome };
        },
      });
    },
    async members() {
      const messages = await call("listInboxMessages", { mailboxId, noticeId: attemptId });
      return messages.items.map((item) => item.messageId);
    },
    async expectConflict(input) {
      const result = await execute("signalNotificationReady", input, fixture.context, { clock });
      assert.equal(result.error?.code, "NOTIFICATION_READINESS_CONFLICT", JSON.stringify(result));
      assert.equal(result.error.outcome, "noEffect");
    },
  };
}
