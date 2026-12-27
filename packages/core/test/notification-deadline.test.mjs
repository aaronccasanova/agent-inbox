import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";

import { executeCommandAction } from "../src/delivery.mjs";
import { stepEngine } from "../src/engine.mjs";
import { execute } from "../src/index.mjs";
import { openStore } from "../src/storage.mjs";

const inspection = { inspectionExecutableFilePath: process.execPath };

async function createFixture(testContext, actionDeadlineMs = 100) {
  const fixtureDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-notification-deadline-"));
  const markerFilePath = path.join(fixtureDirPath, "invoked");
  const context = { instanceManifestFilePath: path.join(fixtureDirPath, "instance.json") };
  let now = Date.parse("2030-01-01T00:00:00.000Z");
  let monotonic = 0;

  const creation = await execute("createInstance", {
    instanceId: "deadline-test", manifestFilePath: context.instanceManifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath: path.join(fixtureDirPath, "mailbox.sqlite") } },
    settings: { schedule: { actionDeadlineMs } },
  });
  assert.equal(creation.ok, true, JSON.stringify(creation.error));

  const store = openStore(context);
  testContext.after(() => {
    store.close();
    fs.rmSync(fixtureDirPath, { recursive: true, force: true });
  });

  for (const [operation, input] of [
    ["createMailbox", { mailboxId: "receiver" }],
    ["configureRoute", {
      requestId: "configure", mailboxId: "receiver",
      action: {
        kind: "command", executableFilePath: process.execPath, workingDirPath: fixtureDirPath,
        arguments: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'invoked')", markerFilePath],
      },
    }],
    ["setRouteEnabled", { requestId: "enable", mailboxId: "receiver", enabled: true }],
    ["sendMessage", { messageId: "message", senderMailboxId: "receiver", recipientAddresses: [{ instanceId: "deadline-test", mailboxId: "receiver" }], body: "retained work" }],
  ]) {
    const result = await execute(operation, input, store, { clock: () => now });
    assert.equal(result.ok, true, JSON.stringify(result.error));
  }

  return {
    store, markerFilePath,
    clock: { now: () => now, monotonic: () => monotonic },
    advance(milliseconds) { now += milliseconds; monotonic += milliseconds; },
  };
}

test.test("Notification deadlines include time spent committing admission and reading invocation state", async (testContext) => {
  for (const delayedPhase of ["admissionCommit", "dispositionRead"]) {
    await testContext.test(delayedPhase, async (subtestContext) => {
      const fixture = await createFixture(subtestContext);
      let delayNextRead = false;
      let invocations = 0;
      const delayedStore = {
        ...fixture.store,
        transact(callback, options) {
          const result = fixture.store.transact(callback, options);
          if (delayedPhase === "admissionCommit" && result?.notice?.noticeId) fixture.advance(100);
          return result;
        },
        read(callback, options) {
          const result = fixture.store.read(callback, options);
          if (delayNextRead) {
            delayNextRead = false;
            fixture.advance(100);
          }
          return result;
        },
      };

      const result = await stepEngine(delayedStore, inspection, {
        clock: fixture.clock, deadlineMs: 2000,
        fault(phase) { if (phase === "afterAdmissionCommit" && delayedPhase === "dispositionRead") delayNextRead = true; },
        deliver(action, notice, options) {
          invocations += 1;
          return executeCommandAction(action, notice, options);
        },
      });

      assert.equal(invocations, 0);
      assert.equal(fs.existsSync(fixture.markerFilePath), false);
      assert.equal(result.attemptsStarted, 1);
      assert.equal(result.attemptsSettled, 1);
      assert.equal(result.engineObservation.status, "stopped");
      const state = fixture.store.read((current) => current);
      const attempt = Object.values(state.attempts)[0];
      assert.equal(attempt.outcome, "canceledBeforeInvocation");
      assert.equal(attempt.code, "ACTION_DEADLINE_EXCEEDED");
      assert.equal(Date.parse(attempt.deadlineAt) - Date.parse(attempt.admittedAt), 100);
      assert.equal(state.instance.settings.schedule.actionDeadlineMs, 100);
      assert.equal(state.messages.receiver.message.repeatStage, 0);
      assert.equal(state.routes.receiver.progress.activeAttemptId, null);
      assert.equal(state.routes.receiver.progress.consecutiveFailures, 0);
      assert.equal(state.routes.receiver.progress.retryNotBefore, null);
    });
  }
});

test.test("A delayed notification receives only its remaining timeout and a hanging action settles within it", async (testContext) => {
  const fixture = await createFixture(testContext, 1000);
  let delayNextRead = false;
  let receivedDeadlineMs;
  let receivedSignal;
  let receivedNotice;
  const delayedStore = {
    ...fixture.store,
    read(callback, options) {
      const result = fixture.store.read(callback, options);
      if (delayNextRead) {
        delayNextRead = false;
        fixture.advance(925);
      }
      return result;
    },
  };
  const startedAt = performance.now();
  const result = await stepEngine(delayedStore, inspection, {
    clock: fixture.clock, deadlineMs: 2000,
    fault(phase) { if (phase === "afterAdmissionCommit") delayNextRead = true; },
    deliver(_action, notice, options) {
      receivedDeadlineMs = options.deadlineMs;
      receivedSignal = options.signal;
      receivedNotice = notice;
      return new Promise(() => {});
    },
  });

  assert.equal(receivedDeadlineMs, 75);
  assert.equal(receivedSignal.aborted, true);
  assert.ok(performance.now() - startedAt < 750);
  assert.equal(result.attemptsSettled, 1);
  const state = fixture.store.read((current) => current);
  const attempt = Object.values(state.attempts)[0];
  assert.equal(attempt.outcome, "uncertain");
  assert.equal(attempt.code, "ACTION_TIMEOUT");
  assert.equal(receivedNotice.deadlineAt, attempt.deadlineAt);
  assert.equal(Date.parse(attempt.deadlineAt) - Date.parse(attempt.admittedAt), 1000);
  assert.equal(state.instance.settings.schedule.actionDeadlineMs, 1000);
  assert.equal(state.messages.receiver.message.repeatStage, 0);
});

test.test("An expired owner still fences a delayed notification before any command or result commit", async (testContext) => {
  const fixture = await createFixture(testContext);
  let invocations = 0;

  await assert.rejects(stepEngine(fixture.store, inspection, {
    clock: fixture.clock, deadlineMs: 2000,
    fault(phase) { if (phase === "afterAdmissionCommit") fixture.advance(11000); },
    deliver() { invocations += 1; return { outcome: "submitted" }; },
  }), { code: "ENGINE_BUSY", outcome: "unknown" });

  assert.equal(invocations, 0);
  const state = fixture.store.read((current) => current);
  const attempt = Object.values(state.attempts)[0];
  assert.equal(attempt.outcome, null);
  assert.equal(attempt.settledAt, null);
  assert.equal(state.routes.receiver.progress.activeAttemptId, attempt.attemptId);
  assert.equal(state.messages.receiver.message.repeatStage, 0);
});
