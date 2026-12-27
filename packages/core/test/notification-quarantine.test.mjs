import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";

import { createFixture } from "../../../tests/helpers.mjs";
import { execute, startEngine } from "../src/index.mjs";
import { getRouteEvaluation } from "../src/notification.mjs";
import { openStore } from "../src/storage.mjs";

const inspection = { inspectionExecutableFilePath: process.execPath };

test.test("Quarantine blocks restored notification and outbox steps after pacing expires and routes are re-enabled", async (testContext) => {
  const fixture = await createNotificationFixture(testContext);
  const submitted = await execute("stepEngine", inspection, fixture.context, { clock: fixture.clock });

  assert.equal(submitted.ok, true, JSON.stringify(submitted));
  assert.equal(submitted.data.attemptsSettled, 1);
  assert.equal(fs.readFileSync(fixture.markerFilePath, "utf8"), "notification\n");
  fs.unlinkSync(fixture.markerFilePath);

  await addPendingOutbox(fixture);
  const backupManifestFilePath = createBackup(fixture);

  assert.equal((await fixture.call("setReadState", { requestId: "later-read", mailboxId: "receiver", messageIds: ["notice"], readState: "read" })).ok, true);
  assert.equal((await fixture.call("setRouteEnabled", { requestId: "later-disable", mailboxId: "receiver", enabled: false })).ok, true);
  assert.equal((await fixture.call("cancelOutboxMessage", { requestId: "later-cancel", mailboxId: "sender", messageId: "pending" })).ok, true);

  fixture.advance(60000);
  const context = await restoreFixture(fixture, backupManifestFilePath, "step");
  const store = openStore(context);
  const before = store.read((state) => ({ item: state.messages.receiver.notice, routeProgress: state.routes.receiver.progress, attempts: state.attempts }));
  store.close();
  let outboxInvocations = 0;
  const options = { clock: fixture.clock, deliverOutbox() { outboxInvocations += 1; throw new Error("Quarantined outbox invocation"); } };

  const step = await execute("stepEngine", { ...inspection, maxAttempts: 2 }, context, options);

  assert.equal(step.ok, true, JSON.stringify(step));
  assert.equal(step.data.attemptsStarted, 0);
  assert.equal(step.data.outboxAttemptsStarted, 0);
  assert.equal(step.data.nextEvaluationAt, null);
  assert.equal(fs.existsSync(fixture.markerFilePath), false);
  assert.equal(outboxInvocations, 0);

  const status = await execute("getNotificationStatus", { mailboxId: "receiver", messageIds: ["notice"] }, context, options);

  assert.equal(status.data.counts.due, 1);
  assert.equal(status.data.messages[0].eligible, true);
  assert.ok(status.data.gateReasons.includes("recoveryBlocked"));
  assert.ok(status.data.messages[0].gateReasons.includes("recoveryBlocked"));
  assert.equal(status.data.nextEvaluationAt, null);
  assert.equal((await execute("getInboxMessage", { mailboxId: "receiver", messageId: "notice" }, context)).data.body, "retained notification body");
  assert.equal((await execute("getOutboxMessage", { mailboxId: "sender", messageId: "pending" }, context)).data.body, "retained outbox body");

  for (const enabled of [false, true]) {
    assert.equal((await execute("setRouteEnabled", { requestId: `restore-enable-${enabled}`, mailboxId: "receiver", enabled }, context)).ok, true);
  }

  assert.equal((await execute("retryNotifications", { requestId: "restore-retry", mailboxId: "receiver" }, context)).ok, true);
  fixture.advance(3600000);
  const repeated = await execute("stepEngine", { ...inspection, maxAttempts: 2 }, context, options);

  assert.equal(repeated.ok, true, JSON.stringify(repeated));
  assert.equal(repeated.data.attemptsStarted, 0);
  assert.equal(repeated.data.nextEvaluationAt, null);
  assert.equal(fs.existsSync(fixture.markerFilePath), false);
  assert.equal(outboxInvocations, 0);

  const reopened = openStore(context);
  assert.deepEqual(reopened.read((state) => state.messages.receiver.notice), before.item);
  assert.deepEqual(reopened.read((state) => state.routes.receiver.progress), before.routeProgress);
  assert.deepEqual(reopened.read((state) => state.attempts), before.attempts);
  reopened.close();
});

test.test("Quarantine blocks both actions throughout a restored foreground engine run", async (testContext) => {
  const fixture = await createNotificationFixture(testContext);
  await addPendingOutbox(fixture);
  fixture.advance(60000);
  const context = await restoreFixture(fixture, createBackup(fixture), "run");
  let outboxInvocations = 0;
  const handle = await startEngine(context, inspection, {
    clock: fixture.clock,
    deliverOutbox() { outboxInvocations += 1; throw new Error("Quarantined outbox invocation"); },
  });

  try {
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(fs.existsSync(fixture.markerFilePath), false);
    assert.equal(outboxInvocations, 0);
    const attempts = await execute("listNotificationAttempts", { mailboxId: "receiver" }, context);
    assert.deepEqual(attempts.data.items, []);
    const pending = await execute("getSendStatus", { messageId: "pending" }, context);
    assert.equal(pending.data.sendResult.recipients[0].attemptCount, 0);
    assert.equal(pending.data.sendResult.recipients[0].dispatchState, "blocked");
    const status = await execute("getNotificationStatus", { mailboxId: "receiver" }, context, { clock: fixture.clock });
    assert.equal(status.data.engineObservation.status, "running");
    assert.ok(status.data.gateReasons.includes("recoveryBlocked"));
    assert.equal(status.data.nextEvaluationAt, null);
  } finally {
    await handle.stop();
    assert.equal((await handle.completion).ok, true);
  }
});

test.test("Quarantined active notice history remains inspectable without expired-deadline wakeups", async (testContext) => {
  const fixture = await createNotificationFixture(testContext);
  const interrupted = await execute("stepEngine", inspection, fixture.context, {
    clock: fixture.clock,
    fault(phase) { if (phase === "afterAdmissionCommit") throw new Error("Interrupted before invocation"); },
  });

  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.error.outcome, "unknown");
  assert.equal(fs.existsSync(fixture.markerFilePath), false);
  const context = await restoreFixture(fixture, createBackup(fixture), "active");
  fixture.advance(60000);
  const store = openStore(context);
  let handle;

  try {
    const before = store.read((state) => ({ attempts: state.attempts, route: state.routes.receiver, item: state.messages.receiver.notice }));
    const attemptId = before.route.progress.activeAttemptId;

    assert.ok(attemptId);
    assert.equal(before.attempts[attemptId].outcome, null);
    const signal = await execute("signalNotificationReady", { requestId: "historical", mailboxId: "receiver", attemptId }, store);

    assert.equal(signal.error.code, "NOTIFICATION_READINESS_CONFLICT");
    assert.equal(signal.error.retryable, false);
    const evaluation = store.read((state) => getRouteEvaluation(state, "receiver", fixture.clock()));
    assert.equal(evaluation.admissible, false);
    assert.equal(evaluation.nextEvaluationAt, null);
    assert.ok(evaluation.gateReasons.includes("recoveryBlocked"));

    let reads = 0;
    const observedStore = { ...store, read(...parameters) { reads += 1; return store.read(...parameters); } };

    handle = await startEngine(observedStore, inspection, { clock: fixture.clock });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await handle.stop();
    assert.equal((await handle.completion).ok, true);
    assert.ok(reads < 30, `An expired historical deadline caused repeated scheduling reads: ${reads}`);
    assert.equal(fs.existsSync(fixture.markerFilePath), false);
    assert.deepEqual(store.read((state) => state.attempts), before.attempts);
    assert.deepEqual(store.read((state) => state.routes.receiver), before.route);
    assert.deepEqual(store.read((state) => state.messages.receiver.notice), before.item);
    const history = await execute("listNotificationAttempts", { mailboxId: "receiver" }, store);
    assert.equal(history.data.items[0].attemptId, attemptId);
    assert.equal(history.data.items[0].outcome, null);
    const membership = await execute("listInboxMessages", { mailboxId: "receiver", noticeId: attemptId }, store);
    assert.deepEqual(membership.data.items.map((item) => item.messageId), ["notice"]);
  } finally {
    if (handle) await handle.stop();
    store.close();
  }
});

test.test("Notification invocation rechecks quarantine after durable admission without advancing repeat progress", async (testContext) => {
  const fixture = await createNotificationFixture(testContext);
  const store = openStore(fixture.context);
  const before = store.read((state) => state.messages.receiver.notice);

  try {
    const step = await execute("stepEngine", inspection, store, {
      clock: fixture.clock,
      fault(phase) {
        if (phase !== "afterAdmissionCommit") return;
        store.transact((state) => { state.instance.recoveryBlocked = true; });
      },
    });

    assert.equal(step.ok, true, JSON.stringify(step));
    assert.equal(step.data.attemptsStarted, 1);
    assert.equal(step.data.attemptsSettled, 1);
    assert.equal(fs.existsSync(fixture.markerFilePath), false);
    const attempt = store.read((state) => Object.values(state.attempts)[0]);
    assert.equal(attempt.outcome, "canceledBeforeInvocation");
    assert.equal(attempt.code, "RECOVERY_BLOCKED");
    assert.deepEqual(store.read((state) => state.messages.receiver.notice), before);
    assert.equal(store.read((state) => state.routes.receiver.blocked), null);
    assert.equal(store.read((state) => state.routes.receiver.progress.activeAttemptId), null);
  } finally {
    store.close();
  }
});

test.test("Quarantined history survives inspector SIGKILL, lease reacquisition, and lower retention limits", async (testContext) => {
  const fixture = await createNotificationFixture(testContext);
  assert.equal((await fixture.call("setInstanceSettings", { requestId: "source-retention", settings: { engine: { attemptHistoryCount: 2 } } })).ok, true);

  for (let attemptNumber = 0; attemptNumber < 2; attemptNumber += 1) {
    const step = await execute("stepEngine", inspection, fixture.context, { clock: fixture.clock });
    assert.equal(step.ok, true, JSON.stringify(step));
    assert.equal(step.data.attemptsSettled, 1);
    fixture.advance(60000);
  }

  assert.equal(fs.readFileSync(fixture.markerFilePath, "utf8"), "notification\nnotification\n");
  fs.unlinkSync(fixture.markerFilePath);
  const interrupted = await execute("stepEngine", inspection, fixture.context, {
    clock: fixture.clock,
    fault(phase) { if (phase === "afterAdmissionCommit") throw new Error("Original engine interrupted"); },
  });

  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.error.outcome, "unknown");
  await addPendingOutbox(fixture);
  const context = await restoreFixture(fixture, createBackup(fixture), "inspector-crash");
  const store = openStore(context);
  let inspector;

  try {
    const before = store.read((state) => ({ attempts: state.attempts, routes: state.routes, messages: state.messages, mailboxes: state.mailboxes, sends: state.sends }));
    const activeAttemptId = before.routes.receiver.progress.activeAttemptId;
    const historyBefore = await execute("listNotificationAttempts", { mailboxId: "receiver" }, store, { clock: fixture.clock });
    const membershipsBefore = new Map();

    assert.equal(Object.keys(before.attempts).length, 3);
    assert.equal(before.attempts[activeAttemptId].outcome, null);

    for (const attemptId of Object.keys(before.attempts)) {
      const membership = await execute("listInboxMessages", { mailboxId: "receiver", noticeId: attemptId }, store, { clock: fixture.clock });
      assert.equal(membership.ok, true, JSON.stringify(membership));
      membershipsBefore.set(attemptId, membership.data.items);
    }

    const coreModuleUrl = new URL("../src/index.mjs", import.meta.url).href;
    const inspectorSource = `import { startEngine } from ${JSON.stringify(coreModuleUrl)}; const handle = await startEngine(${JSON.stringify(context)}, ${JSON.stringify(inspection)}, { clock: () => ${fixture.clock()} }); process.send(handle.started); await handle.completion;`;

    inspector = childProcess.spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", inspectorSource], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let inspectorDiagnostics = "";
    inspector.stderr.on("data", (chunk) => { inspectorDiagnostics += chunk; });
    const inspectorStarted = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Inspector startup timed out: ${inspectorDiagnostics}`)), 5000);
      inspector.once("message", (message) => { clearTimeout(timer); resolve(message); });
      inspector.once("error", (error) => { clearTimeout(timer); reject(error); });
    });

    assert.notEqual(inspectorStarted.ownerId, before.attempts[activeAttemptId].ownerId);
    assert.deepEqual(store.read((state) => state.attempts), before.attempts);
    assert.deepEqual(store.read((state) => state.routes), before.routes);
    const competing = await execute("stepEngine", inspection, context, { clock: fixture.clock });
    assert.equal(competing.error.code, "ENGINE_BUSY");
    assert.equal(competing.error.details.reason, "activeCompetingOwner");

    const inspectorExited = new Promise((resolve) => inspector.once("exit", (code, signal) => resolve({ code, signal })));
    inspector.kill("SIGKILL");
    assert.equal((await inspectorExited).signal, "SIGKILL");
    inspector = null;
    fixture.advance(11000);
    const reacquired = await execute("stepEngine", inspection, store, { clock: fixture.clock });

    assert.equal(reacquired.ok, true, JSON.stringify(reacquired));
    assert.equal(reacquired.data.attemptsStarted, 0);
    assert.equal(reacquired.data.outboxAttemptsStarted, 0);
    assert.equal(reacquired.data.nextEvaluationAt, null);
    assert.ok(BigInt(reacquired.data.engineObservation.ownerEpoch) > BigInt(inspectorStarted.ownerEpoch));
    assert.equal(reacquired.data.engineObservation.ownerId, null);
    assert.deepEqual(store.read((state) => ({ attempts: state.attempts, routes: state.routes, messages: state.messages, mailboxes: state.mailboxes, sends: state.sends })), before);

    const lowered = await execute("setInstanceSettings", { requestId: "restored-retention", settings: { engine: { attemptHistoryCount: 1 } } }, store, { clock: fixture.clock });
    assert.equal(lowered.ok, true, JSON.stringify(lowered));
    const reconciled = await execute("stepEngine", inspection, store, { clock: fixture.clock });
    assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
    assert.equal(reconciled.data.attemptsStarted, 0);
    assert.deepEqual(store.read((state) => ({ attempts: state.attempts, routes: state.routes, messages: state.messages, mailboxes: state.mailboxes, sends: state.sends })), before);
    const historyAfter = await execute("listNotificationAttempts", { mailboxId: "receiver" }, store, { clock: fixture.clock });
    assert.deepEqual(historyAfter.data.items, historyBefore.data.items);
    assert.equal(historyAfter.data.historyTruncated, historyBefore.data.historyTruncated);
    assert.equal(historyAfter.data.earliestRetainedPosition, historyBefore.data.earliestRetainedPosition);

    for (const [attemptId, items] of membershipsBefore) {
      const membership = await execute("listInboxMessages", { mailboxId: "receiver", noticeId: attemptId }, store, { clock: fixture.clock });
      assert.deepEqual(membership.data.items, items);
    }

    assert.equal(fs.existsSync(fixture.markerFilePath), false);
  } finally {
    if (inspector) {
      const inspectorExited = new Promise((resolve) => inspector.once("exit", resolve));
      if (inspector.kill("SIGKILL")) await inspectorExited;
    }
    store.close();
  }
});

async function createNotificationFixture(testContext) {
  const fixture = await createFixture(testContext, { schedule: { actionDeadlineMs: 1000 } });
  const markerFilePath = path.join(fixture.directoryPath, "notification-actions.txt");

  for (const mailboxId of ["sender", "receiver"]) assert.equal((await fixture.call("createMailbox", { mailboxId })).ok, true);

  const action = {
    kind: "command", executableFilePath: process.execPath,
    arguments: ["-e", "require('node:fs').appendFileSync(process.argv[1], 'notification\\n'); process.stdin.resume();", markerFilePath],
    workingDirPath: fixture.directoryPath,
  };

  assert.equal((await fixture.call("configureRoute", { requestId: "route", mailboxId: "receiver", action })).ok, true);
  assert.equal((await fixture.call("setRouteEnabled", { requestId: "enable", mailboxId: "receiver", enabled: true })).ok, true);
  assert.equal((await fixture.call("sendMessage", { messageId: "notice", senderMailboxId: "sender", recipientAddresses: [{ instanceId: "test-instance", mailboxId: "receiver" }], body: "retained notification body" })).data.overall, "accepted");
  let now = Date.now();

  return { ...fixture, markerFilePath, clock: () => now, advance(milliseconds) { now += milliseconds; } };
}

async function addPendingOutbox(fixture) {
  const credentialFilePath = path.join(fixture.directoryPath, "credential.txt");
  fs.writeFileSync(credentialFilePath, "a".repeat(64), { mode: 0o600 });
  assert.equal((await fixture.call("configurePeer", { requestId: "peer", instanceId: "remote", recoveryGeneration: "generation-one", endpointUrl: "http://127.0.0.1:9", credentialFilePath })).ok, true);
  const pending = await fixture.call("sendMessage", { messageId: "pending", senderMailboxId: "sender", recipientAddresses: [{ instanceId: "remote", mailboxId: "remote-mailbox" }], body: "retained outbox body" });

  assert.equal(pending.data.dispatchState, "scheduled");
}

function createBackup(fixture) {
  const backupDatabaseFilePath = path.join(fixture.directoryPath, "backup.sqlite");
  const backupManifestFilePath = path.join(fixture.directoryPath, "backup.json");
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);
  database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  database.close();
  fs.copyFileSync(fixture.databaseFilePath, backupDatabaseFilePath);
  const manifest = JSON.parse(fs.readFileSync(fixture.context.instanceManifestFilePath, "utf8"));
  manifest.storage.options.databaseFilePath = backupDatabaseFilePath;
  fs.writeFileSync(backupManifestFilePath, JSON.stringify(manifest));

  return backupManifestFilePath;
}

async function restoreFixture(fixture, sourceManifestFilePath, mode) {
  const context = { instanceManifestFilePath: path.join(fixture.directoryPath, `${mode}.json`) };
  const restored = await execute("restoreInstance", { sourceManifestFilePath, targetManifestFilePath: context.instanceManifestFilePath, targetDatabaseFilePath: path.join(fixture.directoryPath, `${mode}.sqlite`) });

  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.data.instance.recoveryBlocked, true);
  return context;
}
