import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";

import { cliFilePath, createFixture } from "../../../tests/helpers.mjs";

import { execute, iteratePages } from "../src/index.mjs";

const listCases = [
  { operation: "listMailboxes", command: ["mailbox", "list"], input: {} },
  { operation: "listInboxMessages", command: ["inbox", "list"], input: { mailboxId: "participant" } },
  { operation: "listOutboxMessages", command: ["outbox", "list"], input: { mailboxId: "participant" } },
  { operation: "listNotificationAttempts", command: ["notification", "attempts"], input: { mailboxId: "participant" } },
];
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_MAIL_")));

test.test("All list cursors survive ordinary reopen but reject restored recovery generations through API and CLI", async (testContext) => {
  const fixture = await createFixture(testContext, { schedule: { minimumIntervalMs: 100, repeatDelaysMs: [1000], jitterMinimumRatio: 1 } });
  let now = Date.now();
  const options = { clock: () => now, random: () => 1, deliver: async () => ({ outcome: "submitted" }) };

  requireSuccess(await fixture.call("createMailbox", { mailboxId: "participant" }));
  requireSuccess(await fixture.call("configureRoute", {
    requestId: "configure-route", mailboxId: "participant",
    action: { kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.stdin.resume()"], workingDirPath: fixture.directoryPath },
  }));
  requireSuccess(await fixture.call("setRouteEnabled", { requestId: "enable-route", mailboxId: "participant", enabled: true }));
  requireSuccess(await fixture.call("sendMessage", { messageId: "first", recipientAddresses: [{ instanceId: fixture.input.instanceId, mailboxId: "participant" }], body: "before backup" }, options));
  const firstStep = requireSuccess(await fixture.call("stepEngine", { inspectionExecutableFilePath: cliFilePath }, options));

  assert.equal(firstStep.attemptsSettled, 1);
  const olderBackupManifestFilePath = createBackup(fixture, "older");

  now += 1000;
  requireSuccess(await fixture.call("createMailbox", { mailboxId: "later-participant" }));
  requireSuccess(await fixture.call("sendMessage", { messageId: "second", recipientAddresses: [{ instanceId: fixture.input.instanceId, mailboxId: "participant" }], body: "after backup" }, options));
  const secondStep = requireSuccess(await fixture.call("stepEngine", { inspectionExecutableFilePath: cliFilePath }, options));

  assert.equal(secondStep.attemptsSettled, 1);
  const currentBackupManifestFilePath = createBackup(fixture, "current");
  const originalInstance = requireSuccess(await fixture.call("getInstance", {}));
  const olderContext = await restoreBackup(fixture, olderBackupManifestFilePath, "restored-older");
  const currentContext = await restoreBackup(fixture, currentBackupManifestFilePath, "restored-current");
  const siblingContext = await restoreBackup(fixture, currentBackupManifestFilePath, "restored-sibling");

  for (const context of [olderContext, currentContext, siblingContext]) {
    const instance = requireSuccess(await execute("getInstance", {}, context));

    assert.notEqual(instance.recoveryGeneration, originalInstance.recoveryGeneration);
    assert.equal(instance.recoveryBlocked, true);
  }

  for (const listCase of listCases) {
    await testContext.test(listCase.operation, async () => {
      const firstPage = requireSuccess(await fixture.call(listCase.operation, { ...listCase.input, limit: 1 }));

      assert.equal(firstPage.items.length, 1);
      assert.equal(firstPage.upperPosition, "2");
      assert.equal(typeof firstPage.nextCursor, "string");
      const continuation = { ...listCase.input, cursor: firstPage.nextCursor };
      const originalContinuation = requireSuccess(await fixture.call(listCase.operation, continuation));
      const reopenedExecution = runCli(listCase, fixture.context, firstPage.nextCursor);

      assert.equal(originalContinuation.items.length, 1);
      assert.equal(originalContinuation.nextCursor, null);
      assert.equal(reopenedExecution.status, 0, reopenedExecution.stdout);
      assert.deepEqual(reopenedExecution.result.data.items, originalContinuation.items);
      assert.equal(reopenedExecution.result.data.upperPosition, "2");
      assert.equal(reopenedExecution.result.data.nextCursor, null);

      for (const context of [olderContext, currentContext]) {
        const invalidResult = await execute(listCase.operation, continuation, context);

        assert.equal(invalidResult.ok, false);
        assert.equal(invalidResult.error.code, "CURSOR_INVALID");
        assert.equal(invalidResult.error.outcome, "noEffect");
        assert.equal(invalidResult.error.retryable, false);
        const traversalResults = [];

        for await (const result of iteratePages(listCase.operation, continuation, context)) traversalResults.push(result);

        assert.deepEqual(traversalResults, [invalidResult]);
        const invalidExecution = runCli(listCase, context, firstPage.nextCursor);

        assert.equal(invalidExecution.status, 2, invalidExecution.stdout);
        assert.deepEqual(invalidExecution.result, invalidResult);
      }

      const olderPage = requireSuccess(await execute(listCase.operation, listCase.input, olderContext));

      assert.equal(olderPage.items.length, 1);
      assert.equal(olderPage.upperPosition, "1");
      assert.equal(olderPage.nextCursor, null);
      const restoredPage = requireSuccess(await execute(listCase.operation, { ...listCase.input, limit: 1 }, currentContext));
      const restoredContinuation = requireSuccess(await execute(listCase.operation, { ...listCase.input, cursor: restoredPage.nextCursor }, currentContext));
      const restoredReopenedExecution = runCli(listCase, currentContext, restoredPage.nextCursor);

      assert.equal(restoredPage.items.length, 1);
      assert.equal(typeof restoredPage.nextCursor, "string");
      assert.equal(restoredContinuation.items.length, 1);
      assert.equal(restoredContinuation.nextCursor, null);
      assert.equal(restoredReopenedExecution.status, 0, restoredReopenedExecution.stdout);
      assert.deepEqual(restoredReopenedExecution.result.data.items, restoredContinuation.items);
      assert.equal((await execute(listCase.operation, { ...listCase.input, cursor: restoredPage.nextCursor }, siblingContext)).error.code, "CURSOR_INVALID");
      assert.equal((await execute(listCase.operation, { ...listCase.input, cursor: restoredPage.nextCursor }, fixture.context)).error.code, "CURSOR_INVALID");
      assert.deepEqual(requireSuccess(await fixture.call(listCase.operation, continuation)).items, originalContinuation.items);
    });
  }
});

function createBackup(fixture, name) {
  const databaseFilePath = path.join(fixture.directoryPath, `${name}.sqlite`);
  const manifestFilePath = path.join(fixture.directoryPath, `${name}.json`);
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath);

  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    database.close();
  }

  fs.copyFileSync(fixture.databaseFilePath, databaseFilePath);
  const manifest = JSON.parse(fs.readFileSync(fixture.context.instanceManifestFilePath, "utf8"));

  manifest.storage.options.databaseFilePath = databaseFilePath;
  fs.writeFileSync(manifestFilePath, JSON.stringify(manifest));

  return manifestFilePath;
}

async function restoreBackup(fixture, sourceManifestFilePath, name) {
  const context = { instanceManifestFilePath: path.join(fixture.directoryPath, `${name}.json`) };

  requireSuccess(await execute("restoreInstance", {
    sourceManifestFilePath, targetManifestFilePath: context.instanceManifestFilePath,
    targetDatabaseFilePath: path.join(fixture.directoryPath, `${name}.sqlite`),
  }));

  return context;
}

function runCli(listCase, context, cursor) {
  const arguments_ = ["--no-warnings", cliFilePath, ...listCase.command, "--instance", context.instanceManifestFilePath, "--cursor", cursor, "--pages", "all"];

  if (listCase.input.mailboxId) arguments_.push("--mailbox", listCase.input.mailboxId);
  const execution = childProcess.spawnSync(process.execPath, arguments_, { env: environment, encoding: "utf8", timeout: 10000 });

  assert.equal(execution.error, undefined, execution.stderr);
  assert.ok(execution.stdout.trim(), execution.stderr);

  return { ...execution, result: JSON.parse(execution.stdout) };
}

function requireSuccess(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error));

  return result.data;
}
