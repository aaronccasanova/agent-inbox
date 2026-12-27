import * as assert from "node:assert/strict";
import * as events from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import * as test from "node:test";
import * as timers from "node:timers/promises";

import { createFixture } from "../../../tests/helpers.mjs";

import * as core from "../src/index.mjs";

const mailboxId = "builds";
const binding = { kind: "handler", name: "publish", input: { channel: "main", tags: ["ci"] } };

for (const kind of ["command", "http", "handler"]) {
  test.test(`${kind} uses the same admission, cancellation, retry, readiness, hold, and reminder rules across restarts`, async (testContext) => {
    const fixture = await createReceiver(testContext, kind, "hold");

    await fixture.send("first");
    await fixture.send("second");
    await fixture.send("quiet", true);

    const canceled = await fixture.step({
      fault(phase) {
        if (phase === "beforeInvocation") fixture.advance(2000);
      },
    });

    assert.equal(canceled.attemptsSettled, 1);
    assert.equal(fixture.getNotices().length, 0);
    assert.equal((await fixture.history())[0].outcome, "canceledBeforeInvocation");

    for (const outcome of ["temporaryFailure", "busy", "uncertain", "blocked", "submitted", "submitted"]) {
      fixture.setOutcome(outcome);
      assert.equal((await fixture.step()).attemptsSettled, 1, outcome);

      const attempt = (await fixture.history()).at(-1);
      const notice = fixture.getNotices().at(-1);

      assert.equal(attempt.outcome, outcome);
      assert.equal(notice.noticeId, attempt.attemptId);
      assert.equal(notice.effectId, attempt.effectId);
      assert.equal(notice.eligibleCount, 2);
      assert.equal(Object.hasOwn(notice, "inspectionCommand"), kind === "command");
      if (kind === "command") core.validateCommandNotice(notice);
      else core.validateNotice(notice);

      const coverage = await fixture.call("listInboxMessages", { mailboxId, noticeId: notice.noticeId });

      assert.deepEqual(coverage.items.map((item) => item.messageId), ["first", "second"]);
      assert.equal((await fixture.status()).counts.unreadInbox, 3);
      assert.equal((await fixture.step()).attemptsStarted, 0);

      if (outcome === "busy") {
        const signal = { mailboxId, attemptId: attempt.attemptId, requestId: "reconnect" };

        await fixture.call("signalNotificationReady", signal);
        const duplicate = await fixture.execute("signalNotificationReady", { ...signal, requestId: "duplicate" });

        assert.equal(duplicate.error.code, "NOTIFICATION_READINESS_CONFLICT");
        fixture.advance(99);
        assert.equal((await fixture.step()).attemptsStarted, 0);
        fixture.advance(1);
        continue;
      }

      if (outcome === "uncertain") {
        fixture.advance(60000);
        assert.equal((await fixture.step()).attemptsStarted, 0);
        const route = (await fixture.status()).route;

        assert.equal(route.uncertainHold.attemptId, notice.noticeId);
        await fixture.call("resolveNotificationHold", {
          requestId: "resolve", mailboxId, attemptId: notice.noticeId,
          routeRevision: route.uncertainHold.routeRevision, expectedRevision: route.revision,
        });
        continue;
      }

      if (outcome === "blocked") {
        fixture.advance(60000);
        assert.equal((await fixture.step()).attemptsStarted, 0);
        assert.equal((await fixture.call("retryNotifications", { requestId: "repair", mailboxId })).changed, true);
        continue;
      }

      fixture.advance(outcome === "submitted" ? 2999 : 999);
      assert.equal((await fixture.step()).attemptsStarted, 0);
      fixture.advance(1);
    }

    const history = await fixture.history();

    assert.equal(new Set(history.map((attempt) => attempt.attemptId)).size, 7);
    assert.equal(new Set(history.slice(0, 6).map((attempt) => attempt.effectId)).size, 1);
    assert.notEqual(history[5].effectId, history[6].effectId);
  });
}

for (const policy of ["retry", "hold"]) {
  for (const overrun of ["synchronous", "asynchronous", "never settles", "ownership expires"]) {
    test.test(`Handler ${overrun} under ${policy} cannot record late success`, { timeout: 10000 }, async (testContext) => {
      const fixture = await createReceiver(testContext, "handler", policy, 100);
      const invocations = [];
      let finishFirst;

      await fixture.send("first");

      const options = {
        handlers: {
          publish(notice, context) {
            invocations.push({ notice, context });
            if (invocations.length > 1) return { outcome: "submitted" };

            if (overrun === "never settles") return new Promise(() => {});
            if (overrun === "asynchronous") return new Promise((resolve) => { finishFirst = resolve; });

            // Advance both clocks synchronously, before the timeout can run.
            fixture.advance(overrun === "ownership expires" ? 11000 : 101);
            return { outcome: "submitted" };
          },
        },
      };

      const first = await fixture.execute("stepEngine", {}, options);

      if (overrun === "ownership expires") {
        assert.equal(first.error.code, "ENGINE_BUSY");
        assert.equal(first.error.details.reason, "ownLeaseExpired");
        assert.equal((await fixture.history())[0].outcome, null);
        assert.equal((await fixture.step(options)).attemptsStarted, 0);
      } else {
        assert.equal(first.ok, true, JSON.stringify(first.error));
        assert.equal(first.data.attemptsSettled, 1);
      }

      assert.equal(invocations[0].context.signal.aborted, true);
      assert.ok(invocations[0].context.deadlineMs > 0 && invocations[0].context.deadlineMs <= 100);

      const attempt = (await fixture.history())[0];

      assert.equal(attempt.outcome, "uncertain");
      assert.equal(attempt.code, overrun === "ownership expires" ? "OWNER_ABANDONED" : "ACTION_TIMEOUT");
      fixture.advance(1000);
      assert.equal((await fixture.step(options)).attemptsSettled, policy === "hold" ? 0 : 1);

      // The abandoned callback ignored abort. A retry may already have finished.
      finishFirst?.({ outcome: "submitted" });
      await timers.setImmediate();

      const history = await fixture.history();

      assert.deepEqual(history[0], attempt);
      assert.equal(invocations.length, policy === "hold" ? 1 : 2);

      if (policy === "hold") {
        assert.equal((await fixture.status()).route.uncertainHold.attemptId, attempt.attemptId);
        return;
      }

      assert.equal(history[1].outcome, "submitted");
      assert.notEqual(history[1].attemptId, attempt.attemptId);
      assert.equal(history[1].effectId, attempt.effectId);
    });
  }
}

test.test("Handler inputs are snapshots and restoring an obsolete binding cannot transfer a hold or effect", async (testContext) => {
  const fixture = await createReceiver(testContext, "handler", "hold");

  await fixture.send("first");
  const reordered = { ...binding, input: { tags: ["ci"], channel: "main" } };
  const unchanged = await fixture.configure(reordered);

  assert.equal(unchanged.changed, false);
  const observations = [];

  await fixture.step({
    handlers: {
      async publish(notice, { input }) {
        input.tags.push("changed");
        notice.noticeId = "changed";
        observations.push((await fixture.status()).route);
        await fixture.configure({ ...binding, input: { channel: "next" } });
        await fixture.configure(binding);
        observations.push((await fixture.status()).route);
        return { outcome: "uncertain" };
      },
    },
  });

  const [first, restored] = observations;
  const [obsolete] = await fixture.history();

  assert.deepEqual(first.action.input, binding.input);
  assert.equal(first.progress.activeAttemptId, obsolete.attemptId);
  assert.equal(restored.progress.activeAttemptId, obsolete.attemptId);
  assert.equal(Number(restored.revision), Number(first.revision) + 2);
  assert.equal(obsolete.staleResult, true);
  assert.equal((await fixture.status()).route.uncertainHold, null);
  fixture.advance(100);
  await fixture.step({
    handlers: {
      async publish() {
        await fixture.configure(binding, { uncertainOutcomePolicy: "retry", scheduleOverrides: { minimumIntervalMs: 200 } });
        return { outcome: "uncertain" };
      },
    },
  });

  const held = (await fixture.history())[1];

  assert.notEqual(held.effectId, obsolete.effectId);
  assert.equal(held.staleResult, true);
  await fixture.configure({ ...binding, name: "replacement" });

  const status = await fixture.status();

  assert.equal(status.route.uncertainHold.attemptId, held.attemptId);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  await fixture.call("resolveNotificationHold", {
    requestId: "resolve", mailboxId, attemptId: held.attemptId,
    routeRevision: held.routeRevision, expectedRevision: status.route.revision,
  });
  fixture.advance(1000);
  assert.equal((await fixture.step({ handlers: { replacement: () => ({ outcome: "submitted" }) } })).attemptsSettled, 1);
});

test.test("Unreliable handler results stay uncertain and only the engine can claim cancellation", async (testContext) => {
  const fixture = await createReceiver(testContext, "handler");

  await fixture.send("first");

  for (const publish of [
    () => { throw new Error("private details"); },
    () => Promise.reject(new Error("private details")),
    () => ({ outcome: "canceledBeforeInvocation" }),
    () => ({ outcome: "submitted", unexpected: "private details" }),
    () => undefined,
  ]) {
    await fixture.step({ handlers: { publish } });
    const attempt = (await fixture.history()).at(-1);

    assert.equal(attempt.outcome, "uncertain");
    assert.doesNotMatch(JSON.stringify(attempt), /private details/);
    fixture.advance(1000);
  }
});

test.test("A reconnect racing live-only refusal can signal once, then fall back or accept offline", async (testContext) => {
  const fixture = await createReceiver(testContext, "handler");
  let signal;
  let pending;

  await fixture.send("first");
  await fixture.step({
    handlers: {
      async publish(notice) {
        signal = { requestId: "ready", mailboxId, attemptId: notice.noticeId };
        pending = await fixture.execute("signalNotificationReady", signal);
        return { outcome: "busy" };
      },
    },
  });
  assert.equal(pending.error.code, "NOTIFICATION_ATTEMPT_PENDING");
  await fixture.call("signalNotificationReady", signal);
  fixture.advance(100);
  fixture.setOutcome("busy");
  assert.equal((await fixture.step()).attemptsStarted, 1);
  const stale = await fixture.execute("signalNotificationReady", { ...signal, requestId: "stale" });

  assert.equal(stale.error.code, "NOTIFICATION_READINESS_CONFLICT");
  fixture.advance(999);
  assert.equal((await fixture.step()).attemptsStarted, 0);
  fixture.advance(1);
  const queue = [];

  await fixture.step({ handlers: { publish(notice) { queue.push(notice); return { outcome: "submitted" }; } } });
  assert.equal(queue.length, 1);
  assert.equal((await fixture.history()).at(-1).outcome, "submitted");
  assert.equal((await fixture.status()).counts.unreadInbox, 1);
});

async function createReceiver(testContext, kind, uncertainOutcomePolicy = "retry", actionDeadlineMs = 2000) {
  const fixture = await createFixture(testContext, {
    schedule: { actionDeadlineMs, minimumIntervalMs: 100, jitterMinimumRatio: 1, failureDelaysMs: [1000], repeatDelaysMs: [3000] },
  });
  const noticesFilePath = path.join(fixture.directoryPath, "notices");
  const resultFilePath = path.join(fixture.directoryPath, "result");
  const clock = { now: () => now, monotonic: () => now };
  let now = Date.now();
  let request = 0;
  let action = binding;

  function publish(notice) {
    fs.appendFileSync(noticesFilePath, JSON.stringify(notice) + "\n");
    return JSON.parse(fs.readFileSync(resultFilePath, "utf8"));
  }

  if (kind === "http") {
    const receiver = http.createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;

      const notice = JSON.parse(body);
      response.end(JSON.stringify({ ...publish(notice), noticeId: notice.noticeId }));
    });

    receiver.listen(0, "127.0.0.1");
    await events.once(receiver, "listening");
    testContext.after(() => receiver.close());
    action = { kind, url: `http://127.0.0.1:${receiver.address().port}/notices`, allowInsecureLoopback: true };
  }

  if (kind === "command") {
    action = {
      kind, executableFilePath: process.execPath, workingDirPath: fixture.directoryPath,
      arguments: ["-e", "const fs = require('node:fs'); fs.appendFileSync('notices', fs.readFileSync(0)); process.stdout.write(fs.readFileSync('result'))"],
    };
  }

  const receiver = {
    execute(operation, input, options) { return fixture.call(operation, input, { clock, ...options }); },
    async call(operation, input = {}, options) {
      const result = await receiver.execute(operation, input, options);

      assert.equal(result.ok, true, JSON.stringify(result.error));
      return result.data;
    },
    advance(milliseconds) { now += milliseconds; },
    configure(action, overrides) {
      return receiver.call("configureRoute", {
        requestId: `route-${++request}`, mailboxId, action, includeEffectId: true, uncertainOutcomePolicy, ...overrides,
      });
    },
    send(messageId, quiet = false) {
      return receiver.call("sendMessage", { messageId, senderMailboxId: mailboxId, recipientAddresses: [{ instanceId: "test-instance", mailboxId }], body: "private", quiet });
    },
    step(options) {
      return receiver.call("stepEngine", kind === "command" ? { inspectionExecutableFilePath: process.execPath } : {}, { handlers: { publish }, ...options });
    },
    status() { return receiver.call("getNotificationStatus", { mailboxId }); },
    async history() { return (await receiver.call("listNotificationAttempts", { mailboxId })).items; },
    setOutcome(outcome) { fs.writeFileSync(resultFilePath, JSON.stringify({ version: 1, outcome })); },
    getNotices() {
      if (!fs.existsSync(noticesFilePath)) return [];
      return fs.readFileSync(noticesFilePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    },
  };

  await receiver.call("createMailbox", { mailboxId });
  await receiver.configure(action);
  await receiver.call("setRouteEnabled", { requestId: "enable", mailboxId, enabled: true });
  receiver.setOutcome("submitted");
  return receiver;
}
