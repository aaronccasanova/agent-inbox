import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";
import * as url from "node:url";

import * as core from "../../core/dist/index.mjs";

const repositoryDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../..");
const executableFilePath = path.join(repositoryDirPath, "packages/cli/dist/index.mjs");
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_INBOX_")));

test.test("CLI startup read failure reports committed ownership before any started event", async (testContext) => {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-inbox-engine-startup-"));
  const manifestFilePath = path.join(temporaryDirPath, "instance.json");
  const databaseFilePath = path.join(temporaryDirPath, "state.sqlite");
  const preloadFilePath = path.join(temporaryDirPath, "fail-startup-read.mjs");

  testContext.after(() => fs.rmSync(temporaryDirPath, { recursive: true, force: true }));

  const creationResult = await core.createInstance({
    instanceId: "startup-error",
    manifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath } },
  });

  assert.equal(creationResult.ok, true, JSON.stringify(creationResult));

  const initialExecution = runCli(["engine", "status", "--instance", manifestFilePath]);

  assert.equal(initialExecution.status, 0);
  assert.equal(initialExecution.result.data.status, "stopped");
  assert.equal(initialExecution.result.data.ownerEpoch, "0");
  assert.equal(initialExecution.result.data.ownerId, null);

  fs.writeFileSync(preloadFilePath, `
import * as sqlite from "node:sqlite";

const executeSql = sqlite.DatabaseSync.prototype.exec;
const prepareStatement = sqlite.DatabaseSync.prototype.prepare;
let writing = false;
let committed = false;

sqlite.DatabaseSync.prototype.exec = function (statement, ...options) {
  const result = executeSql.call(this, statement, ...options);

  if (statement === "BEGIN IMMEDIATE") writing = true;
  if (statement === "COMMIT" && writing) committed = true;
  if (statement === "COMMIT" || statement === "ROLLBACK") writing = false;

  return result;
};

sqlite.DatabaseSync.prototype.prepare = function (statement, ...options) {
  if (committed && statement === "SELECT content FROM state WHERE id = 1") {
    throw new Error("Private injected startup diagnostic");
  }

  return prepareStatement.call(this, statement, ...options);
};
`);

  const startupExecution = runCli(["engine", "run", "--instance", manifestFilePath], ["--import", preloadFilePath]);

  assert.equal(startupExecution.status, 4);
  assert.equal(startupExecution.result.operation, "runEngine");
  assert.equal(startupExecution.result.ok, false);
  assert.equal(startupExecution.result.data, null);
  assert.equal(startupExecution.result.error.code, "STORAGE_UNAVAILABLE");
  assert.equal(startupExecution.result.error.retryable, true);
  assert.equal(startupExecution.result.error.outcome, "unknown");
  assert.equal(startupExecution.result.error.details.startupPhase, "initialization");
  assert.equal(startupExecution.result.error.details.acquisitionOutcome, "committed");
  assert.equal(startupExecution.result.error.details.expectedOwnerEpoch, "1");
  assert.equal(startupExecution.result.error.details.statusOperation, "getEngineStatus");
  assert.equal(startupExecution.stdout.includes("Private injected startup diagnostic"), false);

  const statusExecution = runCli(["engine", "status", "--instance", manifestFilePath]);

  assert.equal(statusExecution.status, 0);
  assert.equal(statusExecution.result.data.status, "running");
  assert.equal(statusExecution.result.data.ownerEpoch, "1");
  assert.equal(statusExecution.result.data.ownerId, startupExecution.result.error.details.expectedOwnerId);

  const retryExecution = runCli(["engine", "run", "--instance", manifestFilePath]);

  assert.equal(retryExecution.result.ok, false);
  assert.equal(retryExecution.result.error.code, "ENGINE_BUSY");
  assert.equal(retryExecution.result.error.outcome, "noEffect");
  assert.equal(retryExecution.result.error.details.reason, "activeCompetingOwner");
  assert.equal(retryExecution.result.error.details.startupPhase, "acquisition");
  assert.equal(retryExecution.result.error.details.acquisitionOutcome, "notCommitted");
  assert.equal(retryExecution.result.error.details.observedOwnerId, statusExecution.result.data.ownerId);
});

function runCli(arguments_, nodeArguments = []) {
  const execution = childProcess.spawnSync(process.execPath, ["--no-warnings", ...nodeArguments, executableFilePath, ...arguments_], {
    env: environment,
    encoding: "utf8",
    timeout: 5000,
    killSignal: "SIGKILL",
  });

  assert.equal(execution.error, undefined, execution.stderr);
  assert.ok(execution.stdout.trim(), execution.stderr);

  // Parsing one JSON document also rejects an unexpected started envelope.
  return { ...execution, result: JSON.parse(execution.stdout) };
}
