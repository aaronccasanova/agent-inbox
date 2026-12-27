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
const baseEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_MAIL_")));

await test.test("Durable CLI sends retain unresolved responsibility, query without dispatch, and preserve cancellation through pruning and replay", async (testContext) => {
  const fixture = await createFixture(testContext, "origin");
  const body = { text: "Unicode 雪\n$(literal)", values: [3, 1, 2] };
  const sent = fixture.run(["send", "--message-id", "remote", "--to", "destination/recipient", "--body-json", JSON.stringify(body)]);

  assert.equal(sent.status, 4, sent.stdout);
  assert.equal(sent.result.data.overall, "unresolved");
  assert.equal(sent.result.data.dispatchState, "blocked");
  assert.equal(sent.result.version, 2);

  const retained = fixture.run(["outbox", "get", "--message-id", "remote"]);
  const status = fixture.run(["send", "status", "--message-id", "remote"]);
  const list = fixture.run(["outbox", "list", "--destination", "destination/recipient", "--outcome", "unresolved", "--dispatch-state", "blocked"]);

  assert.equal(retained.status, 0, retained.stdout);
  assert.deepEqual(retained.result.data.body, body);
  assert.deepEqual(retained.result.data.metadata.senderAddress, { instanceId: "origin", mailboxId: "sender" });
  assert.deepEqual(retained.result.data.metadata.recipientAddresses, [{ instanceId: "destination", mailboxId: "recipient" }]);
  assert.deepEqual(status.result.data.sendResult, sent.result.data);
  assert.deepEqual(list.result.data.items.map((item) => item.messageId), ["remote"]);
  assert.ok(list.result.data.items.every((item) => !Object.hasOwn(item, "body")));
  assert.deepEqual(fixture.run(["outbox", "get", "--message-id", "remote"]).result.data, retained.result.data);

  const activePrune = fixture.run(["outbox", "prune", "--request-id", "prune-active", "--message-id", "remote"]);
  const wrongRevision = fixture.run(["outbox", "cancel", "--request-id", "cancel-wrong", "--message-id", "remote", "--expected-revision", "999"]);

  assert.equal(activePrune.status, 2, activePrune.stdout);
  assert.equal(activePrune.result.error.code, "OUTBOX_MESSAGE_ACTIVE");
  assert.equal(wrongRevision.status, 2, wrongRevision.stdout);
  assert.equal(wrongRevision.result.error.code, "REVISION_CONFLICT");

  const cancelled = fixture.run(["outbox", "cancel", "--request-id", "cancel", "--message-id", "remote", "--expected-revision", retained.result.data.metadata.revision]);
  const cancelledReplay = fixture.run(["outbox", "cancel", "--request-id", "cancel", "--message-id", "remote", "--expected-revision", retained.result.data.metadata.revision]);
  const pruned = fixture.run(["outbox", "prune", "--input", "-"], { requestId: "prune", mailboxId: "sender", messageId: "remote" });

  assert.equal(cancelled.status, 0, cancelled.stdout);
  assert.equal(cancelledReplay.status, 0, cancelledReplay.stdout);
  assert.equal(cancelledReplay.result.replayed, true);
  assert.deepEqual(cancelledReplay.result.data, cancelled.result.data);
  assert.equal(pruned.status, 0, pruned.stdout);

  const afterPrune = fixture.run(["outbox", "get", "--message-id", "remote"]);
  const replayedSend = fixture.run(["send", "--input", "-"], { messageId: "remote", recipientAddresses: [{ instanceId: "destination", mailboxId: "recipient" }], body });

  assert.equal(afterPrune.result.data.contentAvailable, false);
  assert.equal(afterPrune.result.data.body, null);
  assert.equal(afterPrune.result.data.metadata.dispatchState, "cancelled");
  assert.equal(replayedSend.status, 4, replayedSend.stdout);
  assert.equal(replayedSend.result.data.dispatchState, "cancelled");
  assert.deepEqual(fixture.run(["outbox", "get", "--message-id", "remote"]).result.data, afterPrune.result.data);

  for (const arguments_ of [
    ["outbox", "get", "--message-id", "remote", "--message-id", "other"],
    ["outbox", "list", "--destination", "invalid/three/parts"],
    ["outbox", "list", "--input", "-", "--outcome", "accepted"],
    ["outbox", "cancel", "--message-id", "remote", "--expected-revision", "1", "--expected-revision", "2"],
  ]) {
    assert.equal(fixture.run(arguments_, {}).status, 2);
  }
});

await test.test("Outbox traversal preserves empty filtered pages, caps, cursor continuation, and API parity", async (testContext) => {
  const fixture = await createFixture(testContext, "origin");

  assert.equal(fixture.run(["send", "--message-id", "local", "--to", "recipient", "--text", "local"]).status, 0);
  assert.equal(fixture.run(["send", "--message-id", "remote", "--to", "destination/recipient", "--text", "remote"]).status, 4);

  const single = fixture.run(["outbox", "list", "--outcome", "unresolved", "--limit", "1"]);
  const allPages = fixture.run(["outbox", "list", "--outcome", "unresolved", "--limit", "1", "--pages", "all"]);
  const capped = fixture.run(["outbox", "list", "--pages", "1", "--input", "-"], { mailboxId: "sender", outcome: "unresolved", limit: 1 });

  assert.equal(single.status, 0, single.stdout);
  assert.deepEqual(single.result.data.items, []);
  assert.ok(single.result.data.nextCursor);
  assert.equal(allPages.status, 0, allPages.stdout);
  assert.deepEqual(allPages.results.map((result) => result.data.items.map((item) => item.messageId)), [[], ["remote"]]);
  assert.equal(allPages.results[1].data.nextCursor, null);
  assert.equal(capped.results.length, 1);
  assert.ok(capped.result.data.nextCursor);

  const resumed = fixture.run(["outbox", "list", "--pages=all", "--cursor", capped.result.data.nextCursor]);
  const api = await core.execute("listOutboxMessages", { mailboxId: "sender", cursor: capped.result.data.nextCursor }, fixture.context);

  assert.equal(resumed.status, 0, resumed.stdout);
  assert.deepEqual(resumed.result.data.items, JSON.parse(JSON.stringify(api.data.items)));
  assert.equal(resumed.result.data.nextCursor, null);
  assert.equal(fixture.run(["outbox", "list", "--cursor", capped.result.data.nextCursor, "--outcome", "accepted"]).result.error.code, "CURSOR_INVALID");
});

await test.test("CLI peer configuration and foreground transport deliver qualified messages and honor origin-selected controls", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const recipient = await createFixture(testContext, "destination");
  const credentialFilePath = path.join(recipient.tempDirPath, "credential");

  fs.writeFileSync(credentialFilePath, "bounded-test-credential-0123456789abcdef");

  const server = await startServer(testContext, recipient, { host: "127.0.0.1", port: 0, authorizedOrigins: [{ instanceId: "origin", credentialFilePath }] });
  const peerInput = { requestId: "peer", instanceId: "destination", recoveryGeneration: server.started.data.recoveryGeneration, endpointUrl: server.started.data.endpointUrl, credentialFilePath };
  const configured = sender.run(["peer", "configure", "--input", "-"], peerInput);

  assert.equal(configured.status, 0, configured.stdout);
  assert.equal(sender.run(["peer", "get", "--peer-instance", "destination"]).result.data.peer.instanceId, "destination");
  assert.equal(configured.stdout.includes("bounded-test-credential-0123456789abcdef"), false);

  const sent = sender.run(["send", "--message-id", "qualified", "--to", "destination/recipient", "--reply-to", "origin/sender", "--in-reply-to", "earlier", "--in-reply-to-origin", "destination", "--text", "remote body"]);

  assert.equal(sent.status, 4, sent.stdout);

  const step = sender.run(["engine", "step"]);

  assert.equal(step.status, 0, step.stdout);
  assert.equal(sender.run(["send", "status", "--message-id", "qualified"]).result.data.sendResult.overall, "accepted");
  assert.equal(recipient.run(["inbox", "get", "--mailbox", "recipient", "--message-id", "qualified"]).status, 2);

  const received = recipient.run(["inbox", "get", "--mailbox", "recipient", "--origin-instance", "origin", "--message-id", "qualified"]);

  assert.equal(received.status, 0, received.stdout);
  assert.equal(received.result.data.body, "remote body");
  assert.equal(received.result.data.metadata.originInstanceId, "origin");
  assert.equal(received.result.data.metadata.replyInstanceId, "origin");
  assert.equal(received.result.data.metadata.inReplyToOriginInstanceId, "destination");

  const marked = recipient.run(["inbox", "mark-read", "--mailbox", "recipient", "--origin-instance", "origin", "--message-id", "qualified", "--request-id", "read-qualified"]);
  const muted = recipient.run(["notification", "mute", "--mailbox", "recipient", "--scope", "messages", "--origin-instance", "origin", "--message-id", "qualified", "--request-id", "mute-qualified"]);
  const status = recipient.run(["notification", "status", "--mailbox", "recipient", "--origin-instance", "origin", "--message-id", "qualified"]);

  assert.equal(marked.status, 0, marked.stdout);
  assert.equal(muted.status, 0, muted.stdout);
  assert.equal(status.status, 0, status.stdout);
  assert.equal(status.result.data.messages[0].configuredMode.mode, "muted");
  assert.equal(recipient.run(["inbox", "list", "--mailbox", "recipient", "--origin-instance", "origin", "--read-state", "read"]).result.data.items.length, 1);
  assert.equal(recipient.run(["notification", "attempts", "--mailbox", "recipient", "--origin-instance", "origin", "--message-id", "qualified", "--pages", "all"]).status, 0);
  assert.equal(recipient.run(["transport", "serve", "--deadline-ms", "1000", "--input", "-"], { port: 0, authorizedOrigins: [] }).status, 2);

  server.processHandle.kill("SIGTERM");
  const stopped = await server.completion;

  assert.equal(stopped.status, 0, stopped.stderr);
  assert.deepEqual(stopped.results.map((result) => result.data.event), ["started", "stopped"]);
  assert.equal(stopped.results[1].data.reason, "signal");
  assert.ok(stopped.results.every((result) => result.version === 2 && result.operation === "startTransportServer"));
});

await test.test("Offline CLI restoration bypasses ambient instance opening and quarantines a new copy", async (testContext) => {
  const fixture = await createFixture(testContext, "origin");
  const input = { sourceManifestFilePath: fixture.context.instanceManifestFilePath, targetManifestFilePath: path.join(fixture.tempDirPath, "restored.json"), targetDatabaseFilePath: path.join(fixture.tempDirPath, "restored.sqlite") };

  assert.equal(fixture.run(["send", "--message-id", "pending", "--to", "destination/recipient", "--text", "retained"]).status, 4);

  const source = await core.execute("getInstance", {}, fixture.context);
  const restored = runCli(["instance", "restore", "--input", "-"], input, { AGENT_MAIL_INSTANCE: path.join(fixture.tempDirPath, "unopenable.json") });

  assert.equal(restored.status, 0, restored.stdout);
  assert.equal(restored.result.data.instance.schemaVersion, 1);
  assert.equal(restored.result.data.quarantined, true);
  assert.notEqual(restored.result.data.instance.recoveryGeneration, source.data.recoveryGeneration);

  const retained = runCli(["outbox", "get", "--instance", input.targetManifestFilePath, "--mailbox", "sender", "--message-id", "pending"]);

  assert.equal(retained.status, 0, retained.stdout);
  assert.equal(retained.result.data.body, "retained");
  assert.equal(retained.result.data.metadata.dispatchState, "blocked");
  assert.deepEqual((await core.execute("getInstance", {}, fixture.context)).data, source.data);
  assert.equal(runCli(["instance", "restore", "--input", "-"], input).status, 2);
});

await test.test("Lookups distinguish the mailbox, its inbox, and its outbox messages", async (testContext) => {
  const fixture = await createFixture(testContext, "origin");
  const sent = fixture.run(["send", "--message-id", "review", "--to", "recipient", "--text", "Ready"]);

  assert.equal(sent.status, 0, sent.stdout);
  assert.equal(fixture.run(["outbox", "get", "--message-id", "review"]).status, 0);
  assert.equal(fixture.run(["inbox", "get", "--mailbox", "recipient", "--message-id", "review"]).status, 0);

  const missingCopy = fixture.run(["inbox", "get", "--message-id", "review"]).result.error;
  assert.equal(missingCopy.code, "MESSAGE_NOT_FOUND");
  assert.equal(missingCopy.message, "Message is not retained in this inbox.");

  for (const action of ["get", "cancel", "prune"]) {
    const request = action === "get" ? [] : ["--request-id", action];
    const missing = fixture.run(["outbox", action, "--mailbox", "recipient", "--message-id", "review", ...request]).result.error;

    assert.equal(missing.code, "OUTBOX_MESSAGE_NOT_FOUND");
    assert.deepEqual(missing.details, { mailboxId: "recipient", messageId: "review" });
  }

  const missingSend = fixture.run(["outbox", "get", "--message-id", "absent"]).result.error;
  assert.equal(missingSend.code, "OUTBOX_MESSAGE_NOT_FOUND");
  const missingMailbox = fixture.run(["outbox", "get", "--mailbox", "absent", "--message-id", "review"]).result.error;
  assert.equal(missingMailbox.code, "MAILBOX_NOT_FOUND");
});

async function createFixture(testContext, instanceId) {
  const tempDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-cli-outbox-"));
  const context = { instanceManifestFilePath: path.join(tempDirPath, "instance.json"), defaultMailboxId: "sender" };
  const created = await core.execute("createInstance", { instanceId, manifestFilePath: context.instanceManifestFilePath, storage: { driver: "sqlite", options: { databaseFilePath: path.join(tempDirPath, "data.sqlite") } } });

  assert.equal(created.ok, true, JSON.stringify(created));
  testContext.after(() => fs.rmSync(tempDirPath, { recursive: true, force: true }));

  for (const mailboxId of ["sender", "recipient"]) assert.equal((await core.execute("createMailbox", { mailboxId }, context)).ok, true);

  return { tempDirPath, context, run: (arguments_, input) => runCli(arguments_, input, { AGENT_MAIL_INSTANCE: context.instanceManifestFilePath, AGENT_MAIL_MAILBOX: "sender" }) };
}

function runCli(arguments_, input, environment = {}) {
  const execution = childProcess.spawnSync(process.execPath, [executableFilePath, ...arguments_], { env: { ...baseEnvironment, ...environment }, input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8", timeout: 15000, maxBuffer: 16 * 1024 * 1024 });

  assert.equal(execution.error, undefined, `${execution.error}\n${execution.stdout}\n${execution.stderr}`);
  assert.ok(execution.stdout.trim(), execution.stderr);

  const results = execution.stdout.trim().split("\n").map((line) => JSON.parse(line));

  return { ...execution, results, result: results[0] };
}

async function startServer(testContext, fixture, input) {
  const processHandle = childProcess.spawn(process.execPath, [executableFilePath, "transport", "serve", "--instance", fixture.context.instanceManifestFilePath, "--input", "-"], { env: baseEnvironment, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const timeout = setTimeout(() => processHandle.kill("SIGKILL"), 15000);
  const completion = new Promise((resolve) => processHandle.once("close", (status) => {
    clearTimeout(timeout);
    resolve({ status, stderr, results: stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) });
  }));
  const started = new Promise((resolve, reject) => {
    processHandle.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (!stdout.includes("\n")) return;
      const result = JSON.parse(stdout.split("\n")[0]);
      if (result.ok && result.data.event === "started") resolve(result);
      else reject(new Error(JSON.stringify(result)));
    });
    processHandle.once("close", () => reject(new Error(`Transport exited before startup: ${stdout}\n${stderr}`)));
    processHandle.once("error", reject);
  });

  processHandle.stderr.on("data", (chunk) => { stderr += chunk; });
  processHandle.stdin.end(JSON.stringify(input));
  testContext.after(async () => {
    if (processHandle.exitCode === null) processHandle.kill("SIGTERM");
    await completion;
  });

  return { processHandle, started: await started, completion };
}
