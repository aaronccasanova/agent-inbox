import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";

import { stepEngine } from "../src/engine.mjs";
import { execute } from "../src/index.mjs";
import { listNotificationAttempts } from "../src/notification.mjs";
import { openStore } from "../src/storage.mjs";

const submitted = { outcome: "submitted", code: null, diagnostic: null, diagnosticTruncated: false };
const mutationOperations = new Set([
  "configureRoute", "setRouteEnabled", "setReadState", "setPlacement", "deleteInboxMessages", "setInstanceSettings", "setNotificationMode",
]);

test.test("Message history uses exact admission membership and excludes a later arrival", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.call("sendMessage", { messageId: "target", recipientAddresses: [{ instanceId: "history-test", mailboxId: "receiver" }], body: "Target message" });
  await fixture.call("sendMessage", { messageId: "companion", recipientAddresses: [{ instanceId: "history-test", mailboxId: "receiver" }], body: "Covered together" });

  let firstAttemptId;

  await fixture.step(async (_action, notice) => {
    firstAttemptId = notice.noticeId;

    const activePage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target" });

    assert.deepEqual(activePage.items.map((attempt) => attempt.attemptId), [firstAttemptId]);
    assert.equal(activePage.items[0].outcome, null);
    assert.equal(activePage.items[0].coveredCount, 2);

    await fixture.call("sendMessage", { messageId: "later", recipientAddresses: [{ instanceId: "history-test", mailboxId: "receiver" }], body: "Arrived after admission" });

    const laterPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "later" });

    assert.deepEqual(laterPage.items, []);
    return { outcome: "temporaryFailure", code: "ENDPOINT_UNAVAILABLE", diagnostic: "Endpoint unavailable" };
  });

  const unfilteredPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver" });

  for (const messageId of ["target", "companion"]) {
    const settledPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId });

    assert.deepEqual(settledPage.items, unfilteredPage.items);
    assert.equal(Object.hasOwn(settledPage.items[0], "body"), false);
    assert.equal(Object.hasOwn(settledPage.items[0], "coverage"), false);
    assert.deepEqual(settledPage.items.map((attempt) => attempt.attemptId), [firstAttemptId]);
    assert.equal(settledPage.items[0].outcome, "temporaryFailure");
    assert.equal(settledPage.items[0].code, "ENDPOINT_UNAVAILABLE");
    assert.equal(settledPage.items[0].settledAt, "2030-01-01T00:00:00.000Z");
    assert.equal(settledPage.items[0].coveredCount, 2);
  }

  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["target", "companion"], readState: "read" });
  fixture.advance(5000);
  await fixture.step();

  const targetPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target" });
  const laterPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "later" });

  assert.deepEqual(targetPage.items.map((attempt) => attempt.attemptId), [firstAttemptId]);
  assert.equal(targetPage.items[0].outcome, "temporaryFailure");
  assert.equal(targetPage.items[0].code, "ENDPOINT_UNAVAILABLE");
  assert.equal(targetPage.items[0].settledAt, "2030-01-01T00:00:00.000Z");
  assert.equal(laterPage.items.length, 1);
  assert.equal(laterPage.items[0].outcome, "submitted");
  assert.equal(laterPage.items[0].code, null);
  assert.equal(laterPage.items[0].settledAt, "2030-01-01T00:00:05.000Z");
  assert.equal(laterPage.items[0].position, "2");
  assert.notEqual(laterPage.items[0].attemptId, firstAttemptId);
});

test.test("Filtered history retains active and settled attempts across generations, route replacement, deletion, and reopen", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.call("sendMessage", { messageId: "target", recipientAddresses: [{ instanceId: "history-test", mailboxId: "receiver" }], body: "Retain this history" });

  let originalRouteRevision;

  await fixture.step(async () => {
    const originalPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target" });

    originalRouteRevision = originalPage.items[0].routeRevision;
    assert.equal(originalPage.items[0].outcome, null);

    await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["target"], readState: "read" });
    await fixture.call("setPlacement", { mailboxId: "receiver", messageIds: ["target"], placement: "archived" });
    await fixture.call("configureRoute", {
      mailboxId: "receiver",
      action: {
        kind: "command",
        executableFilePath: process.execPath,
        arguments: ["-e", "process.stdin.resume(); process.exitCode = 0"],
        workingDirPath: fixture.fixtureDirPath,
      },
      scheduleOverrides: { minimumIntervalMs: 5000 },
    });

    const reboundPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target" });

    assert.deepEqual(reboundPage.items, originalPage.items);

    await fixture.call("setPlacement", { mailboxId: "receiver", messageIds: ["target"], placement: "inbox" });
    await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["target"], readState: "unread" });

    const notificationStatus = await fixture.call("getNotificationStatus", { mailboxId: "receiver", messageIds: ["target"] });

    assert.equal(notificationStatus.messages[0].generation, "2");
    return submitted;
  });

  fixture.advance(5000);

  await fixture.step(async () => {
    const activePage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target" });

    assert.equal(activePage.items.length, 2);
    assert.equal(activePage.items[0].routeRevision, originalRouteRevision);
    assert.equal(activePage.items[0].outcome, "submitted");
    assert.equal(activePage.items[0].staleResult, true);
    assert.notEqual(activePage.items[1].routeRevision, originalRouteRevision);
    assert.equal(activePage.items[1].outcome, null);
    return submitted;
  });

  const settledPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target" });

  assert.deepEqual(settledPage.items.map((attempt) => attempt.outcome), ["submitted", "submitted"]);

  await fixture.call("setNotificationMode", {
    scope: { kind: "messages", mailboxId: "receiver", messageIds: ["target"] },
    notificationMode: { mode: "muted" },
  });

  const mutedPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target" });

  assert.deepEqual(mutedPage.items, settledPage.items);

  for (const [operation, input] of [
    ["setReadState", { readState: "read" }],
    ["setPlacement", { placement: "archived" }],
    ["deleteInboxMessages", {}],
  ]) {
    await fixture.call(operation, { mailboxId: "receiver", messageIds: ["target"], ...input });

    const retainedPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target" });

    assert.deepEqual(retainedPage.items, settledPage.items);
  }

  const reopenedStore = openStore(fixture.context);

  try {
    const reopenedResult = await execute("listNotificationAttempts", { mailboxId: "receiver", messageId: "target" }, reopenedStore);

    assert.equal(reopenedResult.ok, true, JSON.stringify(reopenedResult.error));
    assert.deepEqual(reopenedResult.data.items, settledPage.items);
  } finally {
    reopenedStore.close();
  }
});

test.test("Unknown message IDs and IDs without coverage in the selected mailbox return ordinary empty history", async (testContext) => {
  const fixture = await createFixture(testContext);
  const attemptId = await createSettledAttempt(fixture, "target");

  await fixture.call("createMailbox", { mailboxId: "other-mailbox" });

  const unknownPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "unknown-message" });
  const otherMailboxPage = await fixture.call("listNotificationAttempts", { mailboxId: "other-mailbox", messageId: "target" });
  const unfilteredPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver" });

  assert.deepEqual(unknownPage.items, []);
  assert.equal(unknownPage.nextCursor, null);
  assert.equal(unknownPage.upperPosition, "1");
  assert.equal(unknownPage.earliestRetainedPosition, "1");
  assert.equal(unknownPage.historyTruncated, false);
  assert.deepEqual(otherMailboxPage.items, []);
  assert.equal(otherMailboxPage.upperPosition, "0");
  assert.equal(otherMailboxPage.earliestRetainedPosition, null);
  assert.equal(otherMailboxPage.historyTruncated, false);
  assert.deepEqual(unfilteredPage.items.map((attempt) => attempt.attemptId), [attemptId]);
});

test.test("Filtered cursors inherit message ID, reject changes, preserve empty scan pages, and exclude new attempts", async (testContext) => {
  const fixture = await createFixture(testContext);
  const firstAttemptId = await createSettledAttempt(fixture, "target");

  await createSettledAttempt(fixture, "other");

  const thirdAttemptId = await createSettledAttempt(fixture, "target");
  const firstPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target", limit: 1 });

  assert.deepEqual(firstPage.items.map((attempt) => attempt.attemptId), [firstAttemptId]);
  assert.equal(firstPage.upperPosition, "3");
  assert.ok(firstPage.nextCursor);

  const newestAttemptId = await createSettledAttempt(fixture, "target");
  const inheritedPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", cursor: firstPage.nextCursor });
  const explicitPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target", limit: 1, cursor: firstPage.nextCursor });

  assert.deepEqual(inheritedPage.items, []);
  assert.ok(inheritedPage.nextCursor);
  assert.deepEqual(explicitPage, inheritedPage);
  assert.equal(inheritedPage.upperPosition, "3");

  const changedFilter = await execute("listNotificationAttempts", {
    mailboxId: "receiver", messageId: "other", cursor: firstPage.nextCursor,
  }, fixture.store);

  assert.equal(changedFilter.ok, false);
  assert.equal(changedFilter.error.code, "CURSOR_INVALID");

  const lastPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", cursor: inheritedPage.nextCursor });
  const freshPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target" });

  assert.deepEqual(lastPage.items.map((attempt) => attempt.attemptId), [thirdAttemptId]);
  assert.equal(lastPage.nextCursor, null);
  assert.equal(lastPage.upperPosition, "3");
  assert.deepEqual(freshPage.items.map((attempt) => attempt.attemptId), [firstAttemptId, thirdAttemptId, newestAttemptId]);
  assert.equal(freshPage.upperPosition, "4");
});

test.test("Unfiltered cursors have empty filters and reject adding a message filter", async (testContext) => {
  const fixture = await createFixture(testContext);

  await createSettledAttempt(fixture, "target");

  const secondAttemptId = await createSettledAttempt(fixture, "other");
  const firstPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", limit: 1 });
  const cursorPayload = JSON.parse(Buffer.from(firstPage.nextCursor.split(".")[0], "base64url").toString("utf8"));

  assert.deepEqual(cursorPayload.filters, {});

  const continuedPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", cursor: firstPage.nextCursor });

  assert.deepEqual(continuedPage.items.map((attempt) => attempt.attemptId), [secondAttemptId]);
  assert.equal(continuedPage.nextCursor, null);

  const addedFilter = await execute("listNotificationAttempts", {
    mailboxId: "receiver", messageId: "target", cursor: firstPage.nextCursor,
  }, fixture.store);

  assert.equal(addedFilter.ok, false);
  assert.equal(addedFilter.error.code, "CURSOR_INVALID");
});

test.test("Filtered history reports mailbox-wide retention boundaries even for empty pages and pruning between pages", async (testContext) => {
  const fixture = await createFixture(testContext, { engine: { attemptHistoryCount: 3 } });

  await createSettledAttempt(fixture, "other");

  const targetAttemptId = await createSettledAttempt(fixture, "target");

  await createSettledAttempt(fixture, "other");

  const firstPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target", limit: 2 });
  const unknownPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "unknown-message" });

  assert.deepEqual(firstPage.items.map((attempt) => attempt.attemptId), [targetAttemptId]);
  assert.equal(firstPage.items[0].position, "2");
  assert.equal(firstPage.earliestRetainedPosition, "1");
  assert.equal(firstPage.historyTruncated, false);
  assert.ok(firstPage.nextCursor);
  assert.deepEqual(unknownPage.items, []);
  assert.equal(unknownPage.earliestRetainedPosition, "1");
  assert.equal(unknownPage.historyTruncated, false);

  await fixture.call("setInstanceSettings", { settings: { engine: { attemptHistoryCount: 1 } } });
  await createSettledAttempt(fixture, "other");

  const continuedPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", cursor: firstPage.nextCursor });

  assert.deepEqual(continuedPage.items, []);
  assert.equal(continuedPage.nextCursor, null);
  assert.equal(continuedPage.upperPosition, "3");
  assert.equal(continuedPage.earliestRetainedPosition, "4");
  assert.equal(continuedPage.historyTruncated, true);

  for (const messageId of ["target", "unknown-message"]) {
    const emptyPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId });

    assert.deepEqual(emptyPage.items, []);
    assert.equal(emptyPage.nextCursor, null);
    assert.equal(emptyPage.upperPosition, "4");
    assert.equal(emptyPage.earliestRetainedPosition, "4");
    assert.equal(emptyPage.historyTruncated, true);
  }
});

test.test("Message membership checks are limited to the current attempt scan page", async (testContext) => {
  const fixture = await createFixture(testContext);
  const firstAttemptId = await createSettledAttempt(fixture, "target");
  const secondAttemptId = await createSettledAttempt(fixture, "other");
  const thirdAttemptId = await createSettledAttempt(fixture, "target");
  const coverageAccesses = [];

  function readObservedState() {
    const state = fixture.store.read((storedState) => storedState);

    for (const attempt of Object.values(state.attempts)) {
      const coverage = attempt.coverage;

      Object.defineProperty(attempt, "coverage", {
        get() {
          coverageAccesses.push(attempt.attemptId);
          return coverage;
        },
      });
    }

    return state;
  }

  const firstPage = listNotificationAttempts(readObservedState(), { mailboxId: "receiver", messageId: "target", limit: 1 });

  assert.deepEqual(coverageAccesses, [firstAttemptId]);
  assert.deepEqual(firstPage.items.map((attempt) => attempt.attemptId), [firstAttemptId]);
  assert.equal(firstPage.upperPosition, "3");
  assert.ok(firstPage.nextCursor);

  const newestAttemptId = await createSettledAttempt(fixture, "target");
  const stateWithNewAttempt = readObservedState();

  assert.ok(stateWithNewAttempt.attempts[newestAttemptId]);
  coverageAccesses.length = 0;

  const continuedPage = listNotificationAttempts(stateWithNewAttempt, { mailboxId: "receiver", cursor: firstPage.nextCursor });

  assert.deepEqual(coverageAccesses, [secondAttemptId]);
  assert.deepEqual(continuedPage.items, []);
  assert.equal(continuedPage.upperPosition, "3");
  assert.ok(continuedPage.nextCursor);
  coverageAccesses.length = 0;

  const terminalPage = listNotificationAttempts(stateWithNewAttempt, { mailboxId: "receiver", cursor: continuedPage.nextCursor });

  assert.deepEqual(coverageAccesses, [thirdAttemptId]);
  assert.deepEqual(terminalPage.items.map((attempt) => attempt.attemptId), [thirdAttemptId]);
  assert.equal(terminalPage.upperPosition, "3");
  assert.equal(terminalPage.nextCursor, null);
  coverageAccesses.length = 0;

  const unfilteredPage = listNotificationAttempts(stateWithNewAttempt, { mailboxId: "receiver", limit: 1 });
  const unfilteredContinuation = listNotificationAttempts(stateWithNewAttempt, { mailboxId: "receiver", cursor: unfilteredPage.nextCursor });

  assert.deepEqual(coverageAccesses, []);
  assert.deepEqual(unfilteredPage.items.map((attempt) => attempt.attemptId), [firstAttemptId]);
  assert.deepEqual(unfilteredContinuation.items.map((attempt) => attempt.attemptId), [secondAttemptId]);
});

test.test("History errors preserve mailbox lookup precedence while invalid cursors remain authoritative", async (testContext) => {
  const fixture = await createFixture(testContext, { limits: { pageSize: 1, pageSizeMax: 2 } });

  await createSettledAttempt(fixture, "target");
  await createSettledAttempt(fixture, "other");

  const firstPage = await fixture.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "target", limit: 1 });

  assert.ok(firstPage.nextCursor);

  for (const expectation of [
    { input: { mailboxId: "missing", limit: 3 }, code: "MAILBOX_NOT_FOUND" },
    { input: { mailboxId: "missing", messageId: "target", limit: 3 }, code: "MAILBOX_NOT_FOUND" },
    { input: { mailboxId: "receiver", limit: 3 }, code: "LIMIT_EXCEEDED" },
    { input: { mailboxId: "receiver", messageId: "target", limit: 3 }, code: "LIMIT_EXCEEDED" },
    { input: { mailboxId: "missing", limit: 3, cursor: "malformed-cursor" }, code: "CURSOR_INVALID" },
    { input: { mailboxId: "missing", limit: 3, cursor: firstPage.nextCursor }, code: "CURSOR_INVALID" },
    { input: { mailboxId: "receiver", limit: 3, cursor: "malformed-cursor" }, code: "CURSOR_INVALID" },
    { input: { mailboxId: "receiver", limit: 3, cursor: firstPage.nextCursor }, code: "CURSOR_INVALID" },
    { input: { mailboxId: "receiver", messageId: "other", cursor: firstPage.nextCursor }, code: "CURSOR_INVALID" },
  ]) {
    const result = await execute("listNotificationAttempts", expectation.input, fixture.store);

    assert.equal(result.ok, false, JSON.stringify(expectation.input));
    assert.equal(result.error.code, expectation.code, JSON.stringify(expectation.input));
  }
});

async function createFixture(testContext, settings = {}) {
  const fixtureDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-history-"));
  const context = { instanceManifestFilePath: path.join(fixtureDirPath, "instance.json"), defaultMailboxId: "receiver" };
  let now = Date.parse("2030-01-01T00:00:00.000Z");
  let requestNumber = 0;

  const creation = await execute("createInstance", {
    instanceId: "history-test",
    manifestFilePath: context.instanceManifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath: path.join(fixtureDirPath, "mailbox.sqlite") } },
    settings,
  });

  assert.equal(creation.ok, true, JSON.stringify(creation.error));

  const store = openStore(context);

  testContext.after(() => {
    store.close();
    fs.rmSync(fixtureDirPath, { recursive: true, force: true });
  });

  const fixture = {
    fixtureDirPath,
    context,
    store,
    advance(milliseconds) { now += milliseconds; },
    async call(operation, input) {
      requestNumber += 1;

      const operationInput = mutationOperations.has(operation) ? { requestId: `history-${requestNumber}`, ...input } : input;
      const result = await execute(operation, operationInput, store, { clock: () => now });

      assert.equal(result.ok, true, JSON.stringify(result.error));
      return result.data;
    },
    async step(deliver = async () => submitted) {
      const stepResult = await stepEngine(store, { inspectionExecutableFilePath: process.execPath }, {
        clock: () => now,
        random: () => 1,
        deliver,
      });

      assert.equal(stepResult.attemptsStarted, 1);
      assert.equal(stepResult.attemptsSettled, 1);
      return stepResult;
    },
  };

  await fixture.call("createMailbox", { mailboxId: "receiver" });
  await fixture.call("configureRoute", {
    mailboxId: "receiver",
    action: {
      kind: "command",
      executableFilePath: process.execPath,
      arguments: ["-e", "process.stdin.resume()"],
      workingDirPath: fixtureDirPath,
    },
  });
  await fixture.call("setRouteEnabled", { mailboxId: "receiver", enabled: true });

  return fixture;
}

async function createSettledAttempt(fixture, messageId) {
  await fixture.call("sendMessage", { messageId, recipientAddresses: [{ instanceId: "history-test", mailboxId: "receiver" }], body: "History fixture message" });
  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: [messageId], readState: "unread" });
  fixture.advance(5000);

  let attemptId;

  await fixture.step(async (_action, notice) => {
    attemptId = notice.noticeId;
    return submitted;
  });
  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: [messageId], readState: "read" });

  return attemptId;
}
