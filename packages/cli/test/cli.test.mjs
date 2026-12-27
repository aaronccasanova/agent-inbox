import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";
import * as url from "node:url";

import * as core from "../../core/dist/index.mjs";

import { getExitCode } from "../src/get-exit-code.mjs";
import { commands, parseArguments } from "../src/parse-arguments.mjs";

const repositoryDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../..");
const executableFilePath = path.join(repositoryDirPath, "packages/cli/dist/index.mjs");
const baseEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_MAIL_")));

await test.test("C01: every public operation has a canonical CLI mapping and schema", async () => {
  const schema = await core.execute("getSchema");
  const mappedOperations = new Set(Object.values(commands).map((command) => command.operation));

  assert.deepEqual([...mappedOperations].sort(), Object.keys(schema.data.operations).sort());

  const fixture = await createFixture();

  try {
    for (const [commandName, command] of Object.entries(commands)) {
      if (["startEngine", "startTransportServer"].includes(command.operation)) continue;

      const execution = runCli([...commandName.split(" "), "--instance", fixture.manifestFilePath, "--input", "-"], {});

      assert.equal(execution.result.operation, command.operation, commandName);
      assert.equal(execution.result.version, 2, commandName);
      assert.ok([0, 2, 3, 4, 5].includes(execution.status), commandName);
    }
  } finally {
    fixture.close();
  }
});

await test.test("C02: bounded messaging and configuration operations have CLI/API result parity", async () => {
  const fixture = await createFixture();

  try {
    fs.writeFileSync(path.join(fixture.tempDirPath, "credential"), "test-credential-0123456789abcdef0123456789");

    const cases = [
      ["id generate", {}],
      ["version", {}],
      ["schema get", { operation: "sendMessage" }],
      ["context resolve", { instanceManifestFilePath: fixture.manifestFilePath, defaultMailboxId: "recipient" }],
      ["instance create", { instanceId: "cli-test", manifestFilePath: fixture.manifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath: path.join(fixture.tempDirPath, "data.sqlite") } } }],
      ["instance get", {}],
      ["instance configure", { requestId: "parity-settings", settings: { limits: { pageSize: 10 } } }],
      ["mutation status", { requestId: "parity-settings" }],
      ["mailbox create", { mailboxId: "parity-mailbox" }],
      ["mailbox get", { mailboxId: "recipient" }],
      ["mailbox list", {}],
      ["send", { messageId: "parity-message", recipientAddresses: [{ instanceId: "cli-test", mailboxId: "recipient" }], senderMailboxId: "sender", body: { text: "parity" } }],
      ["send status", { messageId: "parity-message" }],
      ["outbox list", { mailboxId: "sender" }],
      ["outbox get", { mailboxId: "sender", messageId: "parity-message" }],
      ["outbox cancel", { requestId: "parity-cancel", mailboxId: "sender", messageId: "parity-message" }],
      ["outbox prune", { requestId: "parity-prune", mailboxId: "sender", messageId: "parity-message" }],
      ["peer configure", { requestId: "parity-peer", instanceId: "remote", recoveryGeneration: "generation-1", endpointUrl: "http://127.0.0.1:43210", credentialFilePath: path.join(fixture.tempDirPath, "credential") }],
      ["peer get", { instanceId: "remote" }],
      ["inbox list", { mailboxId: "recipient" }],
      ["inbox get", { mailboxId: "recipient", messageId: "parity-message" }],
      ["inbox reply-route", { mailboxId: "recipient", messageId: "parity-message" }],
      ["inbox mark-read", { requestId: "parity-read", mailboxId: "recipient", messageIds: ["parity-message"], readState: "read" }],
      ["inbox archive", { requestId: "parity-placement", mailboxId: "recipient", messageIds: ["parity-message"], placement: "archived" }],
      ["notification mute", { requestId: "parity-mode", scope: { kind: "mailbox", mailboxId: "recipient" }, notificationMode: { mode: "muted" } }],
      ["focus enable", { requestId: "parity-focus", mailboxId: "recipient", enabled: true, allowBypass: true }],
      ["notification route configure", { requestId: "parity-route", mailboxId: "recipient", action: { kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.stdin.resume()"], workingDirPath: fixture.tempDirPath } }],
      ["notification route get", { mailboxId: "recipient" }],
      ["notification route enable", { requestId: "parity-enable", mailboxId: "recipient", enabled: true }],
      ["notification retry", { requestId: "parity-retry", mailboxId: "recipient" }],
      ["notification status", { mailboxId: "recipient", messageIds: ["parity-message"] }],
      ["notification attempts", { mailboxId: "recipient" }],
      ["engine status", {}],
      ["engine step", { inspectionExecutableFilePath: executableFilePath }],
      ["inbox delete", { requestId: "parity-delete", mailboxId: "recipient", messageIds: ["parity-message"] }],
    ];

    const coveredOperations = new Set();

    for (const [commandName, input] of cases) {
      const command = commands[commandName];
      const execution = runCli([...commandName.split(" "), "--instance", fixture.manifestFilePath, "--input", "-"], input);
      const result = await core.execute(command.operation, input, fixture.context, { environment: {} });

      assert.equal(execution.status, 0, `${commandName}: ${execution.stdout}`);
      assert.equal(result.ok, true, `${commandName}: ${JSON.stringify(result)}`);
      assert.equal(execution.result.operation, result.operation);
      assert.equal(execution.result.instanceId, result.instanceId);
      assert.equal(execution.result.requestId, result.requestId);
      coveredOperations.add(command.operation);

      if (command.operation === "generateId") {
        assert.match(execution.result.data.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.match(result.data.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        continue;
      }

      if (command.operation === "createMailbox") {
        assert.equal(execution.result.data.created, true);
        assert.equal(result.data.created, false);
        assert.deepEqual(execution.result.data.mailbox, JSON.parse(JSON.stringify(result.data.mailbox)));
        continue;
      }

      if (input.requestId && command.operation !== "getMutationStatus") {
        assert.equal(result.replayed, true, commandName);
        assert.deepEqual(execution.result.data, JSON.parse(JSON.stringify(result.data)), commandName);
        continue;
      }

      if (command.operation === "stepEngine") {
        for (const observation of [execution.result.data.engineObservation, result.data.engineObservation]) {
          assert.equal(observation.lastReconciliationOwnerEpoch, observation.ownerEpoch);
        }
      }

      assert.deepEqual(normalizeObservation(execution.result.data), normalizeObservation(result.data), commandName);
    }

    // The notification hold and readiness tests verify CLI/JSON/API parity with live attempt IDs.
    const boundedOperations = Object.keys((await core.execute("getSchema")).data.operations).filter((operation) => !["startEngine", "startTransportServer", "restoreInstance", "signalNotificationReady", "resolveNotificationHold"].includes(operation));

    assert.deepEqual([...coveredOperations].sort(), boundedOperations.sort());
  } finally {
    fixture.close();
  }
});

await test.test("C02/C03/C06/C07: lossless JSON, text, default sender, and rejected senderless sends", async () => {
  const fixture = await createFixture();

  try {
    const environment = { AGENT_MAIL_INSTANCE: fixture.manifestFilePath, AGENT_MAIL_MAILBOX: "sender" };
    const body = "quotes \" and ' and Unicode 雪\n$(touch should-never-run)\n";
    const bodyFilePath = path.join(fixture.tempDirPath, "body with spaces.txt");

    fs.writeFileSync(bodyFilePath, body);

    const sent = runCli(["send", "--message-id", "text-1", "--to", "recipient", "--text-file", bodyFilePath], undefined, environment);

    assert.equal(sent.status, 0, sent.stdout);

    const message = await core.execute("getInboxMessage", { mailboxId: "recipient", messageId: "text-1" }, fixture.context);

    assert.equal(message.data.body, body);
    assert.equal(message.data.metadata.senderMailboxId, "sender");
    assert.equal(message.data.metadata.readState, "unread");

    const jsonBody = { text: body, array: [3, 2, 1] };
    const jsonSent = runCli(["send", "--input", "-"], { messageId: "json-1", recipientAddresses: [{ instanceId: "cli-test", mailboxId: "recipient" }], body: jsonBody }, environment);

    assert.equal(jsonSent.status, 0, jsonSent.stdout);

    const jsonMessage = await core.execute("getInboxMessage", { mailboxId: "recipient", messageId: "json-1" }, fixture.context);

    assert.deepEqual(JSON.parse(JSON.stringify(jsonMessage.data.body)), jsonBody);
    assert.equal(jsonMessage.data.metadata.senderMailboxId, "sender");

    const noSender = runCli(["send", "--message-id", "text-2", "--to", "recipient", "--no-sender", "--text", "literal"], undefined, environment);

    assert.equal(noSender.status, 2, noSender.stdout);

    const nullSender = runCli(["send", "--input", "-"], { messageId: "null-sender", recipientAddresses: [{ instanceId: "cli-test", mailboxId: "recipient" }], senderMailboxId: null, body }, environment);
    const absentSender = runCli(["send", "--instance", fixture.manifestFilePath, "--input", "-"], { messageId: "absent-sender", recipientAddresses: [{ instanceId: "cli-test", mailboxId: "recipient" }], body });

    assert.equal(nullSender.status, 2, nullSender.stdout);
    assert.equal(absentSender.status, 2, absentSender.stdout);
    assert.equal((await core.execute("getSendStatus", { messageId: "null-sender" }, fixture.context)).data.found, false);
    assert.equal((await core.execute("getSendStatus", { messageId: "absent-sender" }, fixture.context)).data.found, false);

    const list = runCli(["inbox", "list", "--mailbox", "recipient"], undefined, environment);

    assert.equal(list.status, 0);
    assert.equal(list.result.data.items.length, 2);
    assert.equal(list.stdout.trim().split("\n").length, 1);
    assert.ok(list.result.data.items.every((item) => item.readState === "unread" && !Object.hasOwn(item, "body")));
  } finally {
    fixture.close();
  }
});

await test.test("C03: absolute operation and JSON body files preserve structured content and literal paths", async () => {
  const fixture = await createFixture();

  try {
    const inputFilePath = path.join(fixture.tempDirPath, "operation with spaces.json");
    const bodyFilePath = path.join(fixture.tempDirPath, "body with spaces.json");
    const body = { text: "quotes \" and Unicode 雪", list: ["$(literal)", "a\nb"] };

    fs.writeFileSync(inputFilePath, JSON.stringify({ messageId: "file-input", recipientAddresses: [{ instanceId: "cli-test", mailboxId: "recipient" }], senderMailboxId: "sender", body }));
    fs.writeFileSync(bodyFilePath, JSON.stringify(body));

    const inputFile = runCli(["send", "--instance", fixture.manifestFilePath, "--input", `@${inputFilePath}`], undefined, { AGENT_MAIL_MAILBOX: "sender" });
    const bodyFile = runCli(["send", "--instance", fixture.manifestFilePath, "--message-id", "body-file", "--from", "sender", "--to", "recipient", "--body-file", bodyFilePath]);

    assert.equal(inputFile.status, 0, inputFile.stdout);
    assert.equal(bodyFile.status, 0, bodyFile.stdout);

    for (const messageId of ["file-input", "body-file"]) {
      const message = await core.execute("getInboxMessage", { mailboxId: "recipient", messageId }, fixture.context);

      assert.deepEqual(JSON.parse(JSON.stringify(message.data.body)), body);
      assert.equal(message.data.metadata.senderMailboxId, "sender");
    }
  } finally {
    fixture.close();
  }
});

await test.test("C04: unknown flags, mixed input, contradictory values, and mismatched mailboxes fail before mutation", async () => {
  const fixture = await createFixture();

  try {
    const cases = [
      [["send", "--input", "-", "--text", "ignored"], { messageId: "bad", recipientAddresses: [{ instanceId: "cli-test", mailboxId: "recipient" }], body: "original" }],
      [["mailbox", "create", "--mailbox-id", "unused", "--mystery", "value"], undefined],
      [["inbox", "mark-read", "--input", "-"], { requestId: "conflict", mailboxId: "recipient", messageIds: ["missing"], readState: "unread" }],
      [["inbox", "archive", "--input", "-"], { requestId: "conflict", mailboxId: "recipient", messageIds: ["missing"], placement: "inbox" }],
      [["focus", "enable", "--input", "-"], { requestId: "conflict", mailboxId: "recipient", enabled: false }],
      [["focus", "disable", "--input", "-"], { requestId: "conflict", mailboxId: "recipient", enabled: true }],
      [["notification", "route", "enable", "--input", "-"], { requestId: "conflict", mailboxId: "recipient", enabled: false }],
      [["mailbox", "get", "--mailbox", "sender", "--input", "-"], { mailboxId: "recipient" }],
      [["notification", "mute", "--input", "-"], { requestId: "conflict", scope: { kind: "mailbox", mailboxId: "recipient" }, notificationMode: null }],
      [["notification", "snooze", "--input", "-"], { requestId: "conflict", scope: { kind: "mailbox", mailboxId: "recipient" }, notificationMode: { mode: "active" } }],
      [["notification", "resume", "--input", "-"], { requestId: "conflict", scope: { kind: "mailbox", mailboxId: "recipient" }, notificationMode: { mode: "muted" } }],
      [["notification", "snooze", "--mailbox", "recipient", "--scope", "mailbox", "--request-id", "no-deadline"], undefined],
      [["notification", "mute", "--scope", "mailbox", "--request-id", "no-mailbox"], undefined],
      [["notification", "mute", "--mailbox", "recipient", "--scope", "messages", "--request-id", "no-selection"], undefined],
      [["notification", "resume", "--mailbox", "recipient", "--scope", "mailbox", "--message-id", "missing", "--request-id", "wrong-scope"], undefined],
      [["send", "--message-id", "bad", "--to", "recipient", "--from", "sender", "--no-sender", "--text", "x"], undefined],
      [["send", "--message-id", "bad", "--to", "recipient", "--text", "x", "--body-json", "{}"], undefined],
      [["notification", "attempts", "--mailbox", "recipient", "--message-id", "first", "--message-id", "second"], undefined],
      [["notification", "attempts", "--message-id", "first", "--input", "-"], { mailboxId: "recipient", messageId: "first" }],
      [["notification", "attempts", "--input", "-"], { mailboxId: "recipient", messageId: ["first", "second"] }],
      [["notification", "attempts", "--input", "-"], { mailboxId: "recipient", messageId: null }],
      [["notification", "attempts", "--mailbox", "recipient", "--message-id", "invalid identifier"], undefined],
    ];

    for (const [arguments_, input] of cases) {
      const execution = runCli([...arguments_, "--instance", fixture.manifestFilePath], input);

      assert.equal(execution.status, 2, execution.stdout);
      assert.equal(execution.result.error.code, "INVALID_INPUT", execution.stdout);
    }

    const messages = await core.execute("listInboxMessages", { mailboxId: "recipient" }, fixture.context);

    assert.equal(messages.data.items.length, 0);
  } finally {
    fixture.close();
  }
});

await test.test("C05/C10: context precedence is explicit, closed, validated, and read-only", async () => {
  const fixture = await createFixture();

  try {
    const clientConfigFilePath = path.join(fixture.tempDirPath, "client.json");

    fs.writeFileSync(clientConfigFilePath, JSON.stringify({ version: 1, instanceManifestFilePath: fixture.manifestFilePath, defaultMailboxId: "configured", deadlineMs: 20000 }));

    const environment = { AGENT_MAIL_CONFIG: clientConfigFilePath, AGENT_MAIL_MAILBOX: "environment" };
    const resolved = runCli(["context", "resolve", "--mailbox", "explicit"], undefined, environment);

    assert.equal(resolved.status, 0);
    assert.equal(resolved.result.data.valid, true, resolved.stdout);
    assert.equal(resolved.result.data.defaultMailboxId, "explicit");
    assert.equal(resolved.result.data.origins.defaultMailboxId, "explicit");
    assert.equal(resolved.result.data.origins.instanceManifestFilePath, "clientConfig");
    assert.equal(resolved.result.data.deadlineMs, 20000);

    const invalid = runCli(["mailbox", "get", "--instance", "relative.json"], undefined, environment);

    assert.equal(invalid.status, 2);
    assert.equal(invalid.result.error.code, "INVALID_INPUT");

    const missing = runCli(["instance", "get"]);

    assert.equal(missing.result.error.code, "INSTANCE_REQUIRED");

    const schema = runCli(["schema", "get", "--operation", "sendMessage"]);

    assert.equal(schema.status, 0);
    assert.ok(schema.result.data.operations.sendMessage);

    const version = runCli(["version"]);

    assert.equal(version.status, 0);

    fs.writeFileSync(clientConfigFilePath, JSON.stringify({ version: 1, defaultMailboxId: "configured", unexpected: true }));

    const invalidConfig = runCli(["context", "resolve", "--config", clientConfigFilePath]);

    assert.equal(invalidConfig.result.data.valid, false);
    assert.ok(invalidConfig.result.data.diagnostics.some((diagnostic) => diagnostic.code === "CONFIG_INVALID"));

    const stepContext = core.resolveClientContext({}, { environment: {}, operation: "stepEngine" });

    assert.equal(stepContext.deadlineMs, 60000);
    assert.equal(core.resolveClientContext({ deadlineMs: "1000" }, { environment: {} }).valid, false);
  } finally {
    fixture.close();
  }
});

await test.test("C08: rejected and partial sends preserve recipient outcomes and exit classes", async () => {
  const fixture = await createFixture();

  try {
    const rejected = runCli(["send", "--instance", fixture.manifestFilePath, "--message-id", "rejected", "--from", "sender", "--to", "missing", "--text", "x"]);
    const partial = runCli(["send", "--instance", fixture.manifestFilePath, "--message-id", "partial", "--from", "sender", "--to", "missing", "--to", "recipient", "--text", "x"]);

    assert.equal(rejected.status, 2);
    assert.equal(rejected.result.data.overall, "rejected");
    assert.equal(partial.status, 3);
    assert.equal(partial.result.data.overall, "partial");
    assert.deepEqual(partial.result.data.recipients.map((recipient) => recipient.status), ["rejected", "accepted"]);
  } finally {
    fixture.close();
  }
});

await test.test("C03: strict JSON and raw UTF-8 reject malformed input without silent replacement", async () => {
  const fixture = await createFixture();

  try {
    for (const content of ["{\"messageId\":\"a\",\"messageId\":\"b\"}", "{\"body\":9007199254740993}", Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])]) {
      const execution = runCli(["send", "--instance", fixture.manifestFilePath, "--input", "-"], content);

      assert.equal(execution.status, 2, execution.stdout);
      assert.equal(execution.result.error.code, "INVALID_INPUT");
    }
  } finally {
    fixture.close();
  }
});

await test.test("C17: explicit control verbs and stable request replay", async () => {
  const fixture = await createFixture();

  try {
    const environment = { AGENT_MAIL_INSTANCE: fixture.manifestFilePath, AGENT_MAIL_MAILBOX: "sender" };

    assert.equal(runCli(["send", "--message-id", "workflow", "--to", "recipient", "--text", "x"], undefined, environment).status, 0);
    assert.equal(runCli(["inbox", "mark-read", "--request-id", "read-first", "--mailbox", "recipient", "--message-id", "workflow"], undefined, environment).status, 0);
    assert.equal(runCli(["inbox", "archive", "--request-id", "archive", "--mailbox", "recipient", "--message-id", "workflow"], undefined, environment).status, 0);
    assert.equal(runCli(["inbox", "restore", "--request-id", "restore", "--mailbox", "recipient", "--message-id", "workflow"], undefined, environment).status, 0);
    assert.equal(runCli(["inbox", "mark-unread", "--request-id", "unread", "--mailbox", "recipient", "--message-id", "workflow"], undefined, environment).status, 0);

    const replay = runCli(["inbox", "mark-read", "--request-id", "read-first", "--mailbox", "recipient", "--message-id", "workflow"], undefined, environment);

    assert.equal(replay.result.replayed, true);
    assert.equal(runCli(["inbox", "get", "--mailbox", "recipient", "--message-id", "workflow"], undefined, environment).result.data.metadata.readState, "unread");
    assert.equal(runCli(["notification", "mute", "--request-id", "mute", "--mailbox", "recipient", "--scope", "messages", "--message-id", "workflow"], undefined, environment).status, 0);
    assert.equal(runCli(["focus", "enable", "--request-id", "focus", "--mailbox", "recipient", "--allow-bypass", "true"], undefined, environment).status, 0);

    const status = runCli(["notification", "status", "--mailbox", "recipient", "--message-id", "workflow"], undefined, environment);

    assert.deepEqual(status.result.data.focus, { enabled: true, allowBypass: true });
    assert.equal(status.result.data.messages[0].configuredMode.mode, "muted");
    assert.equal(runCli(["focus", "disable", "--input", "-"], { requestId: "disable-focus", mailboxId: "recipient" }, environment).status, 0);
    assert.deepEqual(runCli(["notification", "status", "--mailbox", "recipient"], undefined, environment).result.data.focus, { enabled: false, allowBypass: true });
    assert.equal(runCli(["inbox", "delete", "--request-id", "delete", "--mailbox", "recipient", "--message-id", "workflow"], undefined, environment).status, 0);
    assert.equal(runCli(["inbox", "get", "--mailbox", "recipient", "--message-id", "workflow"], undefined, environment).status, 2);
  } finally {
    fixture.close();
  }
});

await test.test("C11: engine run emits lifecycle envelopes and handles SIGTERM without enabling routes", async () => {
  const fixture = await createFixture();

  try {
    const processHandle = childProcess.spawn(process.execPath, [executableFilePath, "engine", "run", "--instance", fixture.manifestFilePath], { env: baseEnvironment, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let signalSent = false;
    const timeout = setTimeout(() => processHandle.kill("SIGKILL"), 5000);

    processHandle.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (!signalSent && stdout.includes('"event":"started"')) {
        signalSent = true;
        processHandle.kill("SIGTERM");
      }
    });
    processHandle.stderr.on("data", (chunk) => { stderr += chunk; });

    const status = await new Promise((resolve) => processHandle.once("close", resolve));

    clearTimeout(timeout);
    assert.equal(status, 0, `${stdout}\n${stderr}`);

    const envelopes = stdout.trim().split("\n").map((line) => JSON.parse(line));

    assert.deepEqual(envelopes.map((envelope) => envelope.data.event), ["started", "stopped"]);
    assert.equal(envelopes[1].data.reason, "signal");
    assert.equal((await core.execute("getRoute", { mailboxId: "recipient" }, fixture.context)).data.configured, false);
    assert.equal(runCli(["engine", "run", "--instance", fixture.manifestFilePath, "--deadline-ms", "1000"]).status, 2);
  } finally {
    fixture.close();
  }
});

await test.test("C12/C17/N18: CLI route setup, bounded step, and executable notice-scoped inspection", async () => {
  const fixture = await createFixture();

  try {
    const environment = { AGENT_MAIL_INSTANCE: fixture.manifestFilePath, AGENT_MAIL_MAILBOX: "sender" };
    const actionFilePath = path.join(fixture.tempDirPath, "capture-notice.mjs");
    const noticeFilePath = path.join(fixture.tempDirPath, "notice.json");

    fs.writeFileSync(actionFilePath, 'import * as fs from "node:fs"; const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk); fs.writeFileSync(process.argv[2], Buffer.concat(chunks));');

    const configure = runCli(["notification", "route", "configure", "--input", "-"], {
      requestId: "configure",
      mailboxId: "recipient",
      action: { kind: "command", executableFilePath: process.execPath, arguments: [actionFilePath, noticeFilePath], workingDirPath: fixture.tempDirPath },
      scheduleOverrides: { actionDeadlineMs: 200, minimumIntervalMs: 100 },
    }, environment);

    assert.equal(configure.status, 0, configure.stdout);
    assert.equal(runCli(["notification", "route", "enable", "--mailbox", "recipient", "--request-id", "enable"], undefined, environment).status, 0);
    assert.equal(runCli(["send", "--message-id", "quiet-backlog", "--to", "recipient", "--quiet", "--text", "quiet"], undefined, environment).status, 0);
    assert.equal(runCli(["focus", "enable", "--mailbox", "recipient", "--request-id", "focus", "--allow-bypass", "true"], undefined, environment).status, 0);
    assert.equal(runCli(["send", "--message-id", "bypass", "--to", "recipient", "--bypass-focus", "--text", "notice"], undefined, environment).status, 0);

    const budget = runCli(["engine", "step", "--deadline-ms", "500"], undefined, environment);

    assert.equal(budget.status, 0, budget.stdout);
    assert.equal(budget.result.data.stoppedReason, "budget");
    assert.equal(budget.result.data.attemptsStarted, 0);
    assert.equal(fs.existsSync(noticeFilePath), false);

    const step = runCli(["engine", "step"], undefined, environment);

    assert.equal(step.status, 0, step.stdout);
    assert.equal(step.result.data.attemptsSettled, 1);

    const notice = JSON.parse(fs.readFileSync(noticeFilePath, "utf8"));
    const inspection = childProcess.spawnSync(notice.inspectionCommand.executable, notice.inspectionCommand.arguments, { env: baseEnvironment, encoding: "utf8" });

    assert.equal(inspection.status, 0, inspection.stdout + inspection.stderr);
    assert.deepEqual(JSON.parse(inspection.stdout).data.items.map((item) => item.messageId), ["bypass"]);
    assert.equal(notice.focusBypass, true);
    assert.equal((await core.execute("getInboxMessage", { mailboxId: "recipient", messageId: "bypass" }, fixture.context)).data.metadata.readState, "unread");
  } finally {
    fixture.close();
  }
});

await test.test("L21: notification attempt message filtering preserves CLI/API parity and cursor scope", async () => {
  const fixture = await createFixture();

  try {
    const schema = runCli(["schema", "get", "--operation", "listNotificationAttempts"]);

    assert.equal(schema.status, 0, schema.stdout);
    assert.equal(schema.result.data.operations.listNotificationAttempts.input.properties.messageId.type, "string");
    assert.deepEqual(schema.result.data.operations.listNotificationAttempts.input.properties.messageId, schema.result.data.operations.listNotificationAttempts.input.properties.mailboxId);
    assert.equal(schema.result.data.operations.listNotificationAttempts.input.required.includes("messageId"), false);

    let now = Date.now();
    const environment = { AGENT_MAIL_INSTANCE: fixture.manifestFilePath, AGENT_MAIL_MAILBOX: "recipient" };
    const setupOperations = [
      ["configureRoute", { requestId: "filter-route", mailboxId: "recipient", action: { kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.stdin.resume()"], workingDirPath: fixture.tempDirPath } }],
      ["setRouteEnabled", { requestId: "filter-enable", mailboxId: "recipient", enabled: true }],
      ["sendMessage", { messageId: "target", recipientAddresses: [{ instanceId: "cli-test", mailboxId: "recipient" }], body: "target" }],
      ["stepEngine", { inspectionExecutableFilePath: executableFilePath }],
      ["setReadState", { requestId: "filter-read-target", mailboxId: "recipient", messageIds: ["target"], readState: "read" }],
      ["sendMessage", { messageId: "other", recipientAddresses: [{ instanceId: "cli-test", mailboxId: "recipient" }], body: "other" }],
      ["stepEngine", { inspectionExecutableFilePath: executableFilePath }],
      ["setReadState", { requestId: "filter-read-other", mailboxId: "recipient", messageIds: ["other"], readState: "read" }],
      ["setReadState", { requestId: "filter-unread-target", mailboxId: "recipient", messageIds: ["target"], readState: "unread" }],
      ["stepEngine", { inspectionExecutableFilePath: executableFilePath }],
      ["deleteInboxMessages", { requestId: "filter-delete-target", mailboxId: "recipient", messageIds: ["target"] }],
    ];

    for (const [operation, input] of setupOperations) {
      now += 5000;

      const result = await core.execute(operation, input, fixture.context, {
        clock: () => now,
        random: () => 1,
        deliver: async () => ({ outcome: "submitted", code: null, diagnostic: null, diagnosticTruncated: false }),
      });

      assert.equal(result.ok, true, JSON.stringify(result));
      if (operation === "stepEngine") assert.equal(result.data.attemptsSettled, 1);
    }

    const unfiltered = runCli(["notification", "attempts"], undefined, environment);
    const filtered = runCli(["notification", "attempts", "--message-id", "target"], undefined, environment);
    const filteredInput = { mailboxId: "recipient", messageId: "target" };
    const filteredJson = runCli(["notification", "attempts", "--input", "-"], filteredInput, environment);
    const filteredApi = await core.execute("listNotificationAttempts", filteredInput, fixture.context);

    assert.equal(unfiltered.status, 0, unfiltered.stdout);
    assert.deepEqual(unfiltered.result.data.items.map((attempt) => attempt.position), ["1", "2", "3"]);
    assert.equal(filtered.status, 0, filtered.stdout);
    assert.equal(filteredJson.status, 0, filteredJson.stdout);
    assert.equal(filteredApi.ok, true, JSON.stringify(filteredApi));
    assert.deepEqual(filtered.result.data.items.map((attempt) => attempt.position), ["1", "3"]);
    assert.deepEqual(normalizeObservation(filtered.result.data), normalizeObservation(filteredApi.data));
    assert.deepEqual(normalizeObservation(filteredJson.result.data), normalizeObservation(filteredApi.data));

    const firstPage = runCli(["notification", "attempts", "--message-id", "target", "--limit", "1"], undefined, environment);

    assert.equal(firstPage.status, 0, firstPage.stdout);
    assert.deepEqual(firstPage.result.data.items.map((attempt) => attempt.position), ["1"]);
    assert.ok(firstPage.result.data.nextCursor);

    const secondPage = runCli(["notification", "attempts", "--cursor", firstPage.result.data.nextCursor], undefined, environment);
    const secondPageExplicit = runCli(["notification", "attempts", "--cursor", firstPage.result.data.nextCursor, "--message-id", "target"], undefined, environment);
    const secondPageApi = await core.execute("listNotificationAttempts", { mailboxId: "recipient", cursor: firstPage.result.data.nextCursor }, fixture.context);

    assert.equal(secondPage.status, 0, secondPage.stdout);
    assert.equal(secondPageExplicit.status, 0, secondPageExplicit.stdout);
    assert.equal(secondPageApi.ok, true, JSON.stringify(secondPageApi));
    assert.deepEqual(secondPage.result.data.items, []);
    assert.ok(secondPage.result.data.nextCursor);
    assert.deepEqual(normalizeObservation(secondPage.result.data), normalizeObservation(secondPageApi.data));
    assert.deepEqual(normalizeObservation(secondPageExplicit.result.data), normalizeObservation(secondPageApi.data));

    const thirdPage = runCli(["notification", "attempts", "--cursor", secondPage.result.data.nextCursor], undefined, environment);
    const conflicting = runCli(["notification", "attempts", "--cursor", firstPage.result.data.nextCursor, "--message-id", "other"], undefined, environment);
    const unfilteredFirstPage = runCli(["notification", "attempts", "--limit", "1"], undefined, environment);
    const addedFilter = runCli(["notification", "attempts", "--cursor", unfilteredFirstPage.result.data.nextCursor, "--message-id", "target"], undefined, environment);

    assert.equal(thirdPage.status, 0, thirdPage.stdout);
    assert.deepEqual(thirdPage.result.data.items.map((attempt) => attempt.position), ["3"]);
    assert.equal(thirdPage.result.data.nextCursor, null);

    for (const execution of [conflicting, addedFilter]) {
      assert.equal(execution.status, 2, execution.stdout);
      assert.equal(execution.result.error.code, "CURSOR_INVALID");
    }
  } finally {
    fixture.close();
  }
});

await test.test("Selected-message commands still accept repeated message IDs", async () => {
  const fixture = await createFixture();

  try {
    const environment = { AGENT_MAIL_INSTANCE: fixture.manifestFilePath, AGENT_MAIL_MAILBOX: "recipient" };

    for (const messageId of ["first", "second"]) {
      const result = await core.execute("sendMessage", { messageId, recipientAddresses: [{ instanceId: "cli-test", mailboxId: "recipient" }], body: messageId }, fixture.context);

      assert.equal(result.ok, true, JSON.stringify(result));
    }

    const marked = runCli(["inbox", "mark-read", "--request-id", "mark-both", "--message-id", "first", "--message-id", "second"], undefined, environment);
    const status = runCli(["notification", "status", "--message-id", "first", "--message-id", "second"], undefined, environment);
    const messages = await core.execute("listInboxMessages", { mailboxId: "recipient", readState: "read" }, fixture.context);

    assert.equal(marked.status, 0, marked.stdout);
    assert.equal(status.status, 0, status.stdout);
    assert.deepEqual(status.result.data.messages.map((message) => message.messageId), ["first", "second"]);
    assert.deepEqual(messages.data.items.map((message) => message.messageId), ["first", "second"]);
  } finally {
    fixture.close();
  }
});

await test.test("Parser rejects repeated scalar flags and preserves literal values", () => {
  assert.throws(() => parseArguments(["version", "--format", "json", "--format", "text"]), /cannot be repeated/);
  assert.equal(parseArguments(["send", "--text=--literal"]).flags.text, "--literal");
  assert.throws(() => parseArguments(["version", "--__proto__", "ignored"]), /Unknown or inapplicable flag/);
  assert.throws(() => parseArguments(["constructor"]), /Unknown command/);

  const help = childProcess.spawnSync(process.execPath, [executableFilePath, "notification", "attempts", "--help"], { env: baseEnvironment, encoding: "utf8", timeout: 10000, maxBuffer: 16 * 1024 * 1024 });

  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /notification attempts accepts one optional --message-id <ID>/);
});

await test.test("Mail commands offer explicit verbs and describe delivery and notification behavior", () => {
  for (const command of ["inbox mark", "inbox place", "notification mode", "focus set"]) {
    assert.throws(() => parseArguments(command.split(" ")), /Unknown command/);
  }

  for (const [group, descriptions] of [
    ["outbox", [/includes completed sends/, /outbox list --outcome unresolved/]],
    ["notification", [/affect notifications only/, /--scope mailbox/, /--scope messages/, /--until/]],
    ["focus", [/affect notifications only/, /preserves the current policy/]],
  ]) {
    const help = childProcess.spawnSync(process.execPath, [executableFilePath, group, "--help"], { env: baseEnvironment, encoding: "utf8", timeout: 10000 });

    assert.equal(help.status, 0, help.stderr);

    for (const description of descriptions) assert.match(help.stdout, description);
  }
});

await test.test("C08: exit classification preserves unresolved, unknown, partial, and operational evidence", () => {
  for (const [overall, status] of [["accepted", 0], ["rejected", 2], ["partial", 3], ["unresolved", 4]]) {
    assert.equal(getExitCode({ ok: true, operation: "sendMessage", data: { overall } }), status);
  }

  for (const [code, outcome, status] of [["STORAGE_UNAVAILABLE", "unknown", 4], ["DEADLINE_EXCEEDED", "partial", 4], ["ENGINE_BUSY", "noEffect", 5], ["STORAGE_FULL", "noEffect", 5], ["TRANSPORT_UNAVAILABLE", "noEffect", 5], ["NOTICE_UNAVAILABLE", "noEffect", 2]]) {
    assert.equal(getExitCode({ ok: false, error: { code, outcome } }), status);
  }
});

await test.test("C05: all context tiers and operation-specific deadline ranges remain explicit", async () => {
  const fixture = await createFixture();

  try {
    const clientConfigFilePath = path.join(fixture.tempDirPath, "context.json");

    fs.writeFileSync(clientConfigFilePath, JSON.stringify({ version: 1, instanceManifestFilePath: fixture.manifestFilePath, defaultMailboxId: "configured", format: "text", deadlineMs: 12345 }));

    const configured = core.resolveClientContext({ clientConfigFilePath }, { environment: {} });
    const environment = core.resolveClientContext({ clientConfigFilePath }, { environment: { AGENT_MAIL_MAILBOX: "environment", AGENT_MAIL_FORMAT: "json", AGENT_MAIL_DEADLINE_MS: "23456" } });
    const explicit = core.resolveClientContext({ clientConfigFilePath, defaultMailboxId: "explicit", format: "text", deadlineMs: 34567 }, { environment: { AGENT_MAIL_MAILBOX: "environment", AGENT_MAIL_FORMAT: "json", AGENT_MAIL_DEADLINE_MS: "23456" } });

    assert.deepEqual([configured.defaultMailboxId, configured.format, configured.deadlineMs], ["configured", "text", 12345]);
    assert.deepEqual([environment.defaultMailboxId, environment.format, environment.deadlineMs], ["environment", "json", 23456]);
    assert.deepEqual([explicit.defaultMailboxId, explicit.format, explicit.deadlineMs], ["explicit", "text", 34567]);
    assert.equal(core.resolveClientContext({ instanceManifestFilePath: fixture.manifestFilePath }, { environment: {} }).deadlineMs, 30000);
    assert.equal(core.resolveClientContext({ instanceManifestFilePath: fixture.manifestFilePath, deadlineMs: 600000 }, { environment: {}, operation: "stepEngine" }).valid, true);
    assert.equal(core.resolveClientContext({ instanceManifestFilePath: fixture.manifestFilePath, deadlineMs: 600000 }, { environment: {}, operation: "getInstance" }).valid, false);
    assert.equal(core.resolveClientContext({ instanceManifestFilePath: fixture.manifestFilePath }, { environment: { AGENT_MAIL_DEADLINE_MS: "not-an-integer" } }).valid, false);
    assert.equal(core.resolveClientContext({ instanceManifestFilePath: fixture.manifestFilePath }, { environment: { AGENT_MAIL_DEADLINE_MS: "12345" }, operation: "startEngine" }).deadlineMs, null);
    assert.equal(core.resolveClientContext({ instanceManifestFilePath: fixture.manifestFilePath, clientConfigFilePath: path.join(fixture.tempDirPath, "missing.json") }, { environment: { AGENT_MAIL_CONFIG: clientConfigFilePath } }).valid, false);
  } finally {
    fixture.close();
  }
});

await test.test("C17/C06: first use through CLI only, explicit sender choices, and independent controls", () => {
  const tempDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-first-use-"));

  try {
    const manifestFilePath = path.join(tempDirPath, "instance.json");
    const environment = { AGENT_MAIL_INSTANCE: manifestFilePath, AGENT_MAIL_MAILBOX: "ambient-sender" };
    const created = runCli(["instance", "create", "--input", "-"], { instanceId: "first-use", manifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath: path.join(tempDirPath, "data.sqlite") } } });

    assert.equal(created.status, 0, created.stdout);

    for (const mailboxId of ["producer", "consumer"]) assert.equal(runCli(["mailbox", "create", "--mailbox-id", mailboxId], undefined, environment).status, 0);

    const inventory = runCli(["mailbox", "list"], undefined, environment);

    assert.deepEqual(inventory.result.data.items.map((mailbox) => mailbox.mailboxId), ["producer", "consumer"]);
    assert.equal(runCli(["id", "generate"]).result.data.id.length, 36);
    assert.equal(runCli(["send", "--message-id", "explicit", "--to", "consumer", "--from", "producer", "--text", "hello"], undefined, environment).status, 0);
    assert.equal(runCli(["inbox", "get", "--mailbox", "consumer", "--message-id", "explicit"], undefined, environment).result.data.metadata.senderMailboxId, "producer");
    assert.equal(runCli(["send", "--input", "-"], { messageId: "null-sender", recipientAddresses: [{ instanceId: "first-use", mailboxId: "consumer" }], senderMailboxId: null, body: "hello" }, environment).status, 2);
    assert.equal(runCli(["inbox", "get", "--mailbox", "consumer", "--message-id", "null-sender"], undefined, environment).status, 2);

    const until = new Date(Date.now() + 60000).toISOString();

    assert.equal(runCli(["notification", "snooze", "--request-id", "snooze", "--scope", "mailbox", "--mailbox", "consumer", "--until", until], undefined, environment).status, 0);
    const snoozed = runCli(["notification", "status", "--mailbox", "consumer"], undefined, environment);

    assert.deepEqual(snoozed.result.data.effectiveMode, { mode: "snoozed", until });
    assert.equal(runCli(["send", "--message-id", "during-snooze", "--to", "consumer", "--from", "producer", "--text", "still delivered"], undefined, environment).status, 0);
    assert.equal(runCli(["notification", "mute", "--request-id", "mute", "--scope", "messages", "--mailbox", "consumer", "--message-id", "explicit"], undefined, environment).status, 0);
    assert.equal(runCli(["notification", "resume", "--request-id", "resume", "--scope", "mailbox", "--mailbox", "consumer"], undefined, environment).status, 0);

    const status = runCli(["notification", "status", "--mailbox", "consumer", "--message-id", "explicit"], undefined, environment);

    assert.equal(status.result.data.effectiveMode.mode, "active");
    assert.equal(status.result.data.messages[0].configuredMode.mode, "muted");

    const inbox = runCli(["inbox", "list", "--mailbox", "consumer", "--placement", "inbox", "--read-state", "unread"], undefined, environment);

    assert.deepEqual(inbox.result.data.items.map((item) => item.messageId), ["explicit", "during-snooze"]);

    const route = runCli(["notification", "route", "configure", "--input", "-"], { requestId: "route", mailboxId: "consumer", action: { kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.stdin.resume()"], workingDirPath: tempDirPath } }, environment);

    assert.equal(route.status, 0, route.stdout);
    assert.equal(runCli(["notification", "retry", "--request-id", "retry", "--mailbox", "consumer"], undefined, environment).status, 0);
    assert.equal(runCli(["notification", "route", "get", "--mailbox", "consumer"], undefined, environment).result.data.route.enabled, false);
  } finally {
    fs.rmSync(tempDirPath, { recursive: true, force: true });
  }
});

async function createFixture() {
  const tempDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-cli-"));
  const manifestFilePath = path.join(tempDirPath, "instance.json");
  const context = { instanceManifestFilePath: manifestFilePath, defaultMailboxId: "sender" };
  const created = await core.execute("createInstance", { instanceId: "cli-test", manifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath: path.join(tempDirPath, "data.sqlite") } } });

  assert.equal(created.ok, true, JSON.stringify(created));

  for (const mailboxId of ["sender", "recipient"]) assert.equal((await core.execute("createMailbox", { mailboxId }, context)).ok, true);

  return { tempDirPath, manifestFilePath, context, close: () => fs.rmSync(tempDirPath, { recursive: true, force: true }) };
}

function runCli(arguments_, input, environment = {}) {
  const execution = childProcess.spawnSync(process.execPath, [executableFilePath, ...arguments_], { env: { ...baseEnvironment, ...environment }, input: typeof input === "string" || Buffer.isBuffer(input) ? input : input === undefined ? undefined : JSON.stringify(input), encoding: "utf8", timeout: 10000, maxBuffer: 16 * 1024 * 1024 });

  assert.equal(execution.error, undefined, `${execution.error}\n${execution.stdout}\n${execution.stderr}`);

  assert.ok(execution.stdout.trim(), `Missing CLI output for ${arguments_.join(" ")}: status=${execution.status} signal=${execution.signal} ${execution.stderr}`);

  return { ...execution, result: JSON.parse(execution.stdout) };
}

function normalizeObservation(value) {
  if (Array.isArray(value)) return value.map(normalizeObservation);
  if (!value || typeof value !== "object") return value;

  return Object.fromEntries(Object.entries(value).filter(([field]) => !["evaluatedAt", "observedAt", "ownerEpoch", "lastHeartbeatAt", "lastReconciliationAt", "lastReconciliationOwnerEpoch"].includes(field)).map(([field, child]) => [field, normalizeObservation(child)]));
}
