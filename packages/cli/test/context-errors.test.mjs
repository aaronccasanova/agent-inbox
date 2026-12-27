import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";
import * as url from "node:url";

import * as core from "../../core/dist/index.mjs";
import { validateSchema } from "../../core/dist/schema.mjs";

const repositoryDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../..");
const executableFilePath = path.join(repositoryDirPath, "packages/cli/dist/index.mjs");
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_MAIL_")));

await test.test("C08/O12: CLI startup preserves storage error retryability and details without inventing ownership evidence", async () => {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-context-error-"));
  const manifestFilePath = path.join(temporaryDirPath, "instance.json");
  const databaseFilePath = path.join(temporaryDirPath, "state.sqlite");
  const context = { instanceManifestFilePath: manifestFilePath };

  try {
    const creationResult = await core.execute("createInstance", { instanceId: "context-error", manifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath } } });

    assert.equal(creationResult.ok, true, JSON.stringify(creationResult));
    fs.chmodSync(databaseFilePath, 0o000);

    const coreResult = await core.execute("stepEngine", { inspectionExecutableFilePath: executableFilePath }, context);
    const execution = runCli(["engine", "step", "--instance", manifestFilePath]);

    assert.equal(coreResult.error.code, "STORAGE_UNAVAILABLE");
    assert.equal(coreResult.error.retryable, true);
    assert.equal(coreResult.error.outcome, "noEffect");
    assert.deepEqual(coreResult.error.details, { storageCode: "ERR_SQLITE_ERROR", sqliteCode: 14 });
    assert.equal(execution.status, 5);
    assert.deepEqual(execution.result, coreResult);

    const localSend = runCli(["send", "--to", "reviewer", "--message-id", "review", "--text", "hi", "--instance", manifestFilePath]);

    assert.equal(localSend.status, 5);
    assert.deepEqual(localSend.result.error, coreResult.error);
    assert.equal(execution.stdout.includes(temporaryDirPath), false);
    assert.equal(execution.stdout.includes('"stack"'), false);
    assert.equal(execution.stdout.includes("owner"), false);

    const resolvedContext = core.resolveClientContext(context, { environment: {}, operation: "stepEngine" });
    const contextExecution = runCli(["context", "resolve", "--instance", manifestFilePath]);

    assert.equal(resolvedContext.valid, false);
    assert.deepEqual(resolvedContext.diagnostics, [coreResult.error]);
    assert.equal(contextExecution.status, 0);
    assert.equal(contextExecution.result.ok, true);
    assert.equal(contextExecution.result.data.valid, false);
    assert.deepEqual(contextExecution.result.data.diagnostics, [coreResult.error]);

    const schema = await core.execute("getSchema", { operation: "resolveContext" });
    const resultSchema = schema.data.operations.resolveContext.result;
    const diagnosticSchema = resultSchema.properties.data.anyOf[0].properties.diagnostics.items;

    assert.deepEqual(diagnosticSchema.required, ["code", "message"]);
    assert.equal(diagnosticSchema.properties.retryable.type, "boolean");
    assert.deepEqual(diagnosticSchema.properties.outcome.enum, ["noEffect", "unknown", "partial"]);
    assert.equal(diagnosticSchema.properties.details.type, "object");
    validateSchema(contextExecution.result, resultSchema);
    assert.equal(runCli(["version", "--instance", manifestFilePath]).status, 0);
  } finally {
    if (fs.existsSync(databaseFilePath)) fs.chmodSync(databaseFilePath, 0o600);
    fs.rmSync(temporaryDirPath, { recursive: true, force: true });
  }
});

await test.test("Local addresses preserve diagnostics for missing and foreign instances", async (testContext) => {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-address-error-"));
  const manifestFilePath = path.join(temporaryDirPath, "instance.json");
  const databaseFilePath = path.join(temporaryDirPath, "state.sqlite");

  testContext.after(() => fs.rmSync(temporaryDirPath, { recursive: true, force: true }));

  const creation = await core.createInstance({ instanceId: "foreign", manifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath } } });

  assert.equal(creation.ok, true, JSON.stringify(creation));

  const database = new sqlite.DatabaseSync(databaseFilePath);

  try {
    database.exec("PRAGMA application_id = 0");
  } finally {
    database.close();
  }

  for (const arguments_ of [
    ["send", "--to", "reviewer", "--message-id", "review", "--text", "hi"],
    ["send", "--to", "remote/reviewer", "--reply-to", "local", "--message-id", "review", "--text", "hi"],
    ["outbox", "list", "--destination", "reviewer"],
  ]) {
    const missing = runCli(arguments_);
    const foreign = runCli([...arguments_, "--instance", manifestFilePath]);

    assert.equal(missing.status, 2);
    assert.equal(missing.result.error.code, "INSTANCE_REQUIRED");
    assert.equal(foreign.status, 2);
    assert.equal(foreign.result.error.code, "INSTANCE_MISMATCH");
  }

  assert.equal(runCli(["outbox", "list", "--destination", "invalid address"]).result.error.code, "INVALID_INPUT");
});

await test.test("C05/C08: invalid context selectors remain nonretryable validation errors", () => {
  const selectors = { instanceManifestFilePath: "relative.json" };
  const resolvedContext = core.resolveClientContext(selectors, { environment: {}, operation: "stepEngine" });
  const execution = runCli(["engine", "step", "--instance", selectors.instanceManifestFilePath]);
  const contextExecution = runCli(["context", "resolve", "--instance", selectors.instanceManifestFilePath]);

  assert.equal(resolvedContext.valid, false);
  assert.deepEqual(resolvedContext.diagnostics, [{ code: "INVALID_INPUT", message: "Instance manifest path must be absolute." }]);
  assert.equal(execution.status, 2);
  assert.deepEqual(execution.result.error, { ...resolvedContext.diagnostics[0], retryable: false, outcome: "noEffect", details: {} });
  assert.equal(contextExecution.status, 0);
  assert.equal(contextExecution.result.data.valid, false);
  assert.deepEqual(contextExecution.result.data.diagnostics, resolvedContext.diagnostics);
});

function runCli(arguments_) {
  const execution = childProcess.spawnSync(process.execPath, ["--no-warnings", executableFilePath, ...arguments_], { env: environment, encoding: "utf8", timeout: 10000 });

  assert.equal(execution.error, undefined, execution.stderr);
  assert.ok(execution.stdout.trim(), execution.stderr);

  return { ...execution, result: JSON.parse(execution.stdout) };
}
