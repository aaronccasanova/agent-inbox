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
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_MAIL_")));

test.test("CLI reports acquisition before a failed first loop read and retains the prior reconciliation epoch", async (testContext) => {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-engine-startup-"));
  const manifestFilePath = path.join(temporaryDirPath, "instance.json");
  const databaseFilePath = path.join(temporaryDirPath, "state.sqlite");
  const preloadFilePath = path.join(temporaryDirPath, "fail-first-loop-read.mjs");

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
  assert.equal(initialExecution.result.data.lastReconciliationOwnerEpoch, null);

  const stepExecution = runCli(["engine", "step", "--instance", manifestFilePath]);

  assert.equal(stepExecution.status, 0);
  assert.equal(stepExecution.result.data.engineObservation.lastReconciliationOwnerEpoch, "1");
  assert.ok(stepExecution.result.data.engineObservation.lastReconciliationAt);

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
  assert.equal(startupExecution.results.length, 2);
  assert.equal(startupExecution.results[0].operation, "startEngine");
  assert.equal(startupExecution.results[0].ok, true);
  assert.equal(startupExecution.results[0].data.event, "started");

  const startedObservation = startupExecution.results[0].data.engineObservation;

  assert.equal(startedObservation.status, "running");
  assert.equal(startedObservation.ownerEpoch, "2");
  assert.equal(startedObservation.lastReconciliationOwnerEpoch, "1");
  assert.equal(startedObservation.lastReconciliationAt, stepExecution.result.data.engineObservation.lastReconciliationAt);

  assert.equal(startupExecution.result.operation, "startEngine");
  assert.equal(startupExecution.result.ok, false);
  assert.equal(startupExecution.result.data, null);
  assert.equal(startupExecution.result.error.code, "STORAGE_UNAVAILABLE");
  assert.equal(startupExecution.result.error.retryable, true);
  assert.equal(startupExecution.result.error.outcome, "unknown");
  assert.equal(startupExecution.result.error.details.startupPhase, undefined);
  assert.deepEqual(startupExecution.result.error.details.attemptIds, []);
  assert.equal(startupExecution.result.error.details.acquisitionOutcome, "committed");
  assert.equal(startupExecution.result.error.details.expectedOwnerEpoch, startedObservation.ownerEpoch);
  assert.equal(startupExecution.result.error.details.expectedOwnerId, startedObservation.ownerId);
  assert.equal(startupExecution.result.error.details.statusOperation, "getEngineStatus");
  assert.equal(startupExecution.stdout.includes("Private injected startup diagnostic"), false);

  const statusExecution = runCli(["engine", "status", "--instance", manifestFilePath]);

  assert.equal(statusExecution.status, 0);
  assert.equal(statusExecution.result.data.status, "running");
  assert.equal(statusExecution.result.data.ownerEpoch, startedObservation.ownerEpoch);
  assert.equal(statusExecution.result.data.ownerId, startedObservation.ownerId);
  assert.equal(statusExecution.result.data.lastReconciliationOwnerEpoch, "1");
  assert.equal(statusExecution.result.data.lastReconciliationAt, startedObservation.lastReconciliationAt);

  const retryExecution = runCli(["engine", "run", "--instance", manifestFilePath]);

  assert.equal(retryExecution.status, 5);
  assert.equal(retryExecution.results.length, 1);
  assert.equal(retryExecution.result.ok, false);
  assert.equal(retryExecution.result.error.code, "ENGINE_BUSY");
  assert.equal(retryExecution.result.error.outcome, "noEffect");
  assert.equal(retryExecution.result.error.details.reason, "activeCompetingOwner");
  assert.equal(retryExecution.result.error.details.startupPhase, "acquisition");
  assert.equal(retryExecution.result.error.details.acquisitionOutcome, "notCommitted");
  assert.equal(retryExecution.result.error.details.observedOwnerId, statusExecution.result.data.ownerId);
});

for (const command of ["step", "run"]) {
  test.test(`CLI engine ${command} preserves the primary failure when database close also fails`, async (testContext) => {
    const errors = [];

    for (const failClose of [false, true]) {
      const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-engine-cleanup-"));
      const manifestFilePath = path.join(temporaryDirPath, "instance.json");
      const databaseFilePath = path.join(temporaryDirPath, "state.sqlite");
      const preloadFilePath = path.join(temporaryDirPath, "fail-read-and-close.mjs");
      const markerFilePath = path.join(temporaryDirPath, "injected-faults");

      testContext.after(() => fs.rmSync(temporaryDirPath, { recursive: true, force: true }));

      const creationResult = await core.createInstance({
        instanceId: "cleanup-error",
        manifestFilePath,
        storage: { driver: "sqlite", options: { databaseFilePath } },
      });

      assert.equal(creationResult.ok, true, JSON.stringify(creationResult));

      fs.writeFileSync(preloadFilePath, `
import * as fs from "node:fs";
import * as sqlite from "node:sqlite";

const executeSql = sqlite.DatabaseSync.prototype.exec;
const prepareStatement = sqlite.DatabaseSync.prototype.prepare;
const closeDatabase = sqlite.DatabaseSync.prototype.close;
const writingDatabases = new WeakSet();
let engineDatabase;
let failedDatabase;

sqlite.DatabaseSync.prototype.exec = function (statement, ...options) {
  const result = executeSql.call(this, statement, ...options);

  if (statement === "BEGIN IMMEDIATE") writingDatabases.add(this);
  if (statement === "COMMIT" && writingDatabases.has(this)) engineDatabase ??= this;
  if (statement === "COMMIT" || statement === "ROLLBACK") writingDatabases.delete(this);

  return result;
};

sqlite.DatabaseSync.prototype.prepare = function (statement, ...options) {
  if (!failedDatabase && this === engineDatabase && statement === "SELECT content FROM state WHERE id = 1") {
    failedDatabase = this;
    fs.appendFileSync(${JSON.stringify(markerFilePath)}, "read\\n");
    throw new Error("Private injected primary diagnostic");
  }

  return prepareStatement.call(this, statement, ...options);
};

sqlite.DatabaseSync.prototype.close = function (...options) {
  const result = closeDatabase.call(this, ...options);

  if (this !== failedDatabase) return result;

  fs.appendFileSync(${JSON.stringify(markerFilePath)}, "closed\\n");

  if (${failClose}) throw new Error("Private injected cleanup diagnostic");

  return result;
};
`);

      const execution = runCli(["engine", command, "--instance", manifestFilePath], ["--import", preloadFilePath]);

      assert.equal(fs.readFileSync(markerFilePath, "utf8"), "read\nclosed\n");
      assert.equal(execution.status, 4);
      assert.equal(execution.results.length, command === "run" ? 2 : 1);
      assert.equal(execution.result.operation, command === "run" ? "startEngine" : "stepEngine");
      assert.equal(execution.result.ok, false);
      assert.equal(execution.result.data, null);
      assert.equal(execution.result.error.code, "STORAGE_UNAVAILABLE");
      assert.equal(execution.result.error.retryable, true);
      assert.equal(execution.result.error.outcome, "unknown");
      assert.equal(execution.result.error.details.startupPhase, undefined);
      assert.equal(execution.result.error.details.acquisitionOutcome, "committed");
      assert.equal(execution.result.error.details.expectedOwnerEpoch, "1");
      assert.equal(execution.result.error.details.statusOperation, "getEngineStatus");
      assert.equal(execution.stdout.includes("Private injected"), false);

      if (command === "run") {
        assert.equal(execution.results[0].ok, true);
        assert.equal(execution.results[0].data.event, "started");
        assert.equal(execution.results[0].data.engineObservation.lastReconciliationOwnerEpoch, null);
        assert.equal(execution.results[0].data.engineObservation.ownerId, execution.result.error.details.expectedOwnerId);
      }

      const statusExecution = runCli(["engine", "status", "--instance", manifestFilePath]);

      assert.equal(statusExecution.status, 0);
      assert.equal(statusExecution.result.data.status, "running");
      assert.equal(statusExecution.result.data.ownerEpoch, "1");
      assert.equal(statusExecution.result.data.lastReconciliationOwnerEpoch, null);
      assert.equal(statusExecution.result.data.ownerId, execution.result.error.details.expectedOwnerId);

      errors.push({
        ...execution.result.error,
        details: { ...execution.result.error.details, expectedOwnerId: null },
      });
    }

    assert.deepEqual(errors[1], errors[0]);
  });
}

test.test("CLI classifies raw EACCES by dispatch boundary without exposing runtime diagnostics", async (testContext) => {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-cli-fallback-"));
  const manifestFilePath = path.join(temporaryDirPath, "instance.json");
  const databaseFilePath = path.join(temporaryDirPath, "state.sqlite");
  const inputFilePath = path.join(temporaryDirPath, "unreadable-input.json");
  const preloadFilePath = path.join(temporaryDirPath, "fail-started-output.mjs");
  const markerFilePath = path.join(temporaryDirPath, "started-observation.json");

  testContext.after(() => fs.rmSync(temporaryDirPath, { recursive: true, force: true }));

  const creationResult = await core.createInstance({
    instanceId: "fallback-error",
    manifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath } },
  });

  assert.equal(creationResult.ok, true, JSON.stringify(creationResult));
  fs.writeFileSync(inputFilePath, "{}");
  fs.chmodSync(inputFilePath, 0o000);

  const inputExecution = runCli(["engine", "run", "--instance", manifestFilePath, "--input", `@${inputFilePath}`]);

  fs.chmodSync(inputFilePath, 0o600);
  assert.equal(inputExecution.status, 2);
  assert.equal(inputExecution.result.error.code, "INVALID_INPUT");
  assert.equal(inputExecution.result.error.outcome, "noEffect");
  assert.equal(inputExecution.result.error.message, "An input file could not be read.");

  const initialExecution = runCli(["engine", "status", "--instance", manifestFilePath]);

  assert.equal(initialExecution.result.data.ownerEpoch, "0");
  assert.equal(initialExecution.result.data.ownerId, null);

  fs.writeFileSync(preloadFilePath, `
import * as fs from "node:fs";

const writeStdout = process.stdout.write;

process.stdout.write = function (content, ...options) {
  const envelope = JSON.parse(content);

  if (envelope.data?.event === "started") {
    fs.writeFileSync(${JSON.stringify(markerFilePath)}, JSON.stringify(envelope.data.engineObservation));

    const error = new Error("Private injected runtime diagnostic");

    error.code = "EACCES";
    throw error;
  }

  const result = writeStdout.call(this, content, ...options);

  // The CLI registered its stop handler before attempting the started output.
  if (envelope.ok === false) setImmediate(() => process.kill(process.pid, "SIGTERM"));

  return result;
};
`);

  const runtimeExecution = runCli(["engine", "run", "--instance", manifestFilePath], ["--import", preloadFilePath]);
  const startedObservation = JSON.parse(fs.readFileSync(markerFilePath, "utf8"));

  assert.equal(startedObservation.ownerEpoch, "1");
  assert.equal(startedObservation.status, "running");
  assert.equal(runtimeExecution.status, 4);
  assert.equal(runtimeExecution.results.length, 1);
  assert.equal(runtimeExecution.result.error.code, "INTERNAL_ERROR");
  assert.equal(runtimeExecution.result.error.outcome, "unknown");
  assert.equal(runtimeExecution.stdout.includes("Private injected runtime diagnostic"), false);
  assert.notEqual(runtimeExecution.result.error.message, "An input file could not be read.");

  const statusExecution = runCli(["engine", "status", "--instance", manifestFilePath]);

  assert.equal(statusExecution.result.data.ownerEpoch, "1");
  assert.equal(statusExecution.result.data.status, "stopped");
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

  const results = execution.stdout.trim().split("\n").map((line) => JSON.parse(line));

  return { ...execution, results, result: results.at(-1) };
}
