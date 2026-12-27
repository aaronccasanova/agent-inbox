import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as test from "node:test";

import { cliFilePath, createFixture, runProcessWorker } from "../../../tests/helpers.mjs";
import { execute } from "../src/index.mjs";
import { getSchema, validateSchema } from "../src/schema.mjs";

const inspection = { inspectionExecutableFilePath: process.execPath, maxAttempts: 1 };

for (const addLaterMessage of [false, true]) {
  test.test(`Issue 10: default retry preserves distinct notices with later arrival ${addLaterMessage}`, async (testContext) => {
    const fixture = await createNotificationFixture(testContext);

    await fixture.send("A");
    await fixture.step();

    const firstStatus = await fixture.call("getNotificationStatus", { mailboxId: "receiver", messageIds: ["A"] });

    assert.equal(firstStatus.route.uncertainOutcomePolicy, "retry");
    assert.equal(firstStatus.route.uncertainHold, null);
    assert.equal(firstStatus.messages[0].repeatStage, 0);
    if (addLaterMessage) await fixture.send("B");
    fixture.advance(6000);
    await fixture.step();

    const notices = fixture.readNotices();

    assert.equal(notices.length, 2);
    assert.notEqual(notices[0].noticeId, notices[1].noticeId);
    assert.deepEqual(await fixture.getMemberships(), [["A"], addLaterMessage ? ["A", "B"] : ["A"]]);
    assert.equal((await fixture.call("listInboxMessages", { mailboxId: "receiver" })).items.length, addLaterMessage ? 2 : 1);
  });
}

test.test("Issue 10: hold survives reopen, admits B, and resolves against current unread controls", async (testContext) => {
  const fixture = await createNotificationFixture(testContext, "hold");

  await fixture.send("A");
  await fixture.step();

  const status = await fixture.call("getNotificationStatus", { mailboxId: "receiver", messageIds: ["A"] });
  const held = status.route.uncertainHold;

  assert.equal(held.code, "ACK_LOST");
  assert.equal(held.routeRevision, status.route.revision);
  assert.equal(status.messages[0].repeatStage, 0);
  assert.ok(status.gateReasons.includes("uncertainHold"));
  assert.ok(status.messages[0].gateReasons.includes("uncertainHold"));
  assert.equal(status.nextEvaluationAt, null);
  validateSchema(status, getSchema({ operation: "getNotificationStatus" }).operations.getNotificationStatus.result.properties.data);

  await fixture.send("B");
  fixture.advance(3600000);

  for (let stepNumber = 0; stepNumber < 3; stepNumber += 1) {
    const step = await fixture.step();
    assert.equal(step.attemptsStarted, 0);
    assert.equal(step.nextEvaluationAt, null);
  }

  assert.equal(fixture.readNotices().length, 1);
  assert.equal((await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "B" })).body, "B");
  assert.equal((await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "A" })).metadata.readState, "unread");
  await fixture.call("setReadState", { requestId: "read-A", mailboxId: "receiver", messageIds: ["A"], readState: "read" });
  await fixture.call("setFocus", { requestId: "focus", mailboxId: "receiver", enabled: true });
  await fixture.call("setNotificationMode", { requestId: "mute-B", scope: { kind: "messages", mailboxId: "receiver", messageIds: ["B"] }, notificationMode: { mode: "muted" } });

  const resolution = fixture.buildResolution(status.route, "resolve");
  const resolved = await fixture.call("resolveNotificationHold", resolution);

  assert.equal(resolved.changed, true);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  assert.equal((await fixture.call("getRoute", { mailboxId: "receiver" })).route.uncertainHold, null);
  await fixture.call("setFocus", { requestId: "unfocus", mailboxId: "receiver", enabled: false });
  assert.equal((await fixture.step()).attemptsStarted, 0);
  await fixture.call("setNotificationMode", { requestId: "resume-B", scope: { kind: "messages", mailboxId: "receiver", messageIds: ["B"] }, notificationMode: { mode: "active" } });
  await fixture.step();
  assert.deepEqual(await fixture.getMemberships(), [["A"], ["B"]]);
  assert.equal((await fixture.call("listNotificationAttempts", { mailboxId: "receiver" })).items[0].outcome, "uncertain");

  const replayed = await execute("resolveNotificationHold", resolution, fixture.context);

  assert.equal(replayed.ok, true);
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.data, resolved);
});

test.test("Issue 10: hold release preserves cooldown and fences attempts, original revision, and current revision", async (testContext) => {
  const fixture = await createNotificationFixture(testContext, "hold");

  await fixture.send("A");
  await fixture.step();

  const originalRoute = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;
  const originalResolution = fixture.buildResolution(originalRoute, "resolve-original");

  for (const field of ["expectedRevision", "routeRevision", "attemptId"]) {
    const input = { ...originalResolution, requestId: `missing-${field}` };
    delete input[field];
    assert.equal((await execute("resolveNotificationHold", input, fixture.context)).error.code, "INVALID_INPUT");
  }

  for (const field of ["routeRevision", "attemptId"]) {
    const input = { ...originalResolution, requestId: `wrong-${field}`, [field]: field === "routeRevision" ? "999" : "wrong-attempt" };
    assert.equal((await execute("resolveNotificationHold", input, fixture.context)).error.code, "NOTIFICATION_HOLD_CONFLICT");
  }

  await fixture.call("setRouteEnabled", { requestId: "disable", mailboxId: "receiver", enabled: false });
  await fixture.call("setRouteEnabled", { requestId: "enable-again", mailboxId: "receiver", enabled: true });
  await fixture.call("retryNotifications", { requestId: "retry", mailboxId: "receiver" });
  await fixture.call("configureRoute", { requestId: "replace", mailboxId: "receiver", action: fixture.action });

  const replacementRoute = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;

  assert.equal(replacementRoute.uncertainOutcomePolicy, "retry");
  assert.deepEqual(replacementRoute.uncertainHold, originalRoute.uncertainHold);
  assert.deepEqual(replacementRoute.progress, originalRoute.progress);
  assert.equal((await execute("resolveNotificationHold", originalResolution, fixture.context)).error.code, "REVISION_CONFLICT");
  await fixture.call("resolveNotificationHold", fixture.buildResolution(replacementRoute, "resolve-current"));

  const resolvedRoute = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;

  assert.equal(resolvedRoute.uncertainHold, null);
  assert.deepEqual(resolvedRoute.progress, originalRoute.progress);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  fixture.advance(6000);
  assert.equal((await fixture.step()).attemptsStarted, 1);
});

test.test("Issue 10: actual SIGKILL after append and before settlement recovers a durable hold", async (testContext) => {
  const fixture = await createNotificationFixture(testContext, "hold");

  await fixture.send("A");

  const request = { operation: "stepEngine", context: fixture.context, input: inspection, random: 1, now: fixture.clock() };
  const crashed = await runProcessWorker({ ...request, crashPoint: "afterInvocation" });

  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  assert.equal(fixture.readNotices().length, 1);
  assert.equal((await fixture.call("listNotificationAttempts", { mailboxId: "receiver" })).items[0].outcome, null);
  await fixture.send("B");
  fixture.advance(11000);

  assert.equal((await fixture.step()).attemptsStarted, 0);

  const route = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;

  assert.equal(route.uncertainHold.code, "OWNER_ABANDONED");
  assert.equal(route.uncertainHold.attemptId, fixture.readNotices()[0].noticeId);
  fixture.advance(3600000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  assert.equal(fixture.readNotices().length, 1);
  assert.equal((await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "B" })).body, "B");
  await fixture.call("resolveNotificationHold", fixture.buildResolution(route, "resolve-recovered"));
  await fixture.step();
  assert.deepEqual(await fixture.getMemberships(), [["A"], ["A", "B"]]);
});

for (const recoverAbandoned of [false, true]) {
  test.test(`Issue 10: obsolete uncertain attempt cannot hold replacement route, recovery ${recoverAbandoned}`, async (testContext) => {
    const fixture = await createNotificationFixture(testContext, "hold");

    await fixture.send("A");

    const replaceRoute = () => fixture.call("configureRoute", {
      requestId: "replacement", mailboxId: "receiver", uncertainOutcomePolicy: "hold",
      action: { ...fixture.action, environment: { REVISION: "replacement" } },
    });

    if (recoverAbandoned) {
      const crashed = await runProcessWorker({ operation: "stepEngine", context: fixture.context, input: inspection, now: fixture.clock(), crashPoint: "afterInvocation" });
      assert.equal(crashed.signal, "SIGKILL");
      await replaceRoute();
      fixture.advance(11000);
      await fixture.step();
    } else {
      await fixture.step({ deliver: async () => { await replaceRoute(); return { outcome: "uncertain", code: "OLD_ROUTE" }; } });
    }

    const route = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;
    const attempt = (await fixture.call("listNotificationAttempts", { mailboxId: "receiver" })).items[0];

    assert.equal(route.uncertainHold, null);
    assert.equal(route.progress.activeAttemptId, null);
    assert.equal(attempt.outcome, "uncertain");
    assert.equal(attempt.staleResult, true);
  });
}

test.test("Issue 10: temporary failure stays retryable and old successful resolution cannot release a later hold", async (testContext) => {
  const fixture = await createNotificationFixture(testContext, "hold");

  await fixture.send("A");
  await fixture.step({ deliver: async () => ({ outcome: "temporaryFailure" }) });
  assert.equal((await fixture.call("getRoute", { mailboxId: "receiver" })).route.uncertainHold, null);
  fixture.advance(6000);
  await fixture.step({ deliver: async () => ({ outcome: "uncertain" }) });

  const route = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;
  const resolution = fixture.buildResolution(route, "resolve-first");

  await fixture.call("resolveNotificationHold", resolution);
  fixture.advance(16000);
  await fixture.step({ deliver: async () => ({ outcome: "uncertain", code: "SECOND" }) });

  const secondHold = (await fixture.call("getRoute", { mailboxId: "receiver" })).route.uncertainHold;
  const replayed = await execute("resolveNotificationHold", resolution, fixture.context);

  assert.equal(replayed.replayed, true);
  assert.notEqual(secondHold.attemptId, route.uncertainHold.attemptId);
  assert.deepEqual((await fixture.call("getRoute", { mailboxId: "receiver" })).route.uncertainHold, secondHold);
});

test.test("Issue 10: CLI flags resolve a hold and JSON/API replay returns the same mutation receipt", async (testContext) => {
  const fixture = await createNotificationFixture(testContext, "hold");

  await fixture.send("A");
  await fixture.step();

  const route = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;
  const resolution = fixture.buildResolution(route, "resolve-cli");
  const execution = childProcess.spawnSync(process.execPath, [
    cliFilePath, "notification", "hold", "resolve", "--instance", fixture.context.instanceManifestFilePath,
    "--mailbox", "receiver", "--request-id", resolution.requestId, "--attempt-id", resolution.attemptId,
    "--route-revision", resolution.routeRevision, "--expected-revision", resolution.expectedRevision,
  ], { encoding: "utf8" });
  const result = JSON.parse(execution.stdout);

  assert.equal(execution.status, 0, execution.stdout || execution.stderr);
  assert.equal(result.operation, "resolveNotificationHold");
  validateSchema(result, getSchema({ operation: "resolveNotificationHold" }).operations.resolveNotificationHold.result);
  const replayed = await execute("resolveNotificationHold", resolution, fixture.context);
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.data, result.data);

  const jsonExecution = childProcess.spawnSync(process.execPath, [cliFilePath, "notification", "hold", "resolve", "--instance", fixture.context.instanceManifestFilePath, "--input", "-"], { encoding: "utf8", input: JSON.stringify(resolution) });
  assert.equal(jsonExecution.status, 0, jsonExecution.stdout || jsonExecution.stderr);
  assert.deepEqual(JSON.parse(jsonExecution.stdout), replayed);
});

test.test("Issue 10: retained cause and membership survive a one-attempt history limit", async (testContext) => {
  const fixture = await createNotificationFixture(testContext, "hold", { settings: { engine: { attemptHistoryCount: 1 } } });

  await fixture.send("A");
  await fixture.step({ deliver: async () => ({ outcome: "submitted" }) });
  fixture.advance(30000);
  await fixture.step();

  const route = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;
  const history = await fixture.call("listNotificationAttempts", { mailboxId: "receiver" });

  assert.equal(history.items.length, 1);
  assert.equal(history.historyTruncated, true);
  assert.equal(history.items[0].attemptId, route.uncertainHold.attemptId);
  assert.deepEqual((await fixture.call("listInboxMessages", { mailboxId: "receiver", noticeId: route.uncertainHold.attemptId })).items.map((item) => item.messageId), ["A"]);
  fixture.advance(3600000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  assert.deepEqual((await fixture.call("getRoute", { mailboxId: "receiver" })).route.uncertainHold, route.uncertainHold);
});

test.test("Issue 10: lost resolution response replays its receipt without clearing a later hold", async (testContext) => {
  const fixture = await createNotificationFixture(testContext, "hold");

  await fixture.send("A");
  await fixture.step();

  const route = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;
  const resolution = fixture.buildResolution(route, "resolve-lost-response");
  const lost = await execute("resolveNotificationHold", resolution, fixture.context, {
    fault(phase) { if (phase === "afterMutationCommit") throw new Error("Lost response"); },
  });

  assert.equal(lost.ok, false);
  assert.equal(lost.error.outcome, "unknown");
  const mutation = await fixture.call("getMutationStatus", { requestId: resolution.requestId });
  assert.equal(mutation.found, true);
  fixture.advance(6000);
  await fixture.step({ deliver: async () => ({ outcome: "uncertain" }) });
  const laterHold = (await fixture.call("getRoute", { mailboxId: "receiver" })).route.uncertainHold;
  const replayed = await execute("resolveNotificationHold", resolution, fixture.context);
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.data, mutation.receipt);
  assert.deepEqual((await fixture.call("getRoute", { mailboxId: "receiver" })).route.uncertainHold, laterHold);
});

for (const disableTiming of ["beforeSettlement", "afterSettlement", "never"]) {
  test.test(`PR 11: real flushed command retains its hold when disabled ${disableTiming}`, async (testContext) => {
    const fixture = await createNotificationFixture(testContext, "hold", { disableDuringCommand: disableTiming === "beforeSettlement" });

    await fixture.send("A");
    await fixture.step();

    const attempt = (await fixture.call("listNotificationAttempts", { mailboxId: "receiver" })).items[0];

    assert.equal(attempt.outcome, "uncertain");
    assert.equal(attempt.code, "ACK_LOST");
    assert.equal(attempt.staleResult, disableTiming === "beforeSettlement");
    assert.equal((await fixture.call("getRoute", { mailboxId: "receiver" })).route.enabled, disableTiming !== "beforeSettlement");

    if (disableTiming === "afterSettlement") await fixture.call("setRouteEnabled", { requestId: "disable-after", mailboxId: "receiver", enabled: false });
    if (disableTiming !== "never") await fixture.call("setRouteEnabled", { requestId: "enable-after", mailboxId: "receiver", enabled: true });

    const route = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;

    assert.ok(route.uncertainHold, "Disabling the same command must not bypass its hold");
    assert.equal(route.uncertainHold.attemptId, attempt.attemptId);
    assert.equal(route.uncertainHold.routeRevision, attempt.routeRevision);
    assert.equal(route.progress.consecutiveFailures, disableTiming === "beforeSettlement" ? 0 : 1);
    assert.equal(route.progress.retryNotBefore === null, disableTiming === "beforeSettlement");
    await fixture.send("B");
    fixture.advance(60000);
    const blockedStep = await fixture.step();
    assert.equal(blockedStep.attemptsStarted, 0);
    assert.equal(blockedStep.nextEvaluationAt, null);
    assert.equal(fixture.readNotices().length, 1);
    const status = await fixture.call("getNotificationStatus", { mailboxId: "receiver", messageIds: ["A", "B"] });
    assert.equal(status.counts.unreadInbox, 2);
    assert.deepEqual(status.messages.map((message) => [message.readState, message.repeatStage]), [["unread", 0], ["unread", 0]]);

    if (disableTiming === "beforeSettlement") {
      const staleResolution = { ...fixture.buildResolution(route, "stale-pause"), expectedRevision: attempt.routeRevision };
      const result = await execute("resolveNotificationHold", staleResolution, fixture.context);

      assert.equal(result.error.code, "REVISION_CONFLICT");
    }

    await fixture.call("resolveNotificationHold", fixture.buildResolution(route, "resolve-paused"));
    await fixture.step();
    assert.deepEqual(await fixture.getMemberships(), [["A"], ["A", "B"]]);
  });
}

test.test("PR 11: SIGKILL after a flushed command disables itself still recovers a hold", async (testContext) => {
  const fixture = await createNotificationFixture(testContext, "hold", { disableDuringCommand: true });

  await fixture.send("A");
  const crashed = await runProcessWorker({ operation: "stepEngine", context: fixture.context, input: inspection, random: 1, now: fixture.clock(), crashPoint: "afterInvocation" });
  assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
  assert.equal(fixture.readNotices().length, 1);
  assert.equal((await fixture.call("getRoute", { mailboxId: "receiver" })).route.enabled, false);
  await fixture.send("B");
  fixture.advance(11000);
  assert.equal((await fixture.step()).attemptsStarted, 0);

  const attempt = (await fixture.call("listNotificationAttempts", { mailboxId: "receiver" })).items[0];
  const recoveredRoute = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;

  assert.equal(attempt.outcome, "uncertain");
  assert.equal(attempt.staleResult, true);
  assert.ok(recoveredRoute.uncertainHold, "Takeover must preserve uncertainty across a pause");
  assert.equal(recoveredRoute.uncertainHold.code, "OWNER_ABANDONED");
  assert.equal(recoveredRoute.uncertainHold.routeRevision, attempt.routeRevision);
  assert.equal(recoveredRoute.progress.retryNotBefore, null);
  await fixture.call("setRouteEnabled", { requestId: "enable-recovered", mailboxId: "receiver", enabled: true });
  fixture.advance(60000);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  assert.equal(fixture.readNotices().length, 1);
  assert.equal((await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "B" })).body, "B");
  const currentRoute = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;
  await fixture.call("resolveNotificationHold", fixture.buildResolution(currentRoute, "resolve-paused-recovery"));
  await fixture.step();
  assert.deepEqual(await fixture.getMemberships(), [["A"], ["A", "B"]]);
});

test.test("PR 11: a stale submission after a pause cannot advance repeat progress", async (testContext) => {
  const fixture = await createNotificationFixture(testContext, "hold");

  await fixture.send("A");
  await fixture.step({ deliver: async () => {
    await fixture.call("setRouteEnabled", { requestId: "pause-submission", mailboxId: "receiver", enabled: false });
    return { outcome: "submitted" };
  } });

  const status = await fixture.call("getNotificationStatus", { mailboxId: "receiver", messageIds: ["A"] });

  assert.equal(status.route.uncertainHold, null);
  assert.equal(status.route.progress.activeAttemptId, null);
  assert.equal(status.messages[0].repeatStage, 0);
  await fixture.call("setRouteEnabled", { requestId: "resume-submission", mailboxId: "receiver", enabled: true });
  fixture.advance(6000);
  assert.equal((await fixture.step({ deliver: async () => ({ outcome: "submitted" }) })).attemptsStarted, 1);
});

for (const recoverAbandoned of [false, true]) {
  for (const edit of ["toggle", "timing", "holdToRetry", "retryToHold", "replaceAndRestore"]) {
    test.test(`PR 11: active ${edit} preserves admission policy and action identity, recovery ${recoverAbandoned}`, async (testContext) => {
      const admissionPolicy = edit === "retryToHold" ? "retry" : "hold";
      const fixture = await createNotificationFixture(testContext, admissionPolicy);
      const applyEdit = async () => {
        if (edit === "toggle") {
          await fixture.call("setRouteEnabled", { requestId: "pause-active", mailboxId: "receiver", enabled: false });
          await fixture.call("setRouteEnabled", { requestId: "resume-active", mailboxId: "receiver", enabled: true });
          return;
        }

        if (edit === "replaceAndRestore") {
          await fixture.call("configureRoute", { requestId: "replace-command", mailboxId: "receiver", action: { ...fixture.action, environment: { REPLACEMENT: "true" } }, uncertainOutcomePolicy: "hold" });
        }

        await fixture.call("configureRoute", {
          requestId: "edit-active", mailboxId: "receiver", action: fixture.action,
          uncertainOutcomePolicy: edit === "holdToRetry" ? "retry" : "hold",
          ...(edit === "timing" ? { scheduleOverrides: { minimumIntervalMs: 10000 } } : {}),
        });
      };

      await fixture.send("A");
      if (recoverAbandoned) {
        const crashed = await runProcessWorker({ operation: "stepEngine", context: fixture.context, input: inspection, random: 1, now: fixture.clock(), crashPoint: "afterInvocation" });
        assert.equal(crashed.signal, "SIGKILL", crashed.stderr);
        await applyEdit();
        fixture.advance(11000);
        await fixture.step();
      } else {
        await fixture.step({ deliver: async () => {
          await applyEdit();
          return { outcome: "uncertain", code: "ACK_LOST" };
        } });
      }

      const route = (await fixture.call("getRoute", { mailboxId: "receiver" })).route;
      const attempt = (await fixture.call("listNotificationAttempts", { mailboxId: "receiver" })).items[0];
      const shouldHold = ["toggle", "timing", "holdToRetry"].includes(edit);
      const status = await fixture.call("getNotificationStatus", { mailboxId: "receiver", messageIds: ["A"] });

      assert.equal(attempt.staleResult, true);
      assert.equal(attempt.outcome, "uncertain");
      assert.equal(route.uncertainHold !== null, shouldHold);
      assert.equal(route.progress.retryNotBefore, null);
      assert.equal(route.progress.consecutiveFailures, 0);
      assert.equal(status.messages[0].readState, "unread");
      assert.equal(status.messages[0].repeatStage, 0);
      fixture.advance(60000);

      if (shouldHold) {
        assert.equal(route.uncertainHold.attemptId, attempt.attemptId);
        assert.equal(route.uncertainHold.routeRevision, attempt.routeRevision);
        assert.equal((await fixture.step()).attemptsStarted, 0);
        await fixture.call("resolveNotificationHold", fixture.buildResolution(route, "resolve-edited"));
      }

      assert.equal((await fixture.step({ deliver: async () => ({ outcome: "submitted" }) })).attemptsStarted, 1);
      assert.equal((await fixture.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 1);
    });
  }
}

async function createNotificationFixture(testContext, uncertainOutcomePolicy, { settings = {}, disableDuringCommand = false } = {}) {
  const fixture = await createFixture(testContext, settings);
  const markerFilePath = path.join(fixture.directoryPath, "notices.jsonl");
  let now = Date.parse("2030-01-01T00:00:00.000Z");
  const call = async (operation, input) => {
    const result = await execute(operation, input, fixture.context, { clock: () => now, random: () => 1 });
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  };
  const action = {
    kind: "command", executableFilePath: process.execPath, workingDirPath: fixture.directoryPath,
    arguments: ["--input-type=module", "--eval", `
      import * as fs from "node:fs";
      let input = "";
      for await (const chunk of process.stdin) input += chunk;
      const first = !fs.existsSync(process.argv[1]);
      fs.appendFileSync(process.argv[1], input.trim() + "\\n", { flush: true });
      if (first && process.argv[4] === "true") {
        const { execute } = await import(process.argv[2]);
        const disabled = await execute("setRouteEnabled", { requestId: "command-disable", mailboxId: "receiver", enabled: false }, { instanceManifestFilePath: process.argv[3] });
        if (!disabled.ok) throw new Error(JSON.stringify(disabled));
      }
      process.stdout.write(JSON.stringify({ version: 1, outcome: first ? "uncertain" : "submitted", code: first ? "ACK_LOST" : "QUEUED" }));
    `, markerFilePath, new URL("../src/index.mjs", import.meta.url).href, fixture.context.instanceManifestFilePath, String(disableDuringCommand)],
  };

  await call("createMailbox", { mailboxId: "receiver" });
  await call("configureRoute", { requestId: "configure", mailboxId: "receiver", action, ...(uncertainOutcomePolicy ? { uncertainOutcomePolicy } : {}) });
  await call("setRouteEnabled", { requestId: "enable", mailboxId: "receiver", enabled: true });

  const readNotices = () => fs.existsSync(markerFilePath) ? fs.readFileSync(markerFilePath, "utf8").trim().split("\n").map(JSON.parse) : [];

  return {
    ...fixture, action, call, markerFilePath, readNotices,
    clock: () => now,
    advance(milliseconds) { now += milliseconds; },
    send: (messageId) => call("sendMessage", { messageId, senderMailboxId: "receiver", recipientAddresses: [{ instanceId: "test-instance", mailboxId: "receiver" }], body: messageId }),
    async step(options = {}) {
      const result = await execute("stepEngine", inspection, fixture.context, { clock: () => now, random: () => 1, ...options });
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.data;
    },
    buildResolution(route, requestId) {
      return { requestId, mailboxId: "receiver", attemptId: route.uncertainHold.attemptId, routeRevision: route.uncertainHold.routeRevision, expectedRevision: route.revision };
    },
    async getMemberships() {
      const memberships = [];
      for (const notice of readNotices()) memberships.push((await call("listInboxMessages", { mailboxId: "receiver", noticeId: notice.noticeId })).items.map((item) => item.messageId));
      return memberships;
    },
  };
}
