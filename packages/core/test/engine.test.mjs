import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";

import { stepEngine, startEngine } from "../src/engine.mjs";
import { execute } from "../src/index.mjs";
import { getNotificationStatus, getRouteEvaluation, listNotificationAttempts } from "../src/notification.mjs";
import { getSchema, operationSchemas, validateSchema } from "../src/schema.mjs";
import { openStore } from "../src/storage.mjs";

const inspection = { inspectionExecutableFilePath: process.execPath };
const submitted = { outcome: "submitted", code: null, diagnostic: null, diagnosticTruncated: false };

async function createFixture(testContext, settings = {}) {
  const fixtureDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-engine-"));
  const context = { instanceManifestFilePath: path.join(fixtureDirPath, "instance.json") };
  let now = Date.parse("2030-01-01T00:00:00.000Z");
  let requestNumber = 0;

  const creation = await execute("createInstance", {
    instanceId: "test", manifestFilePath: context.instanceManifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath: path.join(fixtureDirPath, "mailbox.sqlite") } }, settings,
  });

  assert.equal(creation.ok, true, JSON.stringify(creation.error));

  const store = openStore(context);

  testContext.after(() => {
    store.close();
    fs.rmSync(fixtureDirPath, { recursive: true, force: true });
  });

  const fixture = {
    context, store,
    now: () => now,
    advance(milliseconds) { now += milliseconds; },
    async call(operation, input = {}) {
      requestNumber += 1;

      const operationInput = ["configureRoute", "setRouteEnabled", "setFocus", "setNotificationMode", "setReadState", "setPlacement", "deleteInboxMessages", "retryNotifications", "setInstanceSettings"].includes(operation)
        ? { requestId: `request-${requestNumber}`, ...input } : input;
      const result = await execute(operation, operationInput, store, { clock: () => now });

      assert.equal(result.ok, true, JSON.stringify(result.error));
      return result.data;
    },
    async addMailbox(mailboxId = "receiver") {
      await fixture.call("createMailbox", { mailboxId });
      await fixture.call("configureRoute", {
        mailboxId, action: { kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.stdin.resume()"], workingDirPath: fixtureDirPath },
      });
      await fixture.call("setRouteEnabled", { mailboxId, enabled: true });
    },
    async send(messageId, input = {}) {
      return await fixture.call("sendMessage", { messageId, senderMailboxId: "receiver", recipientAddresses: [{ instanceId: "test", mailboxId: "receiver" }], body: "retained message", ...input });
    },
    async step(options = {}, input = {}) {
      return await stepEngine(store, { ...inspection, ...input }, { clock: () => now, random: () => 1, deliver: async () => submitted, ...options });
    },
  };

  await fixture.addMailbox();
  return fixture;
}

test.test("E01/E02/R05/R17: persisted default repeat sequence survives clean bounded handoffs", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");

  for (const nominalDelayMs of [30000, 60000, 120000, 120000]) {
    const result = await fixture.step();

    assert.equal(result.attemptsSettled, 1);
    assert.equal(result.engineObservation.status, "stopped");

    const state = fixture.store.read((current) => current);

    assert.equal(Date.parse(state.messages.receiver.message.dueAt) - fixture.now(), nominalDelayMs);
    assert.equal(state.routes.receiver.recoveryNotBefore, null);
    assert.equal((await fixture.step()).attemptsStarted, 0);

    fixture.advance(nominalDelayMs);
  }
});

test.test("E03/E04/E22: failure backoff survives arrivals and focus storms, then submission resets failures", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");

  for (const [index, nominalDelayMs] of [5000, 15000, 30000, 60000, 120000, 300000, 300000].entries()) {
    await fixture.step({ deliver: async () => ({ outcome: "temporaryFailure" }) });

    const progress = fixture.store.read((state) => state.routes.receiver.progress);

    assert.equal(Date.parse(progress.retryNotBefore) - fixture.now(), nominalDelayMs);
    assert.equal(fixture.store.read((state) => state.messages.receiver.message.repeatStage), 0);

    await fixture.send(`arrival-${index}`);
    await fixture.call("setFocus", { mailboxId: "receiver", enabled: true });
    await fixture.call("setFocus", { mailboxId: "receiver", enabled: false });
    assert.equal((await fixture.step()).attemptsStarted, 0);

    fixture.advance(nominalDelayMs);
  }

  await fixture.step();
  assert.equal(fixture.store.read((state) => state.routes.receiver.progress.consecutiveFailures), 0);
});

test.test("N18/L09-L12: focused notice covers only due bypass members and remains inspectable after submission", async (testContext) => {
  const fixture = await createFixture(testContext);

  for (let index = 0; index < 150; index += 1) await fixture.send(`quiet-${index}`, { quiet: true });

  await fixture.send("ordinary");
  await fixture.send("old-bypass", { bypassFocus: true });
  fixture.store.transact((state) => { state.messages.receiver["old-bypass"].dueAt = new Date(fixture.now() + 60000).toISOString(); });
  await fixture.send("new-bypass", { bypassFocus: true });
  await fixture.call("setFocus", { mailboxId: "receiver", enabled: true, allowBypass: true });

  let notice;

  await fixture.step({ deliver: async (_action, deliveredNotice) => { notice = deliveredNotice; return submitted; } });

  assert.equal(notice.eligibleCount, 1);
  assert.equal(notice.focusBypass, true);
  assert.ok(notice.inspectionCommand.arguments.includes("--notice-id"));

  const inspected = await fixture.call("listInboxMessages", { mailboxId: "receiver", noticeId: notice.noticeId, readState: "unread" });

  assert.deepEqual(inspected.items.map((metadata) => metadata.messageId), ["new-bypass"]);
  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["new-bypass"], readState: "read" });
  assert.equal((await fixture.call("listInboxMessages", { mailboxId: "receiver", noticeId: notice.noticeId, readState: "unread" })).items.length, 0);
  assert.equal((await fixture.call("listInboxMessages", { mailboxId: "receiver", noticeId: notice.noticeId })).items.length, 1);
  await fixture.call("deleteInboxMessages", { mailboxId: "receiver", messageIds: ["new-bypass"] });
  assert.equal((await fixture.call("listInboxMessages", { mailboxId: "receiver", noticeId: notice.noticeId })).items.length, 0);
});

test.test("E05/E06/E11/E12: result fences preserve arrivals and rearmed generations while route failure applies", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("original");
  await fixture.step({ deliver: async () => {
    await fixture.send("later");
    await fixture.call("setNotificationMode", { scope: { kind: "messages", mailboxId: "receiver", messageIds: ["original"] }, notificationMode: { mode: "muted" } });
    await fixture.call("setNotificationMode", { scope: { kind: "messages", mailboxId: "receiver", messageIds: ["original"] }, notificationMode: { mode: "active" } });
    return submitted;
  } });

  assert.equal(fixture.store.read((state) => state.messages.receiver.original.repeatStage), 0);
  assert.equal(fixture.store.read((state) => state.messages.receiver.later.repeatStage), 0);

  fixture.advance(5000);
  await fixture.step({ deliver: async () => {
    await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["original"], readState: "read" });
    await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["original"], readState: "unread" });
    return { outcome: "temporaryFailure" };
  } });

  assert.equal(fixture.store.read((state) => state.messages.receiver.original.generation), "2");
  assert.equal(fixture.store.read((state) => state.routes.receiver.progress.consecutiveFailures), 1);
});

test.test("E13: old route outcome releases only its own slot and cannot block a replacement", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");
  await fixture.step({ deliver: async () => {
    await fixture.call("setRouteEnabled", { mailboxId: "receiver", enabled: false });
    await fixture.call("setRouteEnabled", { mailboxId: "receiver", enabled: true });
    return { outcome: "blocked", code: "OLD_ACTION", diagnostic: "Old action failed" };
  } });

  const route = fixture.store.read((state) => state.routes.receiver);
  const attempt = fixture.store.read((state) => Object.values(state.attempts)[0]);

  assert.equal(route.blocked, null);
  assert.equal(route.progress.activeAttemptId, null);
  assert.equal(attempt.staleResult, true);
});

test.test("E07/E08: bounded coverage and persisted route rotation give fair concurrent progress", async (testContext) => {
  const fixture = await createFixture(testContext, { engine: { parallelAttempts: 2, coverageLimit: 2 } });

  await fixture.addMailbox("second");
  await fixture.addMailbox("third");

  for (let index = 0; index < 5; index += 1) await fixture.send(`message-${index}`, { recipientAddresses: [{ instanceId: "test", mailboxId: "receiver" }, { instanceId: "test", mailboxId: "second" }, { instanceId: "test", mailboxId: "third" }] });

  const notices = [];
  let active = 0;
  let maximumActive = 0;
  let releaseConcurrent;
  const concurrent = new Promise((resolve) => { releaseConcurrent = resolve; });
  const deliver = async (_action, notice) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    notices.push(notice);
    if (notices.length === 2) releaseConcurrent();
    if (notices.length <= 2) await concurrent;
    active -= 1;
    return submitted;
  };

  await fixture.step({ deliver }, { maxAttempts: 2 });
  await fixture.step({ deliver }, { maxAttempts: 2 });

  assert.equal(maximumActive, 2);
  assert.deepEqual(notices.map((notice) => notice.mailboxId), ["receiver", "second", "third"]);
  assert.ok(notices.every((notice) => notice.eligibleCount === 2));
  assert.equal(fixture.store.read((state) => getRouteEvaluation(state, "receiver", fixture.now()).counts.due), 3);
});

test.test("Notification eligibility matrix preserves independent read, placement, modes, and focus gates", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");

  let combinations = 0;

  fixture.store.read((state) => {
    for (const readState of ["read", "unread"]) for (const placement of ["inbox", "archived"]) {
      for (const itemMode of ["active", "muted", "snoozed"]) for (const mailboxMode of ["active", "muted", "snoozed"]) {
        for (const focused of [false, true]) for (const allowBypass of [false, true]) for (const bypassFocus of [false, true]) {
          const item = state.messages.receiver.message;

          item.metadata.readState = readState;
          item.metadata.placement = placement;
          item.metadata.notificationMode = { mode: itemMode, until: new Date(fixture.now() + 10000).toISOString() };
          item.metadata.bypassFocus = bypassFocus;
          state.mailboxes.receiver.notificationMode = { mode: mailboxMode, until: new Date(fixture.now() + 10000).toISOString() };
          state.mailboxes.receiver.focus = { enabled: focused, allowBypass };

          const expected = readState === "unread" && placement === "inbox" && itemMode === "active" && mailboxMode === "active" && (!focused || (allowBypass && bypassFocus));

          for (const enabled of [false, true]) {
            state.routes.receiver.enabled = enabled;

            const evaluation = getRouteEvaluation(state, "receiver", fixture.now());

            assert.equal(evaluation.counts.eligible, Number(expected));
            assert.equal(evaluation.admissible, expected && enabled);
            combinations += 1;
          }
        }
      }
    }
  });

  assert.equal(combinations, 576);
});

test.test("R08/C12/C18: active owner conflicts and insufficient budgets admit no delivery", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");
  assert.equal((await fixture.step({ deadlineMs: 30900 })).stoppedReason, "budget");
  assert.equal(fixture.store.read((state) => Object.keys(state.attempts).length), 0);

  fixture.store.transact((state) => {
    state.engine.ownerId = "another-owner";
    state.engine.leaseUntil = new Date(fixture.now() + 10000).toISOString();
    state.engine.status = "running";
  });

  await assert.rejects(fixture.step(), { code: "ENGINE_BUSY" });
});

test.test("R03/R13/R17: abandoned attempt becomes uncertain and recovery floor is persisted only once", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");
  await fixture.step();

  fixture.store.transact((state) => {
    const attempt = Object.values(state.attempts)[0];

    attempt.outcome = null;
    attempt.settledAt = null;
    state.messages.receiver.message.repeatStage = 0;
    state.messages.receiver.message.dueAt = new Date(fixture.now()).toISOString();
    state.routes.receiver.progress.activeAttemptId = attempt.attemptId;
    state.engine.ownerId = "abandoned";
    state.engine.status = "running";
    state.engine.leaseUntil = new Date(fixture.now() - 1).toISOString();
  });

  assert.equal((await fixture.step()).attemptsStarted, 0);

  const floor = fixture.store.read((state) => state.routes.receiver.recoveryNotBefore);

  fixture.advance(2000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  assert.equal(fixture.store.read((state) => state.routes.receiver.recoveryNotBefore), floor);

  fixture.advance(3000);
  assert.equal((await fixture.step()).attemptsStarted, 1);
  assert.equal(fixture.store.read((state) => Object.values(state.attempts).find((attempt) => attempt.position === "1").outcome), "uncertain");
});

test.test("L15/L16/C16: attempt pruning removes membership together and keeps recent history across route revisions", async (testContext) => {
  const fixture = await createFixture(testContext, { engine: { attemptHistoryCount: 1 } });

  await fixture.send("message");
  await fixture.step();

  const oldNoticeId = fixture.store.read((state) => Object.values(state.attempts)[0].attemptId);

  fixture.advance(30000);
  await fixture.step();

  const unavailable = await execute("listInboxMessages", { mailboxId: "receiver", noticeId: oldNoticeId }, fixture.store);
  const history = fixture.store.read((state) => listNotificationAttempts(state, { mailboxId: "receiver" }, fixture.now()));

  assert.equal(unavailable.error.code, "NOTICE_UNAVAILABLE");
  assert.equal(history.items.length, 1);
  assert.equal(history.historyTruncated, true);
});

test.test("E20/C13: status separates independent controls, route state, engine observation, and missing items", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("quiet", { quiet: true });

  const status = fixture.store.read((state) => getNotificationStatus(state, { mailboxId: "receiver", messageIds: ["quiet", "missing"] }, fixture.now()));

  assert.equal(status.counts.unreadInbox, 1);
  assert.equal(status.counts.eligible, 0);
  assert.equal(status.engineObservation.status, "stopped");
  assert.ok(status.gateReasons.includes("messageMuted"));
  assert.ok(status.gateReasons.includes("engineUnavailable"));
  assert.equal(status.messages[1].retained, false);
  assert.ok(status.messages[1].gateReasons.includes("notFound"));
});

test.test("R02/R14: foreground engine reconciles lost events and stops cleanly", async (testContext) => {
  const fixture = await createFixture(testContext, { schedule: { reconcileIntervalMs: 100, actionDeadlineMs: 100, minimumIntervalMs: 100 } });
  const storeWithoutSignals = { ...fixture.store, changeSignalFilePath: null };
  const notices = [];
  const handle = await startEngine(storeWithoutSignals, inspection, { clock: fixture.now, deliver: async (_action, notice) => { notices.push(notice); return submitted; } });

  await fixture.send("message");

  const waitUntil = Date.now() + 2000;

  while (notices.length === 0 && Date.now() < waitUntil) await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(notices.length, 1);

  const stopped = await handle.stop();

  assert.equal(stopped.engineObservation.status, "stopped");
  assert.equal(stopped.reason, "requested");
});

test.test("E21/C18: maximum action deadline fits maximum step budget and existing admission deadlines survive edits", async (testContext) => {
  const fixture = await createFixture(testContext, { schedule: { actionDeadlineMs: 300000, minimumIntervalMs: 5000 } });

  await fixture.send("message");
  assert.equal((await fixture.step({ deadlineMs: 600000 })).attemptsSettled, 1);

  const originalAdmissionFloor = fixture.store.read((state) => state.routes.receiver.admissionNotBefore);
  const originalDueAt = fixture.store.read((state) => state.messages.receiver.message.dueAt);

  await fixture.call("setInstanceSettings", { settings: { schedule: { minimumIntervalMs: 100, repeatDelaysMs: [100] } } });
  await fixture.send("new");
  fixture.advance(100);

  assert.equal((await fixture.step({ deadlineMs: 600000 })).attemptsStarted, 0);
  assert.equal(fixture.store.read((state) => state.routes.receiver.admissionNotBefore), originalAdmissionFloor);
  assert.equal(fixture.store.read((state) => state.messages.receiver.message.dueAt), originalDueAt);

  fixture.advance(4900);
  assert.equal((await fixture.step({ deadlineMs: 600000 })).attemptsSettled, 1);
});

test.test("E01/E03/R05: jitter chooses within configured bounds once and remains durable", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");
  await fixture.step({ random: () => 0 });

  const dueAt = fixture.store.read((state) => state.messages.receiver.message.dueAt);

  assert.equal(Date.parse(dueAt) - fixture.now(), 24000);
  fixture.advance(5000);
  assert.equal((await fixture.step({ random: () => 1 })).attemptsStarted, 0);
  assert.equal(fixture.store.read((state) => state.messages.receiver.message.dueAt), dueAt);

  fixture.advance(19000);
  await fixture.step({ random: () => 0.5, deliver: async () => ({ outcome: "temporaryFailure" }) });
  assert.equal(fixture.store.read((state) => Date.parse(state.routes.receiver.progress.retryNotBefore)) - fixture.now(), 4500);
});

test.test("R09: stale owner returning after replacement cannot settle or release replacement state", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");
  await assert.rejects(fixture.step({ deliver: async () => {
    fixture.store.transact((state) => {
      state.engine.ownerId = "replacement";
      state.engine.ownerEpoch = (BigInt(state.engine.ownerEpoch) + 1n).toString();
      state.engine.leaseUntil = new Date(fixture.now() + 10000).toISOString();
    });
    return submitted;
  } }), { code: "ENGINE_BUSY", outcome: "unknown" });

  assert.equal(fixture.store.read((state) => state.engine.ownerId), "replacement");
  assert.equal(fixture.store.read((state) => state.messages.receiver.message.repeatStage), 0);
  assert.equal(fixture.store.read((state) => Object.values(state.attempts)[0].outcome), null);
});

test.test("R10/R11: failed admission never invokes and failed result commit preserves an unresolved attempt", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");

  let invoked = false;
  let transactions = 0;
  const storeBeforeAdmissionFailure = {
    ...fixture.store,
    transact(callback) {
      transactions += 1;

      if (transactions === 3) throw new Error("Injected admission storage failure");

      return fixture.store.transact(callback);
    },
  };

  await assert.rejects(stepEngine(storeBeforeAdmissionFailure, inspection, {
    clock: fixture.now, deliver: async () => { invoked = true; return submitted; },
  }));
  assert.equal(invoked, false);
  assert.equal(fixture.store.read((state) => Object.values(state.attempts).length), 0);

  fixture.advance(10001);
  await fixture.step();
  fixture.advance(5000);

  let resultFailed = false;
  const storeResultFailure = {
    ...fixture.store,
    transact(callback) {
      if (resultFailed) throw new Error("Injected result storage failure");

      return fixture.store.transact(callback);
    },
  };

  await assert.rejects(stepEngine(storeResultFailure, inspection, {
    clock: fixture.now, deliver: async () => { resultFailed = true; return submitted; },
  }), { outcome: "unknown" });
  assert.equal(fixture.store.read((state) => Object.values(state.attempts).find((attempt) => attempt.outcome === null)?.coveredCount), 1);
  assert.equal(fixture.store.read((state) => state.messages.receiver.message.repeatStage), 0);
});

test.test("R12: an expired lease fences a result after a forward wall-clock jump", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");
  await assert.rejects(fixture.step({ deliver: async () => {
    fixture.advance(11000);
    return submitted;
  } }), { code: "ENGINE_BUSY", outcome: "unknown" });

  assert.equal(fixture.store.read((state) => state.messages.receiver.message.repeatStage), 0);
  assert.equal(fixture.store.read((state) => Object.values(state.attempts)[0].outcome), null);
});

test.test("R12: a backward wall-clock jump does not extend a hanging invocation's monotonic deadline", async (testContext) => {
  const fixture = await createFixture(testContext, { schedule: { actionDeadlineMs: 100 } });

  await fixture.send("message");

  const startedAt = performance.now();
  const result = await fixture.step({ deadlineMs: 1200, deliver: async () => {
    fixture.advance(-3600000);
    return await new Promise(() => {});
  } });

  assert.ok(performance.now() - startedAt < 1500);
  assert.equal(result.attemptsSettled, 1);
  assert.equal(fixture.store.read((state) => Object.values(state.attempts).find((attempt) => attempt.position === "1").outcome), "uncertain");
});

test.test("R01/R02: an event hint wakes a running engine before its long reconciliation timer", async (testContext) => {
  const fixture = await createFixture(testContext, { schedule: { eventTargetMs: 10, reconcileIntervalMs: 300000 } });
  const notices = [];
  const handle = await startEngine(fixture.store, inspection, { clock: fixture.now, deliver: async (_action, notice) => { notices.push(notice); return submitted; } });

  testContext.after(() => handle.stop());

  await fixture.send("message");

  const waitUntil = Date.now() + 2000;

  while (notices.length === 0 && Date.now() < waitUntil) await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(notices.length, 1);
  await handle.stop();
});

test.test("E05/E07: fresh arrivals and bounded coverage remainder progress before older repeat deadlines", async (testContext) => {
  const fixture = await createFixture(testContext, { engine: { coverageLimit: 2 } });
  const coveredMessageIds = [];
  const deliver = async (_action, notice) => {
    const page = await fixture.call("listInboxMessages", { mailboxId: "receiver", noticeId: notice.noticeId });

    coveredMessageIds.push(page.items.map((item) => item.messageId));
    return submitted;
  };

  await fixture.send("older");
  await fixture.step({ deliver });

  for (let index = 0; index < 5; index += 1) await fixture.send(`fresh-${index}`);
  for (let index = 0; index < 3; index += 1) {
    fixture.advance(5000);
    await fixture.step({ deliver });
  }

  assert.deepEqual(coveredMessageIds, [["older"], ["fresh-0", "fresh-1"], ["fresh-2", "fresh-3"], ["fresh-4"]]);
  assert.equal(fixture.store.read((state) => state.messages.receiver.older.repeatStage), 1);
  assert.equal(fixture.store.read((state) => getRouteEvaluation(state, "receiver", fixture.now()).counts.due), 0);
});

test.test("E09/E10: muting before admission prevents invocation and muting after admission fences progress", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");
  await fixture.call("setNotificationMode", { scope: { kind: "mailbox", mailboxId: "receiver" }, notificationMode: { mode: "muted" } });
  assert.equal((await fixture.step()).attemptsStarted, 0);
  await fixture.call("setNotificationMode", { scope: { kind: "mailbox", mailboxId: "receiver" }, notificationMode: { mode: "active" } });

  let presentedCount = 0;

  await fixture.step({ deliver: async () => {
    await fixture.call("setNotificationMode", { scope: { kind: "mailbox", mailboxId: "receiver" }, notificationMode: { mode: "muted" } });
    presentedCount += 1;
    return submitted;
  } });

  fixture.advance(120000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  assert.equal(presentedCount, 1);
  assert.equal(fixture.store.read((state) => state.messages.receiver.message.repeatStage), 0);
});

test.test("E14: real command side effect before timeout is uncertain and keeps work pending", async (testContext) => {
  const fixture = await createFixture(testContext, { schedule: { actionDeadlineMs: 200 } });
  const sideEffectFilePath = path.join(path.dirname(fixture.context.instanceManifestFilePath), "side-effect");

  await fixture.call("configureRoute", {
    mailboxId: "receiver",
    action: {
      kind: "command", executableFilePath: process.execPath,
      arguments: ["-e", "require('node:fs').writeFileSync(process.argv[1],'effect'); setInterval(()=>{},1000)", sideEffectFilePath],
      workingDirPath: path.dirname(sideEffectFilePath),
    },
  });
  await fixture.send("message");
  await fixture.step({ deliver: undefined });

  assert.equal(fs.readFileSync(sideEffectFilePath, "utf8"), "effect");
  assert.equal(fixture.store.read((state) => Object.values(state.attempts).find((attempt) => attempt.position === "1").outcome), "uncertain");
  assert.equal(fixture.store.read((state) => state.messages.receiver.message.repeatStage), 0);
  assert.ok(fixture.store.read((state) => state.routes.receiver.progress.retryNotBefore));
});

test.test("E15/E19: a removed executable blocks the persisted route without tight retries and repair restores it", async (testContext) => {
  const fixture = await createFixture(testContext);
  const executableFilePath = path.join(path.dirname(fixture.context.instanceManifestFilePath), "delivery-command");

  fs.writeFileSync(executableFilePath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await fixture.call("configureRoute", {
    mailboxId: "receiver",
    action: { kind: "command", executableFilePath, arguments: [], workingDirPath: path.dirname(executableFilePath) },
  });
  await fixture.send("message");
  fs.unlinkSync(executableFilePath);
  await fixture.step({ deliver: undefined });

  assert.equal(fixture.store.read((state) => state.routes.receiver.blocked.code), "ACTION_BLOCKED");
  fixture.advance(3600000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  assert.equal(fixture.store.read((state) => Object.values(state.attempts).length), 1);

  fs.writeFileSync(executableFilePath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await fixture.call("retryNotifications", { mailboxId: "receiver" });
  assert.equal((await fixture.step({ deliver: undefined })).attemptsSettled, 1);
  assert.equal(fixture.store.read((state) => state.routes.receiver.blocked), null);
});

test.test("L16/C16: notice membership survives active rebinding and reopen while pruning preserves identities and block evidence", async (testContext) => {
  const fixture = await createFixture(testContext, { engine: { attemptHistoryCount: 1 } });

  await fixture.send("message");

  let noticeId;

  await fixture.step({ deliver: async (_action, notice) => {
    noticeId = notice.noticeId;
    await fixture.call("configureRoute", {
      mailboxId: "receiver",
      action: {
        kind: "command", executableFilePath: process.execPath,
        arguments: ["-e", "process.stdin.resume(); process.exitCode = 0"],
        workingDirPath: path.dirname(fixture.context.instanceManifestFilePath),
      },
      scheduleOverrides: { minimumIntervalMs: 5000 },
    });

    const activePage = await fixture.call("listInboxMessages", { mailboxId: "receiver", noticeId });

    assert.deepEqual(activePage.items.map((metadata) => metadata.messageId), ["message"]);
    return submitted;
  } });

  const reopenedStore = openStore(fixture.context);

  try {
    const settledPage = await execute("listInboxMessages", { mailboxId: "receiver", noticeId }, reopenedStore);

    assert.deepEqual(settledPage.data.items.map((metadata) => metadata.messageId), ["message"]);
  } finally {
    reopenedStore.close();
  }

  const durableCounts = fixture.store.read((state) => ({ sends: Object.keys(state.sends).length, mutations: Object.keys(state.mutations).length }));

  fixture.advance(5000);
  await fixture.step({ deliver: async () => ({ outcome: "blocked", code: "NEEDS_REPAIR", diagnostic: "Repair endpoint" }) });

  const unavailable = await execute("listInboxMessages", { mailboxId: "receiver", noticeId }, fixture.store);

  assert.equal(unavailable.error.code, "NOTICE_UNAVAILABLE");
  fixture.store.read((state) => {
    assert.equal(Object.keys(state.sends).length, durableCounts.sends);
    assert.equal(Object.keys(state.mutations).length, durableCounts.mutations);
    assert.equal(state.routes.receiver.blocked.code, "NEEDS_REPAIR");
    assert.equal(state.routes.receiver.progress.activeAttemptId, null);
  });
});

test.test("R02: reconciliation finds expired snooze and resumed old items when all event hints are lost", async (testContext) => {
  const fixture = await createFixture(testContext, { schedule: { reconcileIntervalMs: 100, minimumIntervalMs: 100, actionDeadlineMs: 100 } });

  await fixture.send("snoozed");
  await fixture.send("muted", { quiet: true });
  await fixture.send("restored");
  await fixture.send("unread-again");
  await fixture.call("setPlacement", { mailboxId: "receiver", messageIds: ["restored"], placement: "archived" });
  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["unread-again"], readState: "read" });
  await fixture.call("setNotificationMode", {
    scope: { kind: "messages", mailboxId: "receiver", messageIds: ["snoozed"] },
    notificationMode: { mode: "snoozed", until: new Date(fixture.now() + 1000).toISOString() },
  });

  const notices = [];
  const handle = await startEngine({ ...fixture.store, changeSignalFilePath: null }, inspection, {
    clock: fixture.now,
    deliver: async (_action, notice) => { notices.push(notice); return submitted; },
  });

  testContext.after(() => handle.stop());
  fixture.advance(1000);
  await fixture.call("setNotificationMode", {
    scope: { kind: "messages", mailboxId: "receiver", messageIds: ["muted"] }, notificationMode: { mode: "active" },
  });

  await fixture.call("setPlacement", { mailboxId: "receiver", messageIds: ["restored"], placement: "inbox" });
  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["unread-again"], readState: "unread" });

  const waitUntil = Date.now() + 2000;

  while (notices.length === 0 && Date.now() < waitUntil) await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(notices.length, 1);
  assert.equal(notices[0].eligibleCount, 4);
  await handle.stop();
});

test.test("N02/N03/N04/N13/N16/N20: route opt-in and ordinary lifecycle changes gate notification independently", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.call("setRouteEnabled", { mailboxId: "receiver", enabled: false });
  await fixture.send("normal");
  await fixture.send("quiet", { quiet: true });
  assert.equal((await fixture.step()).attemptsStarted, 0);

  await fixture.call("setRouteEnabled", { mailboxId: "receiver", enabled: true });

  let notice;

  await fixture.step({ deliver: async (_action, deliveredNotice) => { notice = deliveredNotice; return submitted; } });
  assert.equal(notice.eligibleCount, 1);
  await fixture.call("setFocus", { mailboxId: "receiver", enabled: true });
  await fixture.call("setFocus", { mailboxId: "receiver", enabled: false });
  assert.equal((await fixture.step()).attemptsStarted, 0);

  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["normal"], readState: "read" });
  await fixture.send("remaining");
  fixture.advance(5000);
  await fixture.step({ deliver: async (_action, deliveredNotice) => {
    const page = await fixture.call("listInboxMessages", { mailboxId: "receiver", noticeId: deliveredNotice.noticeId });

    assert.deepEqual(page.items.map((item) => item.messageId), ["remaining"]);
    await fixture.call("deleteInboxMessages", { mailboxId: "receiver", messageIds: ["remaining"] });
    return submitted;
  } });

  fixture.advance(120000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  assert.equal(fixture.store.read((state) => state.messages.receiver.remaining.deleted), true);
  assert.equal(fixture.store.read((state) => state.messages.receiver.quiet.metadata.readState), "unread");
});

test.test("E23: a long clean stop coalesces overdue generations into one ordinary catch-up notice", async (testContext) => {
  const fixture = await createFixture(testContext);

  for (let index = 0; index < 5; index += 1) await fixture.send(`message-${index}`);

  await fixture.step();
  fixture.advance(86400000);

  let notice;

  const result = await fixture.step({ deliver: async (_action, deliveredNotice) => { notice = deliveredNotice; return submitted; } });

  assert.equal(result.attemptsStarted, 1);
  assert.equal(notice.eligibleCount, 5);
  assert.equal(fixture.store.read((state) => Object.values(state.attempts).length), 2);
  assert.equal(fixture.store.read((state) => state.routes.receiver.recoveryNotBefore), null);
});

test.test("L08/C16: pruning during history pagination reports loss and preserves latest block evidence after repair", async (testContext) => {
  const fixture = await createFixture(testContext, { engine: { attemptHistoryCount: 3 } });

  await fixture.send("message");
  await fixture.step({ deliver: async () => ({ outcome: "blocked", code: "BLOCK_HISTORY", diagnostic: "Retain this repair evidence" }) });

  const blockedAttemptId = fixture.store.read((state) => state.routes.receiver.lastBlockEvidence.attemptId);

  await fixture.call("retryNotifications", { mailboxId: "receiver" });
  fixture.advance(5000);
  await fixture.step();
  fixture.advance(30000);
  await fixture.step();

  const firstPage = fixture.store.read((state) => listNotificationAttempts(state, { mailboxId: "receiver", limit: 1 }, fixture.now()));

  assert.ok(firstPage.nextCursor);
  await fixture.call("setInstanceSettings", { settings: { engine: { attemptHistoryCount: 1 } } });
  fixture.advance(60000);
  await fixture.step();

  const continuedPage = fixture.store.read((state) => listNotificationAttempts(state, { mailboxId: "receiver", cursor: firstPage.nextCursor }, fixture.now()));

  assert.equal(continuedPage.historyTruncated, true);
  assert.equal(continuedPage.nextCursor, null);
  assert.equal(continuedPage.items.length, 0);
  assert.equal(fixture.store.read((state) => state.attempts[blockedAttemptId]), undefined);
  const retainedBlockEvidence = structuredClone(fixture.store.read((state) => state.routes.receiver.lastBlockEvidence));

  assert.equal(retainedBlockEvidence.code, "BLOCK_HISTORY");
  assert.equal(fixture.store.read((state) => state.routes.receiver.blocked), null);

  for (const operation of ["getRoute", "getNotificationStatus"]) {
    const result = await execute(operation, { mailboxId: "receiver" }, fixture.store, { clock: fixture.now });
    const schema = getSchema({ operation }).operations[operation].result;

    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.deepEqual(result.data.route.lastBlockEvidence, retainedBlockEvidence);
    assert.equal(result.data.route.blocked, null);
    validateSchema(result.data.route, operationSchemas.getRoute[1].properties.route);
    validateSchema(result, schema);

    const malformedResult = structuredClone(result);

    malformedResult.data.route.lastBlockEvidence.position = "-1";
    assert.throws(() => validateSchema(malformedResult.data.route, operationSchemas.getRoute[1].properties.route), { code: "INVALID_INPUT" });
    assert.throws(() => validateSchema(malformedResult, schema), { code: "INVALID_INPUT" });

    const earlierResult = structuredClone(result);

    delete earlierResult.data.route.lastBlockEvidence;
    validateSchema(earlierResult.data.route, operationSchemas.getRoute[1].properties.route);
    validateSchema(earlierResult, schema);
  }
});


test.test("R14: graceful stop waits for a bounded active action and preserves uncertain work", async (testContext) => {
  const fixture = await createFixture(testContext, { schedule: { actionDeadlineMs: 100 } });

  await fixture.send("message");

  let invoked = false;

  const handle = await startEngine(fixture.store, inspection, {
    clock: fixture.now,
    deliver: async () => { invoked = true; return await new Promise(() => {}); },
  });

  testContext.after(() => handle.stop());

  const waitUntil = Date.now() + 2000;

  while (!invoked && Date.now() < waitUntil) await new Promise((resolve) => setTimeout(resolve, 5));

  assert.equal(invoked, true);

  const stopStartedAt = performance.now();
  const stopped = await handle.stop();

  assert.ok(performance.now() - stopStartedAt < 1500);
  assert.equal(stopped.engineObservation.status, "stopped");
  assert.equal(stopped.reason, "requested");
  assert.equal(fixture.store.read((state) => Object.values(state.attempts).find((attempt) => attempt.position === "1").outcome), "uncertain");
  assert.equal(fixture.store.read((state) => state.messages.receiver.message.repeatStage), 0);
  assert.equal(fixture.store.read((state) => state.messages.receiver.message.metadata.readState), "unread");
});


test.test("E21: editing an action deadline during invocation changes only later admissions", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("message");
  await fixture.step({ deliver: async () => {
    const admitted = fixture.store.read((state) => Object.values(state.attempts)[0]);

    assert.equal(Date.parse(admitted.deadlineAt) - Date.parse(admitted.admittedAt), 30000);
    await fixture.call("setInstanceSettings", { settings: { schedule: { actionDeadlineMs: 100 } } });

    assert.equal(fixture.store.read((state) => state.attempts[admitted.attemptId].deadlineAt), admitted.deadlineAt);
    return submitted;
  } });

  fixture.advance(30000);
  await fixture.step();

  const attempt = fixture.store.read((state) => Object.values(state.attempts).find((candidate) => candidate.position === "2"));

  assert.equal(Date.parse(attempt.deadlineAt) - Date.parse(attempt.admittedAt), 100);
});
