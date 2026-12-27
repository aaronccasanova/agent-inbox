import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as test from "node:test";

import { createFixture, runProcessWorker } from "../../../tests/helpers.mjs";
import { execute } from "../src/index.mjs";
import { getSchema, normalizeInput, validateSchema } from "../src/schema.mjs";
import { openStore } from "../src/storage.mjs";

const inspection = { inspectionExecutableFilePath: process.execPath, maxAttempts: 1 };

for (const optIn of [false, true]) {
  test.test(`Lost acknowledgement, reminder, and new unread generation with effect IDs ${optIn ? "enabled" : "omitted"}`, async (testContext) => {
    const fixture = await createEffectFixture(testContext, optIn ? { includeEffectId: true } : {});

    await fixture.step();
    fixture.advance(5000);
    await fixture.step();
    fixture.advance(30000);
    await fixture.step();
    await fixture.rearm();
    fixture.advance(5000);
    await fixture.step();

    const notices = fixture.readNotices();
    const history = await fixture.call("listNotificationAttempts", { mailboxId: "receiver" });

    validateSchema(history, getSchema({ operation: "listNotificationAttempts" }).operations.listNotificationAttempts.result.properties.data);
    assert.equal(new Set(notices.map((notice) => notice.noticeId)).size, 4);
    assert.equal((await fixture.call("getRoute", { mailboxId: "receiver" })).route.includeEffectId, optIn);
    assert.deepEqual(history.items.map((attempt) => attempt.attemptId), notices.map((notice) => notice.noticeId));
    assert.deepEqual(history.items.map((attempt) => attempt.outcome), ["uncertain", "submitted", "submitted", "submitted"]);
    assert.equal((await fixture.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 1);
    assert.equal(fixture.countEffects(), optIn ? 3 : 4);

    for (const [index, notice] of notices.entries()) {
      assert.ok(notice.inspectionCommand.arguments.includes(notice.noticeId));
      assert.equal(Object.hasOwn(notice, "effectId"), optIn);
      assert.equal(Object.hasOwn(history.items[index], "effectId"), optIn);
      assert.equal(history.items[index].effectId, notice.effectId);
    }

    if (!optIn) return;

    assert.equal(notices[0].effectId, notices[1].effectId);
    assert.equal(new Set(notices.map((notice) => notice.effectId)).size, 3);
  });
}

test.test("An interrupted command retains its effect through takeover and history pruning", async (testContext) => {
  const fixture = await createEffectFixture(testContext, { includeEffectId: true }, { engine: { attemptHistoryCount: 1 } });
  const crashed = await runProcessWorker({
    operation: "stepEngine", context: fixture.context, input: inspection, now: fixture.clock(), random: 1, crashPoint: "afterInvocation",
  });

  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  const status = await fixture.call("getNotificationStatus", { mailboxId: "receiver" });
  assert.ok(status.activeAttempt.effectId);
  assert.equal(status.activeAttempt.effectId, fixture.readNotices()[0].effectId);
  fixture.advance(11000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  assert.equal((await fixture.history())[0].code, "OWNER_ABANDONED");
  fixture.advance(5000);
  await fixture.step({ deliver: () => ({ outcome: "temporaryFailure" }) });
  assert.equal((await fixture.history())[0].effectId, status.activeAttempt.effectId);
  fixture.advance(15000);
  await fixture.step();

  const history = await fixture.history();

  assert.equal(history.length, 1);
  assert.equal(history[0].outcome, "submitted");
  assert.equal(history[0].effectId, status.activeAttempt.effectId);
  assert.notEqual(history[0].attemptId, status.activeAttempt.attemptId);
  assert.equal(fixture.countEffects(), 1);
});

test.test("Changed coverage starts a new effect and a former batch cannot resume its old key", async (testContext) => {
  const fixture = await createEffectFixture(testContext, { includeEffectId: true });

  await fixture.step();
  await fixture.send("B");
  fixture.advance(5000);
  await fixture.step({ deliver: () => ({ outcome: "uncertain" }) });
  await fixture.call("setReadState", { requestId: "read-B", mailboxId: "receiver", messageIds: ["B"], readState: "read" });
  fixture.advance(15000);
  await fixture.step();

  const history = await fixture.history();
  const memberships = [];

  for (const attempt of history) {
    const page = await fixture.call("listInboxMessages", { mailboxId: "receiver", noticeId: attempt.attemptId });
    memberships.push(page.items.map((item) => item.messageId));
  }

  assert.deepEqual(memberships, [["A"], ["A", "B"], ["A"]]);
  assert.equal(new Set(history.map((attempt) => attempt.effectId)).size, 3);
});

for (const edit of ["pause", "timing", "replace", "replaceAndRestore", "optOutAndBack", "rearm", "focus", "staleSuccess"]) {
  test.test(`An in-flight edit fences effect reuse according to intent (${edit})`, async (testContext) => {
    const fixture = await createEffectFixture(testContext, { includeEffectId: true });

    await fixture.step({ deliver: async () => {
      if (edit === "pause" || edit === "staleSuccess") {
        for (const enabled of [false, true]) {
          await fixture.call("setRouteEnabled", { requestId: `enabled-${enabled}`, mailboxId: "receiver", enabled });
        }
      }

      if (edit === "timing") await fixture.configure("timing", { scheduleOverrides: { minimumIntervalMs: 10000 } });
      if (edit === "replace" || edit === "replaceAndRestore") {
        await fixture.configure("replace", { action: { ...fixture.action, environment: { TARGET: "other" } } });
      }
      if (edit === "optOutAndBack") await fixture.configure("opt-out", { includeEffectId: false });
      if (edit === "replaceAndRestore" || edit === "optOutAndBack") await fixture.configure("restore", {});
      if (edit === "rearm") await fixture.rearm();
      if (edit === "focus") {
        for (const enabled of [true, false]) {
          await fixture.call("setFocus", { requestId: `focus-${enabled}`, mailboxId: "receiver", enabled });
        }
      }

      return { outcome: edit === "staleSuccess" ? "submitted" : "uncertain" };
    } });
    fixture.advance(10000);
    await fixture.step({ deliver: () => ({ outcome: "submitted" }) });

    const history = await fixture.history();

    assert.equal(history.length, 2);
    assert.ok(history[0].effectId && history[1].effectId);
    assert.equal(history[0].effectId === history[1].effectId, edit === "pause" || edit === "timing");
  });
}

test.test("A successful repeat starts another effect even at the capped repeat stage", async (testContext) => {
  const fixture = await createEffectFixture(testContext, { includeEffectId: true, scheduleOverrides: { repeatDelaysMs: [5000] } });

  for (let index = 0; index < 3; index += 1) {
    await fixture.step({ deliver: () => ({ outcome: "submitted" }) });
    fixture.advance(5000);
  }

  assert.equal(new Set((await fixture.history()).map((attempt) => attempt.effectId)).size, 3);
});

test.test("A hold still requires resolution and a canceled retry preserves the batch key", async (testContext) => {
  const fixture = await createEffectFixture(testContext, { includeEffectId: true, uncertainOutcomePolicy: "hold" });

  await fixture.step();
  fixture.advance(3600000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  const route = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;

  await fixture.call("resolveNotificationHold", {
    mailboxId: "receiver", requestId: "resolve", expectedRevision: route.revision,
    attemptId: route.uncertainHold.attemptId, routeRevision: route.uncertainHold.routeRevision,
  });
  await fixture.step({ deliver: () => ({ outcome: "canceledBeforeInvocation" }) });
  fixture.advance(5000);
  await fixture.step();

  const history = await fixture.history();

  assert.deepEqual(history.map((attempt) => attempt.outcome), ["uncertain", "canceledBeforeInvocation", "submitted"]);
  assert.equal(new Set(history.map((attempt) => attempt.effectId)).size, 1);
  assert.equal(fixture.countEffects(), 1);
});

test.test("Repairing a blocked retry keeps the key of an earlier uncertain effect", async (testContext) => {
  const fixture = await createEffectFixture(testContext, { includeEffectId: true });

  await fixture.step();
  fixture.advance(5000);
  await fixture.step({ deliver: () => ({ outcome: "blocked", code: "ACTION_BLOCKED" }) });
  fixture.advance(5000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  await fixture.call("retryNotifications", { requestId: "repaired", mailboxId: "receiver" });
  await fixture.step();

  const history = await fixture.history();

  assert.deepEqual(history.map((attempt) => attempt.outcome), ["uncertain", "blocked", "submitted"]);
  assert.equal(new Set(history.map((attempt) => attempt.effectId)).size, 1);
  assert.equal(fixture.countEffects(), 1);
});

for (const boundary of ["interveningAdmission", "recoveryGeneration"]) {
  test.test(`A stale effect source cannot continue a retry (${boundary})`, async (testContext) => {
    const fixture = await createEffectFixture(testContext, { includeEffectId: true });

    await fixture.step();
    const store = openStore(fixture.context);

    try {
      // Simulate a writer that did not maintain the pointer or a new recovery identity.
      store.transact((state) => {
        if (boundary === "interveningAdmission") state.mailboxes.receiver.attemptPosition = "2";
        else state.instance.recoveryGeneration = "replacement";
      });
    } finally {
      store.close();
    }

    fixture.advance(5000);
    await fixture.step();
    assert.equal(fixture.countEffects(), 2);
  });
}

test.test("Omitted and explicit route defaults replay the same receipt", async (testContext) => {
  const fixture = await createEffectFixture(testContext, {});
  const input = { requestId: "configure", mailboxId: "receiver", action: fixture.action };
  const explicit = { ...input, includeEffectId: false, uncertainOutcomePolicy: "retry" };
  const replay = await execute("configureRoute", explicit, fixture.context);
  const { route } = await fixture.call("getRoute", { mailboxId: "receiver" });

  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.deepEqual(normalizeInput("configureRoute", input), normalizeInput("configureRoute", explicit));
  assert.equal(route.includeEffectId, false);
  assert.equal(route.uncertainOutcomePolicy, "retry");
  assert.equal(route.uncertainHold, null);

  for (const override of [{ includeEffectId: true }, { uncertainOutcomePolicy: "hold" }]) {
    const conflict = await execute("configureRoute", { ...input, ...override }, fixture.context);

    assert.equal(conflict.error.code, "INTENT_CONFLICT");
  }

  assert.equal((await execute("configureRoute", { ...input, includeEffectId: "yes" }, fixture.context)).error.code, "INVALID_INPUT");
});

async function createEffectFixture(testContext, routeOptions, settings) {
  const fixture = await createFixture(testContext, settings);
  const noticesFilePath = path.join(fixture.directoryPath, "notices.jsonl");
  let now = Date.parse("2030-01-01T00:00:00Z");
  const clock = () => now;
  const call = async (operation, input, options) => {
    const result = await fixture.call(operation, input, { clock, random: () => 1, ...options });

    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  };
  const action = {
    kind: "command", executableFilePath: process.execPath, workingDirPath: fixture.directoryPath,
    arguments: ["--input-type=module", "--eval", `
      import * as fs from "node:fs";

      let input = "";
      for await (const chunk of process.stdin.setEncoding("utf8")) input += chunk;

      const notice = JSON.parse(input);
      const first = !fs.existsSync("notices.jsonl");

      fs.appendFileSync("notices.jsonl", JSON.stringify(notice) + "\\n", { flush: true });
      try {
        fs.writeFileSync("effect-" + (notice.effectId ?? notice.noticeId), notice.noticeId, { flag: "wx", flush: true });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }

      process.stdout.write(JSON.stringify({ version: 1, outcome: first ? "uncertain" : "submitted" }));
    `],
  };
  const configure = (requestId, overrides) => call("configureRoute", { requestId, mailboxId: "receiver", action, ...routeOptions, ...overrides });
  const send = (messageId) => call("sendMessage", { messageId, senderMailboxId: "receiver", recipientAddresses: [{ instanceId: "test-instance", mailboxId: "receiver" }], body: messageId });

  await call("createMailbox", { mailboxId: "receiver" });
  await configure("configure");
  await call("setRouteEnabled", { requestId: "enable", mailboxId: "receiver", enabled: true });
  await send("A");

  return {
    context: fixture.context, action, call, clock, configure, send,
    advance(milliseconds) { now += milliseconds; },
    step: (options) => call("stepEngine", inspection, options),
    history: async () => (await call("listNotificationAttempts", { mailboxId: "receiver" })).items,
    readNotices: () => fs.readFileSync(noticesFilePath, "utf8").trim().split("\n").map(JSON.parse),
    countEffects: () => fs.readdirSync(fixture.directoryPath).filter((fileName) => fileName.startsWith("effect-")).length,
    async rearm() {
      for (const readState of ["read", "unread"]) {
        await call("setReadState", { requestId: `A-${readState}`, mailboxId: "receiver", messageIds: ["A"], readState });
      }
    },
  };
}
