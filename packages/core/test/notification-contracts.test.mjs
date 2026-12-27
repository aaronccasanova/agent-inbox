import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";

import { packageSnapshot } from "../../../scripts/package-snapshot.mjs";
import { createFixture } from "../../../tests/helpers.mjs";
import * as core from "../src/index.mjs";
import { normalizeInput, validateSchema } from "../src/schema.mjs";

const notice = {
  version: 1, instanceId: "local", mailboxId: "builds", noticeId: "n1",
  createdAt: "2030-11-15T03:04:05.000Z", deadlineAt: "2030-11-15T03:04:35.000Z",
  eligibleCount: 2, focusBypass: false, text: "Inspect the covered messages.",
};
const inspectionCommand = {
  executable: process.execPath,
  arguments: [
    "inbox", "list", "--instance", path.resolve("manifest.json"),
    "--mailbox", notice.mailboxId, "--notice-id", notice.noticeId,
    "--read-state", "unread", "--placement", "inbox",
  ],
};
const actionResult = { version: 1, outcome: "submitted" };
const notifications = core.getSchemaDocument().notifications;

test.test("Notice schemas separate portable cues from local commands and validate exact coverage selectors", () => {
  for (const effectFields of [{}, { effectId: "batch" }]) {
    const portableNotice = { ...notice, ...effectFields };
    const commandNotice = { ...portableNotice, inspectionCommand };

    checkContract("notice", core.validateNotice, [portableNotice], [
      commandNotice, { ...portableNotice, version: 2 }, { ...portableNotice, effectId: null },
      { ...portableNotice, eligibleCount: 0 }, { ...portableNotice, eligibleCount: 1.1 },
      { ...portableNotice, eligibleCount: 10001 }, { ...portableNotice, focusBypass: 1 },
      { ...portableNotice, noticeId: "" }, { ...portableNotice, createdAt: "2030-02-30T12:34:56Z" },
      { ...portableNotice, text: "" }, { ...portableNotice, text: "x".repeat(2049) },
      { ...portableNotice, body: "message" }, { ...portableNotice, members: ["m1"] },
    ]);
    checkContract("commandNotice", core.validateCommandNotice, [commandNotice], [
      portableNotice, { ...commandNotice, inspectionCommand: { ...inspectionCommand, executable: "relative" } },
      { ...commandNotice, inspectionCommand: { ...inspectionCommand, arguments: [] } },
      { ...commandNotice, inspectionCommand: { ...inspectionCommand, arguments: inspectionCommand.arguments.with(6, "--anything") } },
    ]);

    // JSON Schema expresses the tuple shape. The runtime additionally compares sibling IDs.
    assert.throws(() => core.validateCommandNotice({ ...commandNotice, noticeId: "other" }), { code: "INVALID_INPUT" });
    assert.throws(() => core.validateCommandNotice({ ...commandNotice, mailboxId: "other" }), { code: "INVALID_INPUT" });
  }
});

test.test("Structured results accept only receiver outcomes, prescribed versions, and bounded diagnostics", () => {
  for (const [name, validate, additions] of [
    ["actionResult", core.validateActionResult, {}],
    ["handlerResult", core.validateHandlerResult, {}],
    ["httpAcknowledgment", core.validateHttpAcknowledgment, { noticeId: notice.noticeId }],
  ]) {
    const result = { ...actionResult, ...additions };
    const valid = ["submitted", "temporaryFailure", "busy", "uncertain", "blocked"].map((outcome) => ({ ...result, outcome }));
    const invalid = [
      null, [], "busy", {}, { ...result, version: 0 }, { ...result, outcome: "canceledBeforeInvocation" },
      { ...result, outcome: "success" }, { ...result, diagnostic: "unknown" }, { ...result, code: null },
      { ...result, message: { body: "unknown" } }, { ...result, message: "x".repeat(2049) },
      { ...result, code: "x".repeat(129) }, { ...result, code: "\u{10000}".repeat(65) },
    ];

    valid.push({ ...result, code: "x".repeat(128), message: "x".repeat(2048) });

    if (name === "handlerResult") valid.push({ outcome: "busy" });
    else invalid.push({ outcome: "submitted", ...additions });

    if (name === "httpAcknowledgment") invalid.push(actionResult, { ...result, noticeId: "invalid/id" });
    else invalid.push({ ...result, noticeId: "n1" });

    checkContract(name, validate, valid, invalid);
  }

  assert.throws(() => core.validateHandlerResult({ outcome: "busy", code: "\ud800" }), { code: "INVALID_INPUT" });
  assert.throws(() => core.validateHandlerResult({ outcome: "busy", message: undefined }), { code: "INVALID_INPUT" });
});

test.test("Route configuration keeps action fields separate and enforces the canonical input byte limit", () => {
  const input = { mailboxId: "builds", requestId: "configure" };
  const schema = core.getSchemaDocument({ operation: "configureRoute" }).operations.configureRoute.input;
  const httpAction = { kind: "http", url: "https://receiver.example/notices", credentialRef: "endpoint" };
  const handlerAction = { kind: "handler", name: "publish" };
  const maximumInput = "\u00e9".repeat(8191);

  for (const action of [
    httpAction, { ...httpAction, url: "http://[::1]:8100/", allowInsecureLoopback: true },
    handlerAction, { ...handlerAction, input: null }, { ...handlerAction, input: maximumInput },
    { ...handlerAction, input: { channel: "builds", selectors: [true, null, 1] } },
  ]) {
    validateSchema({ ...input, action }, schema);
    const normalized = normalizeInput("configureRoute", { ...input, action });

    assert.deepEqual(structuredClone(normalized.action), action);
  }

  const commandAction = { kind: "command", executableFilePath: process.execPath, arguments: [], workingDirPath: process.cwd() };
  assert.deepEqual(normalizeInput("configureRoute", { ...input, action: commandAction }).action.environment, {});

  for (const action of [
    { kind: "callback" }, { ...handlerAction, name: "" }, { ...handlerAction, input: maximumInput + "x" },
    { ...handlerAction, environment: {} }, { ...handlerAction, url: httpAction.url },
    { ...httpAction, credentialRef: "not an ID" }, { ...httpAction, credential: "token" },
    { ...httpAction, url: "http://127.0.0.1/" }, { ...httpAction, url: "http://example.org", allowInsecureLoopback: true },
    { ...httpAction, url: "https://user:pass@example.org" }, { ...httpAction, url: "https://host:0" },
    { ...httpAction, url: "https://host:75000/" }, { ...httpAction, url: "https://host/?token" },
    { ...httpAction, url: "https://host/#fragment" }, { ...httpAction, url: "https://host/\n" },
    { ...httpAction, url: "https://host/\u00e9" }, { ...httpAction, url: "https://host/\\path" },
  ]) {
    assert.throws(() => validateSchema({ ...input, action }, schema), { code: "INVALID_INPUT" });
    assert.throws(() => normalizeInput("configureRoute", { ...input, action }), { code: "INVALID_INPUT" });
  }

  for (const operation of ["startEngine", "stepEngine"]) {
    normalizeInput(operation, {});
    assert.throws(() => normalizeInput(operation, { inspectionExecutableFilePath: "relative" }), { code: "INVALID_INPUT" });
    assert.throws(() => normalizeInput(operation, { handlers: {} }), { code: "INVALID_INPUT" });
  }
});

test.test("Route receipts and observations describe the same action and owner capability as their schemas", async (testContext) => {
  const fixture = await createFixture(testContext);
  const mailboxId = "builds";
  const configuration = { requestId: "configure", mailboxId, action: { kind: "handler", name: "publish" } };
  const operations = core.getSchemaDocument().operations;

  await core.createMailbox(fixture.context, { mailboxId });
  const receipt = await core.configureRoute(fixture.context, configuration);
  const mutation = await core.getMutationStatus(fixture.context, { requestId: configuration.requestId });

  assert.equal(receipt.ok, true);
  assert.deepEqual(mutation.data.receipt, receipt.data);
  validateSchema(receipt, operations.configureRoute.result);
  validateSchema(mutation, operations.getMutationStatus.result);

  receipt.data.resources[0].changedFields.action = { kind: "unknown" };
  assert.throws(() => validateSchema(receipt, operations.configureRoute.result), { code: "INVALID_INPUT" });

  await core.setRouteEnabled(fixture.context, { requestId: "enable", mailboxId, enabled: true });
  const step = await core.stepEngine(fixture.context);

  assert.equal(step.ok, true);
  assert.deepEqual(step.data.engineObservation.skippedRoutes, [{ mailboxId, routeRevision: "2", reason: "missingHandler" }]);
  validateSchema(step, operations.stepEngine.result);

  step.data.engineObservation.skippedRoutes[0].reason = "unknown";
  assert.throws(() => validateSchema(step, operations.stepEngine.result), { code: "INVALID_INPUT" });
});

test.test("Discovery returns independent schemas, including through a packaged CLI and core snapshot", async (testContext) => {
  const schemaResult = await core.getSchema({ operation: "stepEngine" });
  assert.equal(schemaResult.ok, true);
  assert.deepEqual(schemaResult.data.notifications, notifications);

  const snapshotParentDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-contracts-"));
  testContext.after(() => fs.rmSync(snapshotParentDirPath, { recursive: true, force: true }));
  const snapshotDirPath = await packageSnapshot({ outputDirPath: snapshotParentDirPath });
  const schemaCommand = childProcess.spawnSync(process.execPath, [path.join(snapshotDirPath, "bin/agent-mail"), "schema", "get"], {
    encoding: "utf8", timeout: 10000,
  });

  assert.equal(schemaCommand.status, 0, schemaCommand.stderr);
  assert.deepEqual(JSON.parse(schemaCommand.stdout).data.notifications, notifications);

  const packageDirPath = path.join(snapshotDirPath, "packages/core");
  const manifest = JSON.parse(fs.readFileSync(path.join(packageDirPath, "package.json"), "utf8"));
  const declarations = fs.readFileSync(path.join(packageDirPath, manifest.types), "utf8");

  for (const name of Object.keys(core)) {
    assert.match(declarations, new RegExp("export (?:function|class|const) " + name + "\\b"));
  }

  const document = core.getSchemaDocument();
  document.notifications.actionResult.properties.outcome.enum.push("invalid");
  assert.throws(() => core.validateActionResult({ ...actionResult, outcome: "invalid" }), { code: "INVALID_INPUT" });
});

function checkContract(name, validate, valid, invalid) {
  const schema = notifications[name];

  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.additionalProperties, false);

  for (const value of valid) {
    validateSchema(value, schema);
    assert.deepEqual(structuredClone(validate(value)), value);
  }

  for (const value of invalid) {
    assert.throws(() => validateSchema(value, schema), { code: "INVALID_INPUT" });
    assert.throws(() => validate(value), { code: "INVALID_INPUT" });
  }
}
