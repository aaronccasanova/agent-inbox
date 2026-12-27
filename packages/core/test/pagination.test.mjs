import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";

import { stepEngine } from "../src/engine.mjs";
import { execute, AgentMailError, iteratePages, openStore } from "../src/index.mjs";
import { getSchema, validateSchema } from "../src/schema.mjs";

const submitted = { outcome: "submitted", code: null, diagnostic: null, diagnosticTruncated: false };
const mutationOperations = new Set(["configureRoute", "setRouteEnabled", "setReadState", "setInstanceSettings"]);

test.test("Page iteration continues from an empty unread page to the next matching message", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("red");
  await fixture.send("blue");
  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["red"], readState: "read" });

  const pages = await collectPages(iteratePages("listInboxMessages", { mailboxId: "receiver", readState: "unread", limit: 1 }, fixture.context));

  assert.equal(pages.length, 2);
  assert.deepEqual(pages[0].data.items, []);
  assert.ok(pages[0].data.nextCursor);
  assert.deepEqual(pages[1].data.items.map((item) => item.messageId), ["blue"]);
  assert.equal(pages[1].data.nextCursor, null);
  assert.deepEqual(pages.map((page) => page.data.upperPosition), ["2", "2"]);
  assert.equal(Object.hasOwn(pages[1].data.items[0], "body"), false);

  const blue = await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "blue" });

  assert.equal(blue.metadata.readState, "unread");
});

test.test("Page iteration reads lazily, does not prefetch, and stops when the consumer breaks", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("first");
  await fixture.send("second");

  let readCount = 0;
  const observedStore = {
    ...fixture.store,
    read(...readArguments) {
      readCount += 1;
      return fixture.store.read(...readArguments);
    },
  };
  const iterator = iteratePages("listInboxMessages", { mailboxId: "receiver", limit: 1 }, observedStore);

  assert.equal(readCount, 0);

  for await (const page of iterator) {
    assert.equal(page.ok, true);
    assert.deepEqual(page.data.items.map((item) => item.messageId), ["first"]);
    assert.ok(page.data.nextCursor);
    assert.equal(readCount, 1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(readCount, 1);
    break;
  }

  assert.deepEqual(await iterator.next(), { value: undefined, done: true });
  assert.equal(readCount, 1);
  assert.equal((await execute("getMailbox", { mailboxId: "receiver" }, observedStore)).ok, true);
});

test.test("Page iteration keeps the original upper bound while evaluating filters live", async (testContext) => {
  const fixture = await createFixture(testContext);

  for (const messageId of ["first", "second", "third"]) await fixture.send(messageId);

  const iterator = iteratePages("listInboxMessages", { mailboxId: "receiver", readState: "unread", limit: 1 }, fixture.store);
  const first = (await iterator.next()).value;

  assert.deepEqual(first.data.items.map((item) => item.messageId), ["first"]);
  assert.equal(first.data.upperPosition, "3");

  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["second"], readState: "read" });
  await fixture.send("fourth");

  const remaining = await collectPages(iterator);

  assert.equal(remaining.length, 2);
  assert.deepEqual(remaining[0].data.items, []);
  assert.ok(remaining[0].data.nextCursor);
  assert.deepEqual(remaining[1].data.items.map((item) => item.messageId), ["third"]);
  assert.equal(remaining[1].data.nextCursor, null);
  assert.deepEqual(remaining.map((page) => page.data.upperPosition), ["3", "3"]);

  const fresh = await fixture.call("listInboxMessages", { mailboxId: "receiver", readState: "unread" });

  assert.deepEqual(fresh.items.map((item) => item.messageId), ["first", "third", "fourth"]);
});

test.test("A page cap counts empty pages and leaves an ordinary resumable cursor", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("red");
  await fixture.send("blue");
  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["red"], readState: "read" });

  const capped = await collectPages(iteratePages("listInboxMessages", {
    mailboxId: "receiver", readState: "unread", limit: 1,
  }, fixture.store, { maxPages: 1 }));

  assert.equal(capped.length, 1);
  assert.deepEqual(capped[0].data.items, []);
  assert.ok(capped[0].data.nextCursor);

  const resumed = await collectPages(iteratePages("listInboxMessages", {
    mailboxId: "receiver", cursor: capped[0].data.nextCursor,
  }, fixture.store, { maxPages: Number.MAX_SAFE_INTEGER }));

  assert.equal(resumed.length, 1);
  assert.deepEqual(resumed[0].data.items.map((item) => item.messageId), ["blue"]);
  assert.equal(resumed[0].data.nextCursor, null);
});

test.test("Selection is captured on first advance and yielded objects cannot steer continuation", async (testContext) => {
  const fixture = await createFixture(testContext);

  for (const messageId of ["red", "blue", "green"]) await fixture.send(messageId);
  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: ["red"], readState: "read" });

  const input = { mailboxId: "receiver", readState: "read", limit: 1 };
  const context = { ...fixture.context };
  const options = { maxPages: 4 };
  const iterator = iteratePages("listInboxMessages", input, context, options);

  input.readState = "unread";

  const first = (await iterator.next()).value;

  assert.deepEqual(first.data.items, []);
  assert.ok(first.data.nextCursor);

  input.mailboxId = "missing";
  input.readState = "read";
  input.limit = 9999;
  context.instanceManifestFilePath = path.join(fixture.fixtureDirPath, "missing.json");
  options.maxPages = 1;
  first.ok = false;
  first.data.nextCursor = "invalid-cursor";

  const second = (await iterator.next()).value;

  assert.equal(second.ok, true);
  assert.deepEqual(second.data.items.map((item) => item.messageId), ["blue"]);

  second.data.nextCursor = null;

  const third = (await iterator.next()).value;

  assert.equal(third.ok, true);
  assert.deepEqual(third.data.items.map((item) => item.messageId), ["green"]);
  assert.equal(third.data.nextCursor, null);
  third.data.nextCursor = "invalid-cursor";
  assert.equal((await iterator.next()).done, true);
});

test.test("Mailbox and filtered notification attempt iteration preserve their page contracts", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.call("createMailbox", { mailboxId: "second" });
  await fixture.call("createMailbox", { mailboxId: "third" });

  const mailboxPages = await collectPages(iteratePages("listMailboxes", { limit: 1 }, fixture.store));

  assert.deepEqual(mailboxPages.flatMap((page) => page.data.items.map((mailbox) => mailbox.mailboxId)), ["receiver", "second", "third"]);
  assert.deepEqual(mailboxPages.map((page) => page.data.upperPosition), ["3", "3", "3"]);

  await fixture.configureRoute();

  const firstAttemptId = await createSettledAttempt(fixture, "red");

  await createSettledAttempt(fixture, "blue");

  const thirdAttemptId = await createSettledAttempt(fixture, "red");
  const attemptPages = await collectPages(iteratePages("listNotificationAttempts", {
    mailboxId: "receiver", messageId: "red", limit: 1,
  }, fixture.store));

  assert.equal(attemptPages.length, 3);
  assert.deepEqual(attemptPages.map((page) => page.data.items.map((attempt) => attempt.attemptId)), [[firstAttemptId], [], [thirdAttemptId]]);
  assert.ok(attemptPages[1].data.nextCursor);
  assert.equal(attemptPages[2].data.nextCursor, null);
  assert.deepEqual(attemptPages.map((page) => page.data.earliestRetainedPosition), ["1", "1", "1"]);
  assert.deepEqual(attemptPages.map((page) => page.data.historyTruncated), [false, false, false]);
  assert.equal(attemptPages[0].data.items[0].outcome, "submitted");
  assert.equal(Object.hasOwn(attemptPages[0].data.items[0], "coverage"), false);
});

test.test("Attempt iteration preserves current retention metadata when history is pruned between pages", async (testContext) => {
  const fixture = await createFixture(testContext, { engine: { attemptHistoryCount: 2 } });

  await fixture.configureRoute();

  const firstAttemptId = await createSettledAttempt(fixture, "red");

  await createSettledAttempt(fixture, "blue");

  const iterator = iteratePages("listNotificationAttempts", { mailboxId: "receiver", messageId: "red", limit: 1 }, fixture.store);
  const first = (await iterator.next()).value;

  assert.deepEqual(first.data.items.map((attempt) => attempt.attemptId), [firstAttemptId]);
  assert.equal(first.data.upperPosition, "2");
  assert.equal(first.data.earliestRetainedPosition, "1");
  assert.equal(first.data.historyTruncated, false);
  assert.ok(first.data.nextCursor);

  await createSettledAttempt(fixture, "red");

  const remaining = await collectPages(iterator);

  assert.equal(remaining.length, 1);
  assert.deepEqual(remaining[0].data.items, []);
  assert.equal(remaining[0].data.nextCursor, null);
  assert.equal(remaining[0].data.upperPosition, "2");
  assert.equal(remaining[0].data.earliestRetainedPosition, "2");
  assert.equal(remaining[0].data.historyTruncated, true);
});

test.test("Invalid helper options and unsupported operations fail before accessing storage", async () => {
  let accessCount = 0;
  const inaccessibleStore = {
    read() { accessCount += 1; throw new Error("Unexpected read"); },
    transact() { accessCount += 1; throw new Error("Unexpected mutation"); },
  };

  for (const operation of ["sendMessage", "createMailbox", "deleteInboxMessages", "getInboxMessage", "unknownOperation"]) {
    const pages = await collectPages(iteratePages(operation, {
      messageId: "message", recipientAddresses: [{ instanceId: "pagination-test", mailboxId: "receiver" }], body: "Must not be sent",
    }, inaccessibleStore), false);

    assert.equal(pages.length, 1);
    assert.equal(pages[0].operation, operation);
    assert.equal(pages[0].error.code, "INVALID_INPUT");
    assert.equal(pages[0].error.outcome, "noEffect");
  }

  for (const options of [null, [], { maxPages: 0 }, { maxPages: -1 }, { maxPages: 1.5 },
    { maxPages: Number.MAX_SAFE_INTEGER + 1 }, { maxPages: NaN }, { maxPages: Infinity },
    { maxPages: "1" }, { maxPages: undefined }, { unknown: true }]) {
    const pages = await collectPages(iteratePages("listMailboxes", {}, inaccessibleStore, options));

    assert.equal(pages.length, 1);
    assert.equal(pages[0].ok, false);
    assert.equal(pages[0].error.code, "INVALID_INPUT");
  }

  const input = { unknown: true };
  const expected = await execute("listMailboxes", input, inaccessibleStore);
  const invalidInputPages = await collectPages(iteratePages("listMailboxes", input, inaccessibleStore));

  assert.deepEqual(invalidInputPages, [expected]);
  assert.equal(accessCount, 0);
});

test.test("An ordinary first-page error is yielded unchanged and terminates iteration", async (testContext) => {
  const fixture = await createFixture(testContext);
  const input = { mailboxId: "missing", readState: "unread", limit: 1 };
  const expected = await execute("listInboxMessages", input, fixture.store);
  const iterator = iteratePages("listInboxMessages", input, fixture.store);
  const page = (await iterator.next()).value;

  assert.equal(expected.error.code, "MAILBOX_NOT_FOUND");
  assert.deepEqual(page, expected);

  page.ok = true;
  page.data = { nextCursor: "invalid-cursor" };
  assert.equal((await iterator.next()).done, true);
});

test.test("An invalidated continuation is yielded unchanged without restarting the scan", async (testContext) => {
  const fixture = await createFixture(testContext);

  for (const messageId of ["first", "second", "third"]) await fixture.send(messageId);

  const iterator = iteratePages("listInboxMessages", { mailboxId: "receiver", limit: 2 }, fixture.store);
  const first = (await iterator.next()).value;

  assert.equal(first.data.items.length, 2);
  assert.ok(first.data.nextCursor);

  await fixture.call("setInstanceSettings", { settings: { limits: { pageSize: 1, pageSizeMax: 1 } } });

  const expected = await execute("listInboxMessages", { mailboxId: "receiver", cursor: first.data.nextCursor }, fixture.store);
  const failure = (await iterator.next()).value;

  assert.equal(expected.error.code, "CURSOR_INVALID");
  assert.deepEqual(failure, expected);
  assert.equal((await iterator.next()).done, true);
});

test.test("A retryable storage error is yielded once without retrying", async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.send("first");
  await fixture.send("second");

  let readCount = 0;
  let storageUnavailable = false;
  const observedStore = {
    ...fixture.store,
    read(...readArguments) {
      readCount += 1;
      if (storageUnavailable) throw new AgentMailError("STORAGE_UNAVAILABLE", "Temporary storage failure", { source: "test" }, true);
      return fixture.store.read(...readArguments);
    },
  };
  const iterator = iteratePages("listInboxMessages", { mailboxId: "receiver", limit: 1 }, observedStore);
  const first = (await iterator.next()).value;

  assert.equal(first.ok, true);
  assert.ok(first.data.nextCursor);
  storageUnavailable = true;

  const expected = await execute("listInboxMessages", { mailboxId: "receiver", cursor: first.data.nextCursor }, observedStore);
  const beforeFailureReads = readCount;
  const failure = (await iterator.next()).value;

  assert.deepEqual(failure, expected);
  assert.equal(failure.error.retryable, true);
  assert.equal(readCount, beforeFailureReads + 1);
  assert.equal((await iterator.next()).done, true);
  assert.equal(readCount, beforeFailureReads + 1);
});

test.test("Lost notice membership yields NOTICE_UNAVAILABLE instead of broadening the scan", async (testContext) => {
  const fixture = await createFixture(testContext, { engine: { attemptHistoryCount: 1 } });

  await fixture.configureRoute();
  await fixture.send("red");
  await fixture.send("blue");

  const noticeId = await fixture.step();
  const iterator = iteratePages("listInboxMessages", { mailboxId: "receiver", noticeId, limit: 1 }, fixture.store);
  const first = (await iterator.next()).value;

  assert.deepEqual(first.data.items.map((item) => item.messageId), ["red"]);
  assert.ok(first.data.nextCursor);

  await fixture.send("green");
  fixture.advance(5000);
  await fixture.step();

  const expected = await execute("listInboxMessages", { mailboxId: "receiver", cursor: first.data.nextCursor }, fixture.store);
  const failure = (await iterator.next()).value;

  assert.equal(expected.error.code, "NOTICE_UNAVAILABLE");
  assert.deepEqual(failure, expected);
  assert.equal((await iterator.next()).done, true);

  const unfiltered = await fixture.call("listInboxMessages", { mailboxId: "receiver" });

  assert.deepEqual(unfiltered.items.map((item) => item.messageId), ["red", "blue", "green"]);
});

async function collectPages(iterator, validate = true) {
  const pages = [];

  for await (const page of iterator) {
    if (validate) validateSchema(page, getSchema({ operation: page.operation }).operations[page.operation].result);
    pages.push(page);
  }

  return pages;
}

async function createFixture(testContext, settings = {}) {
  const fixtureDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-pagination-"));
  const context = { instanceManifestFilePath: path.join(fixtureDirPath, "instance.json"), defaultMailboxId: "receiver" };
  let now = Date.parse("2030-01-01T00:00:00.000Z");
  let requestNumber = 0;

  const creation = await execute("createInstance", {
    instanceId: "pagination-test",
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

      const operationInput = mutationOperations.has(operation) ? { requestId: `pagination-${requestNumber}`, ...input } : input;
      const result = await execute(operation, operationInput, store, { clock: () => now });

      assert.equal(result.ok, true, JSON.stringify(result.error));
      return result.data;
    },
    send(messageId) {
      return fixture.call("sendMessage", { messageId, recipientAddresses: [{ instanceId: "pagination-test", mailboxId: "receiver" }], body: "Pagination fixture message" });
    },
    async configureRoute() {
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
    },
    async step() {
      let attemptId;
      const result = await stepEngine(store, { inspectionExecutableFilePath: process.execPath }, {
        clock: () => now,
        random: () => 1,
        deliver: async (_action, notice) => {
          attemptId = notice.noticeId;
          return submitted;
        },
      });

      assert.equal(result.attemptsStarted, 1);
      assert.equal(result.attemptsSettled, 1);
      return attemptId;
    },
  };

  await fixture.call("createMailbox", { mailboxId: "receiver" });
  return fixture;
}

async function createSettledAttempt(fixture, messageId) {
  await fixture.send(messageId);
  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: [messageId], readState: "unread" });
  fixture.advance(5000);

  const attemptId = await fixture.step();

  await fixture.call("setReadState", { mailboxId: "receiver", messageIds: [messageId], readState: "read" });
  return attemptId;
}
