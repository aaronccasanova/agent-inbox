import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as stream from "node:stream";
import * as test from "node:test";
import * as url from "node:url";

import * as core from "../../core/dist/index.mjs";

import { renderResult, writeResults } from "../src/write-results.mjs";

const repositoryDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../..");
const executableFilePath = path.join(repositoryDirPath, "packages/cli/dist/index.mjs");
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_MAIL_")));

await test.test("CLI traversal preserves empty filtered pages, max-page cursors, JSON input, and single-page defaults", async (testContext) => {
  const fixture = await createFixture(testContext);

  for (const messageId of ["red", "blue"]) {
    await fixture.call("sendMessage", { messageId, recipientAddresses: [{ instanceId: "pagination", mailboxId: "recipient" }], body: messageId });
  }

  await fixture.call("setReadState", { requestId: "read-red", mailboxId: "recipient", messageIds: ["red"], readState: "read" });

  const arguments_ = ["inbox", "list", "--mailbox", "recipient", "--read-state", "unread", "--limit", "1"];
  const singlePage = fixture.run(arguments_);
  const allPages = fixture.run([...arguments_, "--pages", "all"]);
  const limitedPages = fixture.run([...arguments_, "--pages", "1"]);

  assert.equal(singlePage.status, 0, singlePage.stderr);
  assert.equal(singlePage.results.length, 1);
  assert.deepEqual(singlePage.results[0].data.items, []);
  assert.ok(singlePage.results[0].data.nextCursor);
  assert.equal(allPages.status, 0, allPages.stderr);
  assert.deepEqual(allPages.results.map((result) => result.data.items.map((message) => message.messageId)), [[], ["blue"]]);
  assert.equal(allPages.results[1].data.nextCursor, null);
  assert.equal(limitedPages.status, 0, limitedPages.stderr);
  assert.deepEqual(limitedPages.results, singlePage.results.map((result) => ({ ...result, data: { ...result.data, evaluatedAt: limitedPages.results[0].data.evaluatedAt } })));

  const resumed = fixture.run(["inbox", "list", "--pages", "all", "--input", "-"], { mailboxId: "recipient", cursor: limitedPages.results[0].data.nextCursor });
  const jsonPages = fixture.run(["inbox", "list", "--pages", "2", "--input", "-"], { mailboxId: "recipient", readState: "unread", limit: 1 });
  const terminalEmpty = fixture.run(["inbox", "list", "--pages", "all", "--input", "-"], { mailboxId: "recipient", readState: "read", limit: 1 });

  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(resumed.results.map((result) => result.data.items.map((message) => message.messageId)), [["blue"]]);
  assert.equal(resumed.results[0].data.nextCursor, null);
  assert.equal(jsonPages.status, 0, jsonPages.stderr);
  assert.deepEqual(jsonPages.results.map((result) => result.data.items.map((message) => message.messageId)), [[], ["blue"]]);
  assert.equal(terminalEmpty.status, 0, terminalEmpty.stderr);
  assert.deepEqual(terminalEmpty.results.map((result) => result.data.items.map((message) => message.messageId)), [["red"], []]);
  assert.equal(terminalEmpty.results[1].data.nextCursor, null);

  const textPages = fixture.run([...arguments_, "--pages", "all", "--format", "text"]);

  assert.equal(textPages.status, 0, textPages.stderr);
  assert.equal(textPages.stdout.match(/listInboxMessages: ok\n/g).length, 2);
  assert.match(textPages.stdout, /"messageId": "blue"/);
  assert.match(textPages.stdout, /"items": \[\]/);
});

await test.test("CLI mailbox and message-filtered attempt traversal retain their ordinary page envelopes", async (testContext) => {
  const fixture = await createFixture(testContext);

  for (const mailboxId of ["third", "fourth"]) await fixture.call("createMailbox", { mailboxId });

  const mailboxPages = fixture.run(["mailbox", "list", "--pages", "all", "--input", "-"], { limit: 1 });
  const cappedPages = fixture.run(["mailbox", "list", "--pages", "3", "--limit", "1"]);
  const largestCap = fixture.run(["mailbox", "list", "--pages", "9007199254740991", "--limit", "1"]);

  assert.equal(mailboxPages.status, 0, mailboxPages.stderr);
  assert.deepEqual(mailboxPages.results.map((result) => result.data.items[0].mailboxId), ["sender", "recipient", "third", "fourth"]);
  assert.ok(mailboxPages.results.every((result) => result.operation === "listMailboxes"));
  assert.equal(mailboxPages.results[3].data.nextCursor, null);
  assert.equal(cappedPages.status, 0, cappedPages.stderr);
  assert.deepEqual(cappedPages.results.map((result) => result.data.items[0].mailboxId), ["sender", "recipient", "third"]);
  assert.ok(cappedPages.results[2].data.nextCursor);
  assert.equal(largestCap.status, 0, largestCap.stderr);
  assert.deepEqual(largestCap.results.map((result) => result.data.items[0].mailboxId), ["sender", "recipient", "third", "fourth"]);
  assert.equal(largestCap.results[3].data.nextCursor, null);

  const resumedPages = fixture.run(["mailbox", "list", "--pages=all", "--cursor", cappedPages.results[2].data.nextCursor]);

  assert.equal(resumedPages.status, 0, resumedPages.stderr);
  assert.deepEqual(resumedPages.results.map((result) => result.data.items[0].mailboxId), ["fourth"]);
  assert.equal(resumedPages.results[0].data.nextCursor, null);

  await fixture.call("configureRoute", { requestId: "route", mailboxId: "recipient", action: { kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.stdin.resume()"], workingDirPath: fixture.tempDirPath } });
  await fixture.call("setRouteEnabled", { requestId: "enable", mailboxId: "recipient", enabled: true });

  for (const messageId of ["red", "blue"]) {
    await fixture.call("sendMessage", { messageId, recipientAddresses: [{ instanceId: "pagination", mailboxId: "recipient" }], body: messageId });

    const result = await fixture.call("stepEngine", { inspectionExecutableFilePath: executableFilePath }, { deliver: async () => ({ outcome: "submitted", code: null, diagnostic: null, diagnosticTruncated: false }), random: () => 1 });

    assert.equal(result.data.attemptsSettled, 1);
    await fixture.call("setReadState", { requestId: `read-${messageId}`, mailboxId: "recipient", messageIds: [messageId], readState: "read" });
  }

  const attemptPages = fixture.run(["notification", "attempts", "--mailbox", "recipient", "--message-id", "blue", "--limit", "1", "--pages", "all"]);
  const attemptJsonPages = fixture.run(["notification", "attempts", "--pages", "all", "--input", "-"], { mailboxId: "recipient", messageId: "blue", limit: 1 });
  const noMatches = fixture.run(["notification", "attempts", "--mailbox", "recipient", "--message-id", "unknown", "--limit", "1", "--pages", "all"]);

  for (const execution of [attemptPages, attemptJsonPages]) {
    assert.equal(execution.status, 0, execution.stderr);
    assert.deepEqual(execution.results.map((result) => result.data.items.map((attempt) => attempt.position)), [[], ["2"]]);
    assert.ok(execution.results.every((result) => result.operation === "listNotificationAttempts"));
    assert.equal(execution.results[1].data.nextCursor, null);
  }

  assert.equal(noMatches.status, 0, noMatches.stderr);
  assert.deepEqual(noMatches.results.map((result) => result.data.items), [[], []]);
  assert.equal(noMatches.results[1].data.nextCursor, null);
});

await test.test("CLI traversal rejects invalid adapter flags and preserves operation errors", async (testContext) => {
  const fixture = await createFixture(testContext);
  const invalidArguments = [
    ["inbox", "list", "--pages"],
    ["inbox", "list", "--pages", "0"],
    ["inbox", "list", "--pages", "-1"],
    ["inbox", "list", "--pages", "1.5"],
    ["inbox", "list", "--pages", "9007199254740992"],
    ["inbox", "list", "--pages", "ALL"],
    ["inbox", "list", "--pages", "true"],
    ["inbox", "list", "--pages", "1e3"],
    ["inbox", "list", "--pages="],
    ["inbox", "list", "--pages", "all", "--pages", "all"],
    ["inbox", "list", "--pages", "1", "--pages", "all"],
    ["inbox", "get", "--pages", "1"],
    ["version", "--pages", "all"],
    ["mailbox", "list", "--pages", "all", "--input", "-", "--limit", "1"],
    ["inbox", "list", "--all-pages"],
    ["inbox", "list", "--all-pages=true"],
    ["inbox", "list", "--max-pages", "1"],
    ["inbox", "list", "--pages", "all", "--max-pages", "1"],
  ];

  for (const arguments_ of invalidArguments) {
    const execution = fixture.run(arguments_, {});

    assert.equal(execution.status, 2, execution.stdout);
    assert.equal(execution.results.length, 1);
    assert.equal(execution.results[0].error.code, "INVALID_INPUT");
  }

  for (const [input, errorCode] of [
    [{ mailboxId: "missing" }, "MAILBOX_NOT_FOUND"],
    [{ mailboxId: "recipient", cursor: "invalid" }, "CURSOR_INVALID"],
    [{ mailboxId: "recipient", pages: "all" }, "INVALID_INPUT"],
    [{ mailboxId: "recipient", allPages: true }, "INVALID_INPUT"],
    [{ mailboxId: "recipient", maxPages: 1 }, "INVALID_INPUT"],
  ]) {
    const execution = fixture.run(["inbox", "list", "--pages", "all", "--input", "-"], input);

    assert.equal(execution.status, 2, execution.stdout);
    assert.equal(execution.results.length, 1);
    assert.equal(execution.results[0].error.code, errorCode);
  }

  const help = childProcess.spawnSync(process.execPath, [executableFilePath, "inbox", "list", "--help"], { env: environment, encoding: "utf8", timeout: 10000 });

  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--pages <count\|all>/);
  assert.doesNotMatch(help.stdout, /--all-pages|--max-pages/);
});

await test.test("CLI traversal stops on closed output and retains standard SIGTERM behavior", async (testContext) => {
  const fixture = await createFixture(testContext);

  for (let mailboxNumber = 0; mailboxNumber < 100; mailboxNumber += 1) {
    await fixture.call("createMailbox", { mailboxId: `mailbox-${mailboxNumber}` });
  }

  for (const interruption of ["close", "signal"]) {
    const processHandle = childProcess.spawn(process.execPath, [executableFilePath, "mailbox", "list", "--instance", fixture.context.instanceManifestFilePath, "--limit", "1", "--pages", "all"], { env: environment, stdio: ["ignore", "pipe", "pipe"] });
    let receivedOutput = false;
    let stderr = "";
    const timeout = setTimeout(() => processHandle.kill("SIGKILL"), 5000);
    const completion = new Promise((resolve, reject) => {
      processHandle.once("error", reject);
      processHandle.once("close", (exitCode, signal) => resolve({ exitCode, signal }));
    });

    processHandle.stderr.on("data", (chunk) => { stderr += chunk; });
    processHandle.stdout.once("data", () => {
      receivedOutput = true;

      if (interruption === "close") processHandle.stdout.destroy();
      else processHandle.kill("SIGTERM");
    });

    try {
      const completionResult = await completion;

      assert.equal(receivedOutput, true, stderr);
      assert.deepEqual(completionResult, interruption === "close" ? { exitCode: 4, signal: null } : { exitCode: null, signal: "SIGTERM" }, stderr);
      assert.doesNotMatch(stderr, /Unhandled 'error' event/);
    } finally {
      clearTimeout(timeout);
    }
  }
});

await test.test("Traversal output waits for slow writes and stops pulling pages after closure", async () => {
  const writeCallbacks = [];
  const chunks = [];
  let reads = 0;
  let returned = false;
  const output = new stream.Writable({ highWaterMark: 1, write(chunk, _encoding, callback) { chunks.push(chunk.toString()); writeCallbacks.push(callback); } });

  async function* iterateResults() {
    try {
      for (let pageNumber = 1; pageNumber <= 3; pageNumber += 1) {
        reads += 1;
        yield createPage(pageNumber);
      }
    } finally {
      returned = true;
    }
  }

  const completion = writeResults(iterateResults(), "json", output);

  await new Promise(setImmediate);
  assert.equal(reads, 1);
  assert.equal(output.writableNeedDrain, true);
  writeCallbacks.shift()();
  await new Promise(setImmediate);
  assert.equal(reads, 2);
  output.destroy();
  assert.equal(await completion, 4);
  assert.equal(reads, 2);
  assert.equal(returned, true);
  assert.deepEqual(chunks.map((chunk) => JSON.parse(chunk).data.items[0].mailboxId), ["mailbox-1", "mailbox-2"]);
});

await test.test("Traversal output handles broken and already closed streams without pulling further pages", async () => {
  for (const initiallyClosed of [false, true]) {
    let reads = 0;
    const output = new stream.Writable({ write(_chunk, _encoding, callback) { callback(Object.assign(new Error("Broken pipe"), { code: "EPIPE" })); } });

    if (initiallyClosed) {
      const closed = new Promise((resolve) => output.once("close", resolve));

      output.destroy();
      await closed;
    }

    async function* iterateResults() {
      for (let pageNumber = 1; pageNumber <= 3; pageNumber += 1) {
        reads += 1;
        yield createPage(pageNumber);
      }
    }

    assert.equal(await writeResults(iterateResults(), "json", output), 4);
    assert.equal(reads, initiallyClosed ? 0 : 1);
  }
});

await test.test("Traversal output preserves successful pages before an error and shares the text renderer", async () => {
  const firstPage = createPage(1);

  for (const [errorCode, outcome, expectedExitCode] of [["CURSOR_INVALID", "noEffect", 2], ["STORAGE_UNAVAILABLE", "unknown", 4], ["DEADLINE_EXCEEDED", "noEffect", 5]]) {
    const errorResult = { ...firstPage, ok: false, data: null, error: { code: errorCode, message: "Page read failed", outcome, retryable: false, details: {} } };
    const chunks = [];
    const output = new stream.Writable({ write(chunk, _encoding, callback) { chunks.push(chunk.toString()); callback(); } });

    async function* iterateResults() {
      yield firstPage;
      yield errorResult;
    }

    assert.equal(await writeResults(iterateResults(), "text", output), expectedExitCode);
    assert.deepEqual(chunks, [renderResult(firstPage, "text"), renderResult(errorResult, "text")]);
  }
});

async function createFixture(testContext) {
  const tempDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-cli-pages-"));
  const context = { instanceManifestFilePath: path.join(tempDirPath, "instance.json"), defaultMailboxId: "sender" };
  let now = Date.now();

  testContext.after(() => fs.rmSync(tempDirPath, { recursive: true, force: true }));

  const creation = await core.execute("createInstance", { instanceId: "pagination", manifestFilePath: context.instanceManifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath: path.join(tempDirPath, "data.sqlite") } } });

  assert.equal(creation.ok, true, JSON.stringify(creation));

  const fixture = {
    tempDirPath,
    context,
    async call(operation, input, options = {}) {
      now += 5000;

      const result = await core.execute(operation, input, context, { clock: () => now, ...options });

      assert.equal(result.ok, true, JSON.stringify(result));
      return result;
    },
    run(arguments_, input) {
      const execution = childProcess.spawnSync(process.execPath, [executableFilePath, ...arguments_, "--instance", context.instanceManifestFilePath], { env: environment, input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8", timeout: 10000 });

      assert.equal(execution.error, undefined, `${execution.error}\n${execution.stderr}`);
      assert.ok(execution.stdout.trim(), execution.stderr);

      return { ...execution, results: arguments_.includes("text") ? [] : execution.stdout.trim().split("\n").map((line) => JSON.parse(line)) };
    },
  };

  for (const mailboxId of ["sender", "recipient"]) await fixture.call("createMailbox", { mailboxId });

  return fixture;
}

function createPage(pageNumber) {
  return { version: 2, operation: "listMailboxes", instanceId: "pagination", requestId: null, ok: true, data: { items: [{ mailboxId: `mailbox-${pageNumber}` }], nextCursor: "continued", upperPosition: "3", evaluatedAt: "2030-01-01T00:00:00.000Z" }, error: null, replayed: false };
}
