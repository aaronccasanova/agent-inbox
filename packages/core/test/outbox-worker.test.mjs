import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";
import * as url from "node:url";

import { stepEngine } from "../src/engine.mjs";
import { execute } from "../src/index.mjs";
import { AgentMailError } from "../src/errors.mjs";
import { getOutboxEnvelope } from "../src/outbox.mjs";
import { openStore } from "../src/storage.mjs";
import { deliverRemoteMessage, startTransportServer, validatePeerEndpoint } from "../src/transport.mjs";

const inspection = { inspectionExecutableFilePath: process.execPath };
const coreModuleUrl = new URL("../src/index.mjs", import.meta.url).href;
const engineModuleUrl = new URL("../src/engine.mjs", import.meta.url).href;
const storageModuleUrl = new URL("../src/storage.mjs", import.meta.url).href;

async function createFixture(testContext, instanceId) {
  const fixtureDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-outbox-"));
  const context = { instanceManifestFilePath: path.join(fixtureDirPath, "instance.json") };
  let now = Date.parse("2030-01-01T00:00:00.000Z");
  let requestNumber = 0;
  const creation = await execute("createInstance", {
    instanceId,
    manifestFilePath: context.instanceManifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath: path.join(fixtureDirPath, "mailbox.sqlite") } },
    settings: { delivery: { attemptDeadlineMs: 200, retryBaseMs: 100, retryMaximumMs: 400, blockedCheckMs: 1000 }, schedule: { reconcileIntervalMs: 100 } },
  });

  assert.equal(creation.ok, true, JSON.stringify(creation.error));
  const store = openStore(context);
  const credentialFilePath = path.join(fixtureDirPath, "credential");
  fs.writeFileSync(credentialFilePath, "a".repeat(64), { mode: 0o600 });

  testContext.after(() => { store.close(); fs.rmSync(fixtureDirPath, { recursive: true, force: true }); });

  const fixture = {
    context, store, fixtureDirPath, instanceId, credentialFilePath,
    now: () => now,
    advance(milliseconds) { now += milliseconds; },
    async call(operation, input = {}, options = {}) {
      const mutating = ["configurePeer", "cancelOutboxMessage", "pruneOutboxMessage", "deleteInboxMessages", "setReadState", "setPlacement", "configureRoute", "setRouteEnabled"];
      const operationInput = mutating.includes(operation) ? { requestId: `request-${++requestNumber}`, ...input } : input;
      const result = await execute(operation, operationInput, store, { clock: () => now, ...options });
      assert.equal(result.ok, true, JSON.stringify(result.error));
      return operation === "getSendStatus" ? result.data.sendResult : result.data;
    },
    async send(messageId, recipientAddresses, extra = {}, options = {}) {
      return fixture.call("sendMessage", { messageId, senderMailboxId: "sender", recipientAddresses, body: { exact: "retained outbox body", nested: [1, true] }, ...extra }, options);
    },
    async step(options = {}, input = {}) {
      return stepEngine(store, { ...inspection, ...input }, { clock: () => now, random: () => 1, ...options });
    },
    async serve(origins, options = {}) {
      const handle = await startTransportServer(store, { host: "127.0.0.1", port: 0, authorizedOrigins: origins.map((origin) => ({ instanceId: origin.instanceId, credentialFilePath: origin.credentialFilePath })) }, { clock: () => now, ...options });
      testContext.after(() => handle.stop());
      return handle;
    },
    async peer(receiver, endpointUrl) {
      return fixture.call("configurePeer", { instanceId: receiver.instanceId, recoveryGeneration: receiver.store.read((state) => state.instance.recoveryGeneration), endpointUrl, credentialFilePath });
    },
  };

  await fixture.call("createMailbox", { mailboxId: "sender" });
  await fixture.call("createMailbox", { mailboxId: "receiver" });
  return fixture;
}

test.test("O01: authenticated independent instances accept identical replay once, including after deletion and across two origins", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const otherSender = await createFixture(testContext, "other-origin");
  const receiver = await createFixture(testContext, "destination");
  const server = await receiver.serve([sender, otherSender]);
  await sender.peer(receiver, server.started.endpointUrl);
  await otherSender.peer(receiver, server.started.endpointUrl);
  const destinations = [{ instanceId: receiver.instanceId, mailboxId: "receiver" }];

  assert.equal((await sender.send("shared-id", destinations)).overall, "unresolved");
  assert.equal((await sender.step()).outboxAttemptsSettled, 1);
  await otherSender.send("shared-id", destinations, { body: "other origin body" });
  await otherSender.step();

  const messages = await receiver.call("listInboxMessages", { mailboxId: "receiver" });
  assert.deepEqual(messages.items.map((item) => item.originInstanceId).sort(), ["origin", "other-origin"]);
  await receiver.call("configureRoute", { mailboxId: "receiver", action: { kind: "command", executableFilePath: process.execPath, arguments: [], workingDirPath: receiver.fixtureDirPath } });
  await receiver.call("setRouteEnabled", { mailboxId: "receiver", enabled: true });
  await receiver.step({ deliver: async () => ({ outcome: "submitted" }) });
  const notice = receiver.store.read((state) => Object.values(state.attempts)[0]);
  assert.deepEqual(notice.coverage.map((member) => member.originInstanceId).sort(), ["origin", "other-origin"]);
  for (const origin of [sender, otherSender]) {
    const filteredAttempts = await receiver.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "shared-id", originInstanceId: origin.instanceId });
    assert.equal(filteredAttempts.items.length, 1);
    const notificationStatus = await receiver.call("getNotificationStatus", { mailboxId: "receiver", messageIds: ["shared-id"], originInstanceId: origin.instanceId });
    assert.equal(notificationStatus.messages[0].originInstanceId, origin.instanceId);
    assert.equal(notificationStatus.messages[0].repeatStage, 1);
  }
  assert.equal((await receiver.call("listNotificationAttempts", { mailboxId: "receiver", messageId: "shared-id" })).items.length, 0);
  const original = await receiver.call("getInboxMessage", { mailboxId: "receiver", messageId: "shared-id", originInstanceId: sender.instanceId });
  assert.deepEqual(original.body, { exact: "retained outbox body", nested: [1, true] });
  await receiver.call("setReadState", { mailboxId: "receiver", originInstanceId: sender.instanceId, messageIds: ["shared-id"], readState: "read" });
  await receiver.call("setPlacement", { mailboxId: "receiver", originInstanceId: sender.instanceId, messageIds: ["shared-id"], placement: "archived" });
  await receiver.call("deleteInboxMessages", { mailboxId: "receiver", originInstanceId: sender.instanceId, messageIds: ["shared-id"] });

  const envelope = sender.store.read((state) => getOutboxEnvelope(state, state.sends["shared-id"], state.sends["shared-id"].recipients[0]));
  const peer = sender.store.read((state) => state.peers[receiver.instanceId]);
  const replay = await deliverRemoteMessage(peer, envelope);
  assert.equal(replay.receipt.status, "accepted");
  assert.equal((await receiver.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 1);
  const conflicting = await deliverRemoteMessage(peer, { ...envelope, intent: { ...envelope.intent, body: "changed" } });
  assert.equal(conflicting.code, "INTENT_CONFLICT");
  assert.equal(conflicting.kind, "blocked");
  assert.equal((await sender.call("getOutboxMessage", { mailboxId: "sender", messageId: "shared-id" })).contentAvailable, true);
});

test.test("O02: a lost acceptance response survives cancellation and body pruning through read-only receipt reconciliation", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  let requestCount = 0;
  const server = await receiver.serve([sender], { afterAcceptance({ request, response }) {
    if (request.intent && requestCount++ === 0) response.destroy();
  } });
  await sender.peer(receiver, server.started.endpointUrl);
  await sender.send("lost-response", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  await sender.step();
  const uncertain = await sender.call("getSendStatus", { messageId: "lost-response" });
  assert.equal(uncertain.recipients[0].evidence, "unknown");
  assert.equal((await receiver.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 1);

  await sender.call("cancelOutboxMessage", { mailboxId: "sender", messageId: "lost-response" });
  await sender.call("pruneOutboxMessage", { mailboxId: "sender", messageId: "lost-response" });
  sender.advance(100);
  assert.equal((await sender.call("getSendStatus", { messageId: "lost-response" })).overall, "unresolved");
  await sender.step();
  const accepted = await sender.call("getSendStatus", { messageId: "lost-response" });
  assert.equal(accepted.overall, "accepted");
  assert.equal(requestCount, 1);
  assert.equal((await sender.call("getOutboxMessage", { mailboxId: "sender", messageId: "lost-response" })).contentAvailable, false);
});

test.test("A restarted worker recovers a lost acceptance after deletion without redelivery or a new notice", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  const mailboxId = "receiver";
  const messageId = "lost-acceptance";
  const recipientAddresses = [{ instanceId: receiver.instanceId, mailboxId }];
  const requests = [];
  const server = await receiver.serve([sender], {
    afterAcceptance({ request, response }) {
      requests.push(request.intent ? "send" : "receipt");
      if (requests.length === 1) response.destroy();
    },
  });

  await sender.peer(receiver, server.started.endpointUrl);
  await receiver.call("configureRoute", {
    mailboxId, action: { kind: "command", executableFilePath: process.execPath, arguments: [], workingDirPath: receiver.fixtureDirPath },
  });
  await receiver.call("setRouteEnabled", { mailboxId, enabled: true });
  await sender.send(messageId, recipientAddresses);

  async function runSender() {
    const worker = await runWorkerProcess(`
      import { stepEngine } from ${JSON.stringify(coreModuleUrl)};
      const result = await stepEngine(${JSON.stringify(sender.context)}, {}, { clock: () => ${sender.now()} });
      process.stdout.write(JSON.stringify(result));
    `);

    assert.equal(worker.status, 0, worker.stderr);
    const result = JSON.parse(worker.stdout);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.data.outboxAttemptsSettled, 1);
  }

  await runSender();
  assert.equal((await sender.call("getSendStatus", { messageId })).recipients[0].evidence, "unknown");
  const original = await receiver.call("getInboxMessage", { mailboxId, messageId, originInstanceId: sender.instanceId });
  const deletion = await receiver.call("deleteInboxMessages", { mailboxId, messageIds: [messageId], originInstanceId: sender.instanceId });
  assert.equal(deletion.resources[0].kind, "inboxMessage");

  sender.advance(500);
  await runSender();
  const recovered = await sender.call("getSendStatus", { messageId });
  assert.equal(recovered.overall, "accepted");
  assert.equal(recovered.recipients[0].acceptedAt, original.metadata.acceptedAt);
  assert.equal(recovered.recipients[0].position, original.metadata.position);
  assert.deepEqual(await sender.send(messageId, recipientAddresses), recovered);

  const changed = await execute("sendMessage", { messageId, senderMailboxId: "sender", recipientAddresses, body: "changed" }, sender.context);
  assert.equal(changed.error.code, "INTENT_CONFLICT");
  assert.deepEqual(requests, ["send", "receipt"]);
  assert.deepEqual((await receiver.call("listInboxMessages", { mailboxId, placement: "any" })).items, []);
  assert.equal((await receiver.step({ deliver: async () => ({ outcome: "submitted" }) })).attemptsStarted, 0);
  assert.deepEqual((await receiver.call("listNotificationAttempts", { mailboxId })).items, []);
});

test.test("O03: authentication and generation mismatches block dispatch without silently retargeting committed recipients", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  const server = await receiver.serve([sender]);
  await sender.peer(receiver, server.started.endpointUrl);
  await sender.send("auth", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  fs.writeFileSync(sender.credentialFilePath, "b".repeat(64));
  await sender.step();
  const blocked = await sender.call("getSendStatus", { messageId: "auth" });
  assert.equal(blocked.recipients[0].dispatchState, "blocked");
  assert.equal(blocked.recipients[0].code, "AUTHENTICATION_FAILED");
  assert.equal(JSON.stringify(blocked).includes("a".repeat(64)), false);
  assert.equal(JSON.stringify(blocked).includes("b".repeat(64)), false);
  assert.equal((await sender.step()).outboxAttemptsStarted, 0);
  fs.writeFileSync(sender.credentialFilePath, "a".repeat(64));
  sender.advance(1000);
  await sender.step();
  assert.equal((await sender.call("getSendStatus", { messageId: "auth" })).overall, "accepted");

  await sender.send("restored", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  receiver.store.transact((state) => { state.instance.recoveryGeneration = crypto.randomUUID(); });
  await sender.step();
  const mismatch = await sender.call("getSendStatus", { messageId: "restored" });
  assert.equal(mismatch.recipients[0].code, "DESTINATION_MISMATCH");
  assert.equal((await receiver.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 1);
  await sender.peer(receiver, server.started.endpointUrl);
  sender.advance(1000);
  assert.equal((await sender.step()).outboxAttemptsStarted, 0);
  assert.equal((await sender.call("getSendStatus", { messageId: "restored" })).recipients[0].code, "DESTINATION_MISMATCH");
  assert.throws(() => validatePeerEndpoint("http://example.com"), { code: "CONFIG_INVALID" });
  assert.throws(() => validatePeerEndpoint("http://user:secret@127.0.0.1"), { code: "CONFIG_INVALID" });
});

test.test("O04: caller exit leaves a complete local outbox and fresh worker progresses only unresolved destinations without notifications", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  await sender.call("createMailbox", { mailboxId: "delayed" });
  const childSource = `
    import {execute} from ${JSON.stringify(coreModuleUrl)};
    const context = ${JSON.stringify(sender.context)};
    const result = await execute('sendMessage', {messageId:'caller-exit',senderMailboxId:'sender',recipientAddresses: [{ instanceId: 'origin', mailboxId: 'receiver' }, { instanceId: 'origin', mailboxId: 'missing' }, { instanceId: 'origin', mailboxId: 'delayed' }],body:{proof:'available only in committed sender history'}}, context, {recipientAvailability: mailboxId => mailboxId === 'delayed' ? {code:'STORAGE_UNAVAILABLE',evidence:'notAccepted'} : null});
    process.stdout.write(JSON.stringify(result));
  `;
  const caller = childProcess.spawnSync(process.execPath, ["--input-type=module", "-e", childSource], { encoding: "utf8" });
  assert.equal(caller.status, 0, caller.stderr);
  assert.equal(JSON.parse(caller.stdout).data.overall, "unresolved");
  await sender.call("deleteInboxMessages", { mailboxId: "receiver", messageIds: ["caller-exit"] });
  await sender.call("createMailbox", { mailboxId: "missing" });

  for (let observation = 0; observation < 3; observation += 1) {
    const status = await sender.call("getSendStatus", { messageId: "caller-exit" });
    assert.equal(status.recipients.find((recipient) => recipient.mailboxId === "delayed").status, "unresolved");
  }

  const workerSource = `
    import {stepEngine} from ${JSON.stringify(engineModuleUrl)};
    import {openStore} from ${JSON.stringify(storageModuleUrl)};
    const store = openStore(${JSON.stringify(sender.context)});
    const result = await stepEngine(store, {inspectionExecutableFilePath:process.execPath});
    store.close();
    process.stdout.write(JSON.stringify(result));
  `;
  const worker = childProcess.spawnSync(process.execPath, ["--input-type=module", "-e", workerSource], { encoding: "utf8" });
  assert.equal(worker.status, 0, worker.stderr);
  assert.equal(JSON.parse(worker.stdout).outboxAttemptsSettled, 1);
  const status = await sender.call("getSendStatus", { messageId: "caller-exit" });
  assert.equal(status.recipients.find((recipient) => recipient.mailboxId === "missing").status, "rejected");
  assert.equal(status.recipients.find((recipient) => recipient.mailboxId === "delayed").status, "accepted");
  assert.equal((await sender.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 0);
  assert.equal((await sender.call("listInboxMessages", { mailboxId: "missing" })).items.length, 0);
  assert.deepEqual((await sender.call("getInboxMessage", { mailboxId: "delayed", messageId: "caller-exit" })).body, { proof: "available only in committed sender history" });
  assert.equal(sender.store.read((state) => Object.keys(state.routes).length), 0);
});

test.test("O05: no initially accepted recipient survives caller and worker exits with bounded retry pacing", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  const server = await receiver.serve([sender]);
  const endpointUrl = server.started.endpointUrl;
  await server.stop();
  await sender.peer(receiver, endpointUrl);
  const caller = childProcess.spawnSync(process.execPath, ["--input-type=module", "-e", `
    import {execute} from ${JSON.stringify(coreModuleUrl)};
    const result = await execute('sendMessage',{messageId:'none-accepted',senderMailboxId:'sender',recipientAddresses:[{instanceId:'destination',mailboxId:'receiver'}],body:'survives both processes'},${JSON.stringify(sender.context)});
    process.stdout.write(JSON.stringify(result));
  `], { encoding: "utf8" });
  assert.equal(caller.status, 0, caller.stderr);
  assert.equal(JSON.parse(caller.stdout).data.overall, "unresolved");

  const workerSource = `
    import {stepEngine} from ${JSON.stringify(engineModuleUrl)};
    import {openStore} from ${JSON.stringify(storageModuleUrl)};
    const store = openStore(${JSON.stringify(sender.context)});
    process.stdout.write(JSON.stringify(await stepEngine(store,{inspectionExecutableFilePath:process.execPath})));
    store.close();
  `;
  const firstWorker = await runWorkerProcess(workerSource);
  assert.equal(firstWorker.status, 0, firstWorker.stderr);
  assert.equal(JSON.parse(firstWorker.stdout).outboxAttemptsSettled, 1);
  assert.equal((await sender.call("getSendStatus", { messageId: "none-accepted" })).overall, "unresolved");
  const recoveredServer = await receiver.serve([sender]);
  await sender.peer(receiver, recoveredServer.started.endpointUrl);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const secondWorker = await runWorkerProcess(workerSource);
  assert.equal(secondWorker.status, 0, secondWorker.stderr);
  assert.equal((await sender.call("getSendStatus", { messageId: "none-accepted" })).overall, "accepted");
  assert.equal((await receiver.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 1);
});

async function runWorkerProcess(source, environment = {}) {
  const processHandle = childProcess.spawn(process.execPath, ["--input-type=module", "-e", source], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...environment } });
  let stdout = "";
  let stderr = "";

  processHandle.stdout.setEncoding("utf8");
  processHandle.stderr.setEncoding("utf8");
  processHandle.stdout.on("data", (chunk) => { stdout += chunk; });
  processHandle.stderr.on("data", (chunk) => { stderr += chunk; });

  const status = await new Promise((resolve, reject) => {
    processHandle.once("error", reject);
    processHandle.once("exit", resolve);
  });

  return { status, stdout, stderr };
}


test.test("O06: outbox settlement preserves uncertainty and ownership diagnostic facts for replacement, expiry, and missing ownership", async (testContext) => {
  for (const reason of ["ownershipChanged", "ownLeaseExpired", "missingLease"]) {
    const sender = await createFixture(testContext, `origin-${reason}`);
    const receiver = await createFixture(testContext, `destination-${reason}`);
    const server = await receiver.serve([sender]);
    await sender.peer(receiver, server.started.endpointUrl);
    await sender.send("fenced", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }]);

    await assert.rejects(sender.step({ deliverOutbox: async (peer, envelope, options) => {
      const observation = await deliverRemoteMessage(peer, envelope, options);
      sender.store.transact((state) => {
        state.engine.leaseUntil = new Date(sender.now() - 1).toISOString();
        if (reason === "ownershipChanged") {
          state.engine.ownerId = "replacement";
          state.engine.ownerEpoch = String(BigInt(state.engine.ownerEpoch) + 1n);
        }
        if (reason === "missingLease") state.engine.ownerId = null;
      });
      return observation;
    } }), (error) => {
      assert.equal(error.code, "ENGINE_BUSY");
      assert.equal(error.outcome, "unknown");
      assert.equal(error.details.reason, reason);
      assert.equal(error.details.phase, "outboxSettlement");
      assert.equal(error.details.observedLeaseUntil, new Date(sender.now() - 1).toISOString());
      assert.ok(error.details.expectedOwnerId);
      if (reason === "ownershipChanged") assert.equal(error.details.observedOwnerId, "replacement");
      return true;
    });
    assert.equal((await sender.call("getSendStatus", { messageId: "fenced" })).overall, "unresolved");
    assert.equal((await receiver.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 1);
  }
});

test.test("O07: a killed worker leaves its durable claim recoverable under a new epoch without an admission burst", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  const server = await receiver.serve([sender]);
  await sender.peer(receiver, server.started.endpointUrl);
  await sender.send("killed", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  const killedWorker = await runWorkerProcess(`
    import {stepEngine} from ${JSON.stringify(engineModuleUrl)};
    import {openStore} from ${JSON.stringify(storageModuleUrl)};
    const store = openStore(${JSON.stringify(sender.context)});
    await stepEngine(store,{inspectionExecutableFilePath:process.execPath},{clock:()=>${sender.now()},fault:phase=>{if(phase==='afterOutboxAdmissionCommit')process.kill(process.pid,'SIGKILL');}});
  `);
  assert.equal(killedWorker.status, null);
  const abandoned = sender.store.read((state) => ({ ownerEpoch: state.engine.ownerEpoch, attemptId: state.sends.killed.recipients[0].attemptId }));
  assert.ok(abandoned.attemptId);
  assert.equal((await receiver.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 0);
  sender.advance(10001);
  assert.equal((await sender.step()).outboxAttemptsStarted, 0);
  const recovered = sender.store.read((state) => state.sends.killed.recipients[0]);
  assert.equal(recovered.evidence, "unknown");
  assert.equal(recovered.attemptId, null);
  assert.equal(Date.parse(recovered.nextAttemptAt) - sender.now(), 100);
  sender.advance(100);
  await sender.step();
  assert.equal((await sender.call("getSendStatus", { messageId: "killed" })).overall, "accepted");
  assert.ok(BigInt(sender.store.read((state) => state.engine.ownerEpoch)) > BigInt(abandoned.ownerEpoch));
});

test.test("O08: an unavailable destination cannot block another destination, and failed attempts follow capped exponential pacing", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  const server = await receiver.serve([sender]);
  const hangingServer = http.createServer((request) => request.resume());
  await new Promise((resolve) => hangingServer.listen(0, "127.0.0.1", resolve));
  testContext.after(() => { hangingServer.closeAllConnections(); hangingServer.close(); });
  await sender.peer(receiver, server.started.endpointUrl);
  await sender.call("configurePeer", { instanceId: "unavailable", recoveryGeneration: crypto.randomUUID(), endpointUrl: `http://127.0.0.1:${hangingServer.address().port}`, credentialFilePath: sender.credentialFilePath });
  await sender.send("independent", [{ instanceId: "unavailable", mailboxId: "receiver" }, { instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  const firstStep = await sender.step({}, { maxAttempts: 2 });
  assert.equal(firstStep.outboxAttemptsSettled, 2);
  const recipients = (await sender.call("getSendStatus", { messageId: "independent" })).recipients;
  assert.equal(recipients.find((recipient) => recipient.instanceId === receiver.instanceId).status, "accepted");
  assert.equal(recipients.find((recipient) => recipient.instanceId === "unavailable").evidence, "unknown");
  for (const delayMs of [100, 200, 400, 400]) {
    const recipient = sender.store.read((state) => state.sends.independent.recipients.find((candidate) => candidate.instanceId === "unavailable"));
    assert.equal(Date.parse(recipient.nextAttemptAt) - sender.now(), delayMs);
    assert.equal((await sender.step()).outboxAttemptsStarted, 0);
    sender.advance(delayMs);
    await sender.step();
  }

  sender.advance(400);
  await sender.step({ random: () => 0 });
  const minimumJitter = (await sender.call("getSendStatus", { messageId: "independent" })).recipients.find((recipient) => recipient.instanceId === "unavailable");
  assert.equal(Date.parse(minimumJitter.nextAttemptAt) - sender.now(), 320);
  sender.advance(319);
  assert.equal((await sender.step()).outboxAttemptsStarted, 0);
  sender.advance(1);
  assert.equal((await sender.step({ random: () => 0 })).outboxAttemptsStarted, 1);
});

test.test("O09: storage errors retain their code and detail without inventing an ownership observation", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  await sender.send("pending", [{ instanceId: "origin", mailboxId: "receiver" }], {}, { recipientAvailability: () => ({ code: "STORAGE_UNAVAILABLE", evidence: "notAccepted" }) });
  let failed = false;
  const store = {
    ...sender.store,
    transact(callback) {
      if (failed) throw new AgentMailError("STORAGE_UNAVAILABLE", "SQLite storage cannot be read.", { storageCode: "SQLITE_IOERR" }, true, "unknown");
      return sender.store.transact(callback);
    },
  };
  await assert.rejects(stepEngine(store, inspection, { clock: sender.now, fault(phase) { if (phase === "afterOutboxInvocation") failed = true; } }), (error) => {
    assert.equal(error.code, "STORAGE_UNAVAILABLE");
    assert.equal(error.details.storageCode, "SQLITE_IOERR");
    assert.equal(error.details.reason, undefined);
    assert.equal(error.details.observedOwnerId, undefined);
    assert.equal(error.outcome, "unknown");
    return true;
  });
});


test.test("O10: an active competing owner is observed without acquisition, and admitted cancellation cannot revoke remote acceptance", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  sender.store.transact((state) => {
    state.engine.ownerId = "competing-owner";
    state.engine.ownerEpoch = "9";
    state.engine.leaseUntil = new Date(sender.now() + 10000).toISOString();
  });
  await assert.rejects(sender.step(), (error) => {
    assert.equal(error.code, "ENGINE_BUSY");
    assert.equal(error.details.reason, "activeCompetingOwner");
    assert.equal(error.details.phase, "acquisition");
    assert.equal(error.details.observedOwnerId, "competing-owner");
    assert.equal(error.details.observedOwnerEpoch, "9");
    assert.equal(error.outcome, "noEffect");
    return true;
  });
  sender.advance(10001);
  await sender.step();

  const receiver = await createFixture(testContext, "destination");
  let releaseResponse;
  let reportAcceptance;
  const accepted = new Promise((resolve) => { reportAcceptance = resolve; });
  const responseGate = new Promise((resolve) => { releaseResponse = resolve; });
  testContext.after(() => releaseResponse());
  const server = await receiver.serve([sender], { afterAcceptance: async ({ request }) => {
    if (!request.intent) return;
    reportAcceptance();
    await responseGate;
  } });
  await sender.peer(receiver, server.started.endpointUrl);
  sender.store.transact((state) => { state.instance.settings.delivery.attemptDeadlineMs = 1000; });
  await sender.send("cancel-race", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  const completion = sender.step();
  await accepted;
  const active = await sender.call("getSendStatus", { messageId: "cancel-race" });
  assert.equal(active.recipients[0].dispatchState, "inFlight");
  assert.equal(active.recipients[0].evidence, "unknown");
  await sender.call("cancelOutboxMessage", { mailboxId: "sender", messageId: "cancel-race" });
  await sender.call("pruneOutboxMessage", { mailboxId: "sender", messageId: "cancel-race" });
  releaseResponse();
  await completion;
  assert.equal((await sender.call("getSendStatus", { messageId: "cancel-race" })).overall, "accepted");
  const outbox = await sender.call("getOutboxMessage", { mailboxId: "sender", messageId: "cancel-race" });
  assert.ok(outbox.metadata.cancelledAt);
  assert.equal(outbox.contentAvailable, false);
  assert.equal((await receiver.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 1);
});

test.test("O11: repeated single-attempt steps rotate past a permanently unavailable recipient", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  const server = await receiver.serve([sender]);
  await sender.peer(receiver, server.started.endpointUrl);
  await sender.call("configurePeer", { instanceId: "aaa-unavailable", recoveryGeneration: crypto.randomUUID(), endpointUrl: "http://127.0.0.1:1", credentialFilePath: sender.credentialFilePath });
  await sender.send("rotates", [{ instanceId: "aaa-unavailable", mailboxId: "receiver" }, { instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  await sender.step();
  sender.advance(10000);
  await sender.step();
  const recipients = (await sender.call("getSendStatus", { messageId: "rotates" })).recipients;
  assert.equal(recipients.find((recipient) => recipient.instanceId === "aaa-unavailable").status, "unresolved");
  assert.equal(recipients.find((recipient) => recipient.instanceId === receiver.instanceId).status, "accepted");
});


test.test("O12: HTTPS authenticates independent instances using a test authority and blocks invalid trust or origin credentials", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  const fixturesDirPath = url.fileURLToPath(new URL("./fixtures/", import.meta.url));
  const server = await startTransportServer(receiver.store, {
    host: "127.0.0.1", port: 0,
    authorizedOrigins: [{ instanceId: sender.instanceId, credentialFilePath: sender.credentialFilePath }],
    tls: { keyFilePath: path.join(fixturesDirPath, "transport-test-key.pem"), certificateFilePath: path.join(fixturesDirPath, "transport-test-certificate.pem") },
  });
  testContext.after(() => server.stop());
  await sender.peer(receiver, server.started.endpointUrl);
  await sender.send("tls", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  const workerSource = () => `
    import {stepEngine} from ${JSON.stringify(engineModuleUrl)};
    import {openStore} from ${JSON.stringify(storageModuleUrl)};
    const store = openStore(${JSON.stringify(sender.context)});
    process.stdout.write(JSON.stringify(await stepEngine(store,{inspectionExecutableFilePath:process.execPath},{clock:()=>${sender.now()}})));
    store.close();
  `;
  const untrustedWorker = await runWorkerProcess(workerSource(), { NODE_EXTRA_CA_CERTS: "" });
  assert.equal(untrustedWorker.status, 0, untrustedWorker.stderr);
  assert.equal((await sender.call("getSendStatus", { messageId: "tls" })).recipients[0].code, "TLS_UNTRUSTED");
  assert.equal((await sender.call("getSendStatus", { messageId: "tls" })).recipients[0].evidence, "notAccepted");
  assert.equal((await receiver.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 0);

  sender.advance(1000);
  fs.writeFileSync(sender.credentialFilePath, "b".repeat(64));
  const authority = { NODE_EXTRA_CA_CERTS: path.join(fixturesDirPath, "transport-test-ca.pem") };
  const unauthorizedWorker = await runWorkerProcess(workerSource(), authority);
  assert.equal(unauthorizedWorker.status, 0, unauthorizedWorker.stderr);
  assert.equal((await sender.call("getSendStatus", { messageId: "tls" })).recipients[0].code, "AUTHENTICATION_FAILED");

  sender.advance(1000);
  fs.writeFileSync(sender.credentialFilePath, "a".repeat(64));
  const trustedWorker = await runWorkerProcess(workerSource(), authority);
  assert.equal(trustedWorker.status, 0, trustedWorker.stderr);
  assert.equal((await sender.call("getSendStatus", { messageId: "tls" })).overall, "accepted");
  assert.deepEqual((await receiver.call("getInboxMessage", { mailboxId: "receiver", originInstanceId: sender.instanceId, messageId: "tls" })).body, { exact: "retained outbox body", nested: [1, true] });
});


test.test("O13: local capacity failure stays paced while another recipient progresses, and malformed injected receipts never become terminal", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  await sender.send("large", [{ instanceId: sender.instanceId, mailboxId: "receiver" }], { body: "retained large body" }, { recipientAvailability: () => ({ evidence: "notAccepted" }) });
  await sender.send("small", [{ instanceId: sender.instanceId, mailboxId: "receiver" }], { body: 1 }, { recipientAvailability: () => ({ evidence: "notAccepted" }) });
  sender.store.transact((state) => { state.instance.settings.limits.bodyBytes = 1; });
  const result = await sender.step({}, { maxAttempts: 2 });
  assert.equal(result.outboxAttemptsSettled, 2);
  const large = await sender.call("getSendStatus", { messageId: "large" });
  assert.equal(large.overall, "unresolved");
  assert.equal(large.recipients[0].code, "LIMIT_EXCEEDED");
  assert.equal(large.recipients[0].evidence, "notAccepted");
  assert.equal((await sender.call("getSendStatus", { messageId: "small" })).overall, "accepted");

  const receiver = await createFixture(testContext, "destination");
  const server = await receiver.serve([sender]);
  await sender.peer(receiver, server.started.endpointUrl);
  await sender.send("malformed", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }], { body: 2 });
  await sender.step({ deliverOutbox: async (_peer, envelope) => ({ kind: "receipt", receipt: {
    ...envelope.destination, digest: envelope.digest, status: "accepted", code: null, evidence: "terminal", acceptedAt: null, position: null, recoveryGeneration: envelope.expectedRecoveryGeneration,
  } }) });
  const malformed = await sender.call("getSendStatus", { messageId: "malformed" });
  assert.equal(malformed.overall, "unresolved");
  assert.equal(malformed.recipients[0].code, "RECEIPT_INVALID");

  await receiver.send("occupies-quota", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  receiver.store.transact((state) => { state.instance.settings.limits.messageIdentityCount = 1; });
  await sender.send("capacity", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }], { body: 3 });
  await sender.step();
  const capacity = await sender.call("getSendStatus", { messageId: "capacity" });
  assert.equal(capacity.overall, "unresolved");
  assert.equal(capacity.recipients[0].code, "CAPACITY_EXCEEDED");
  assert.equal(capacity.recipients[0].dispatchState, "scheduled");
});

test.test("O14: supported receiver restore after a lost receipt blocks replay against the preacceptance backup", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  const backupDatabaseFilePath = path.join(receiver.fixtureDirPath, "before-acceptance.sqlite");
  const backupManifestFilePath = path.join(receiver.fixtureDirPath, "backup.json");
  const database = new sqlite.DatabaseSync(receiver.store.storageFilePath);
  database.prepare("VACUUM INTO ?").run(backupDatabaseFilePath);
  database.close();
  const manifest = JSON.parse(fs.readFileSync(receiver.context.instanceManifestFilePath, "utf8"));
  manifest.storage.options.databaseFilePath = backupDatabaseFilePath;
  fs.writeFileSync(backupManifestFilePath, JSON.stringify(manifest), { mode: 0o600 });
  const originalServer = await receiver.serve([sender], { afterAcceptance({ request, response }) { if (request.intent) response.destroy(); } });
  await sender.peer(receiver, originalServer.started.endpointUrl);
  await sender.send("rollback", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  await sender.step();
  assert.equal((await sender.call("getSendStatus", { messageId: "rollback" })).recipients[0].evidence, "unknown");
  assert.equal((await receiver.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 1);
  await originalServer.stop();

  const restoredContext = { instanceManifestFilePath: path.join(receiver.fixtureDirPath, "restored.json") };
  const restoration = await execute("restoreInstance", { sourceManifestFilePath: backupManifestFilePath, targetManifestFilePath: restoredContext.instanceManifestFilePath, targetDatabaseFilePath: path.join(receiver.fixtureDirPath, "restored.sqlite") });
  assert.equal(restoration.ok, true, JSON.stringify(restoration.error));
  const restoredStore = openStore(restoredContext);
  testContext.after(() => restoredStore.close());
  const restoredServer = await startTransportServer(restoredStore, { host: "127.0.0.1", port: 0, authorizedOrigins: [{ instanceId: sender.instanceId, credentialFilePath: sender.credentialFilePath }] });
  testContext.after(() => restoredServer.stop());
  const pinnedGeneration = sender.store.read((state) => state.sends.rollback.recipients[0].expectedRecoveryGeneration);
  await sender.call("configurePeer", { instanceId: receiver.instanceId, recoveryGeneration: pinnedGeneration, endpointUrl: restoredServer.started.endpointUrl, credentialFilePath: sender.credentialFilePath });
  sender.advance(100);
  await sender.step();
  const blocked = await sender.call("getSendStatus", { messageId: "rollback" });
  assert.equal(blocked.recipients[0].dispatchState, "blocked");
  assert.equal(blocked.recipients[0].code, "DESTINATION_MISMATCH");
  assert.equal(blocked.recipients[0].evidence, "unknown");
  assert.equal(restoredStore.read((state) => Object.keys(state.messages.receiver).length), 0);
  assert.equal(sender.store.read((state) => state.sends.rollback.recipients[0].expectedRecoveryGeneration), pinnedGeneration);
  assert.equal((await receiver.call("listInboxMessages", { mailboxId: "receiver" })).items.length, 1);
});

test.test("O15: the transport caps active request bodies and returns paced overload without buffering another body", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  const server = await receiver.serve([sender]);
  const sockets = [];
  testContext.after(() => { for (const request of sockets) request.destroy(); });
  for (let index = 0; index < 8; index += 1) {
    const request = http.request(new URL("/v2/messages", server.started.endpointUrl), {
      method: "POST", agent: false,
      headers: { authorization: `Bearer ${"a".repeat(64)}`, "x-agent-mail-origin": sender.instanceId, "content-length": "10000" },
    });
    request.on("error", () => {});
    sockets.push(request);
    await new Promise((resolve) => { request.once("socket", (socket) => socket.once("connect", resolve)); });
    request.write("{");
  }
  const overloaded = await new Promise((resolve, reject) => {
    const request = http.request(new URL("/v2/messages", server.started.endpointUrl), { method: "POST", agent: false }, (response) => {
      let content = "";
      response.on("data", (chunk) => { content += chunk; });
      response.on("end", () => resolve({ statusCode: response.statusCode, payload: JSON.parse(content) }));
    });
    request.on("error", reject);
    request.end();
  });
  assert.equal(overloaded.statusCode, 503);
  assert.equal(overloaded.payload.error.code, "TRANSPORT_BUSY");
  assert.equal(receiver.store.read((state) => Object.keys(state.acceptances).length), 0);
  for (const request of sockets) request.destroy();
});

test.test("O16: unusable peer responses preserve uncertainty, independent progress, and receipt-only cancellation recovery", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  const healthyReceiver = await createFixture(testContext, "healthy-destination");
  const deliveryCounts = new Map();
  const receiptLookupCounts = new Map();
  let responseCase;
  const server = await receiver.serve([sender], { afterAcceptance({ request, receipt, response }) {
    if (!request.intent) {
      receiptLookupCounts.set(request.messageId, (receiptLookupCounts.get(request.messageId) ?? 0) + 1);
      return;
    }

    deliveryCounts.set(request.messageId, (deliveryCounts.get(request.messageId) ?? 0) + 1);

    const responsePayload = responseCase.buildResponse({ protocolVersion: 2, instanceId: receiver.instanceId, recoveryGeneration: request.expectedRecoveryGeneration, ok: true, receipt });

    response.writeHead(responseCase.statusCode ?? 200, { "content-type": "application/json" });
    response.end(JSON.stringify(responsePayload));
  } });
  const healthyServer = await healthyReceiver.serve([sender]);

  await sender.peer(receiver, server.started.endpointUrl);
  await sender.peer(healthyReceiver, healthyServer.started.endpointUrl);

  const responseCases = [
    { name: "null", buildResponse: () => null },
    { name: "null-server-error", statusCode: 503, buildResponse: () => null },
    { name: "array", buildResponse: () => [] },
    { name: "number", buildResponse: () => 1 },
    { name: "string", buildResponse: () => "unverified" },
    { name: "boolean", buildResponse: () => false },
    { name: "missing-ok", buildResponse: (payload) => { delete payload.ok; return payload; } },
    { name: "nonboolean-ok", buildResponse: (payload) => ({ ...payload, ok: "false" }) },
    { name: "missing-receipt", buildResponse: (payload) => { delete payload.receipt; return payload; } },
    { name: "null-receipt", code: "RECEIPT_INVALID", buildResponse: (payload) => ({ ...payload, receipt: null }) },
    { name: "malformed-receipt", code: "RECEIPT_INVALID", buildResponse: (payload) => ({ ...payload, receipt: { status: "accepted" } }) },
    { name: "malformed-error", buildResponse: (payload) => ({ ...payload, ok: false, error: { code: { unsafe: "diagnostic" } } }) },
    { name: "null-error", buildResponse: (payload) => ({ ...payload, ok: false, error: null }) },
    { name: "status-mismatch", statusCode: 409, buildResponse: (payload) => payload },
    { name: "protocol-mismatch", blocked: true, code: "DESTINATION_MISMATCH", buildResponse: (payload) => ({ ...payload, protocolVersion: 1 }) },
    { name: "identity-mismatch", blocked: true, code: "DESTINATION_MISMATCH", buildResponse: (payload) => ({ ...payload, instanceId: "unverified" }) },
    { name: "generation-mismatch", blocked: true, code: "DESTINATION_MISMATCH", buildResponse: (payload) => ({ ...payload, recoveryGeneration: "unverified" }) },
    { name: "authentication-failure", statusCode: 401, blocked: true, code: "AUTHENTICATION_FAILED", buildResponse: () => ({ protocolVersion: 2, ok: false, error: { code: "AUTHENTICATION_FAILED" } }) },
    { name: "verified-error-after-acceptance", statusCode: 409, blocked: true, code: "RECOVERY_BLOCKED", buildResponse: (payload) => ({ ...payload, ok: false, error: { code: "RECOVERY_BLOCKED", outcome: "noEffect", message: "untrusted-remote-diagnostic" } }) },
  ];

  for (responseCase of responseCases) {
    await testContext.test(responseCase.name, async () => {
      const messageId = `response-${responseCase.name}`;

      await sender.send(messageId, [
        { instanceId: receiver.instanceId, mailboxId: "receiver" },
        { instanceId: healthyReceiver.instanceId, mailboxId: "receiver" },
      ]);

      const stepResult = await sender.step({}, { maxAttempts: 2 });
      const sendStatus = await sender.call("getSendStatus", { messageId });
      const uncertainRecipient = sendStatus.recipients.find((recipient) => recipient.instanceId === receiver.instanceId);
      const healthyRecipient = sendStatus.recipients.find((recipient) => recipient.instanceId === healthyReceiver.instanceId);

      assert.equal(stepResult.outboxAttemptsSettled, 2);
      assert.equal(uncertainRecipient.status, "unresolved");
      assert.equal(uncertainRecipient.evidence, "unknown");
      assert.equal(uncertainRecipient.dispatchState, responseCase.blocked ? "blocked" : "scheduled");
      assert.equal(uncertainRecipient.code, responseCase.code ?? "RESPONSE_INVALID");
      assert.equal(healthyRecipient.status, "accepted");
      assert.equal(JSON.stringify(sendStatus).includes("untrusted-remote-diagnostic"), false);
      assert.equal((await receiver.call("getInboxMessage", { mailboxId: "receiver", originInstanceId: sender.instanceId, messageId })).body.exact, "retained outbox body");
      assert.equal((await sender.step()).outboxAttemptsStarted, 0);

      await sender.call("cancelOutboxMessage", { mailboxId: "sender", messageId });
      await sender.call("pruneOutboxMessage", { mailboxId: "sender", messageId });
      sender.advance(1000);
      await sender.step();

      assert.equal((await sender.call("getSendStatus", { messageId })).overall, "accepted");
      assert.equal(deliveryCounts.get(messageId), 1);
      assert.equal(receiptLookupCounts.get(messageId), 1);
      assert.equal((await sender.call("getOutboxMessage", { mailboxId: "sender", messageId })).contentAvailable, false);
    });
  }
});

test.test("O17: proven no-effect failures preserve known non-acceptance and earlier uncertainty independently", async (testContext) => {
  const sender = await createFixture(testContext, "origin");
  const receiver = await createFixture(testContext, "destination");
  let deliveryCount = 0;
  let receiptLookupCount = 0;
  const server = await receiver.serve([sender], { afterAcceptance({ request, response }) {
    if (!request.intent) { receiptLookupCount += 1; return; }

    deliveryCount += 1;
    response.destroy();
  } });

  await sender.peer(receiver, server.started.endpointUrl);
  await sender.send("never-invoked", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  fs.rmSync(sender.credentialFilePath);
  await sender.step();

  const uninvokedStatus = await sender.call("getSendStatus", { messageId: "never-invoked" });

  assert.equal(uninvokedStatus.recipients[0].evidence, "notAccepted");
  assert.equal(uninvokedStatus.recipients[0].dispatchState, "blocked");
  assert.equal(deliveryCount, 0);

  await sender.call("cancelOutboxMessage", { mailboxId: "sender", messageId: "never-invoked" });
  fs.writeFileSync(sender.credentialFilePath, "a".repeat(64), { mode: 0o600 });
  await sender.send("already-uncertain", [{ instanceId: receiver.instanceId, mailboxId: "receiver" }]);
  await sender.step();

  assert.equal((await sender.call("getSendStatus", { messageId: "already-uncertain" })).recipients[0].evidence, "unknown");

  fs.rmSync(sender.credentialFilePath);
  sender.advance(100);
  await sender.step();

  const uncertainStatus = await sender.call("getSendStatus", { messageId: "already-uncertain" });

  assert.equal(uncertainStatus.recipients[0].evidence, "unknown");
  assert.equal(uncertainStatus.recipients[0].dispatchState, "blocked");

  await sender.call("cancelOutboxMessage", { mailboxId: "sender", messageId: "already-uncertain" });
  fs.writeFileSync(sender.credentialFilePath, "a".repeat(64), { mode: 0o600 });
  sender.advance(1000);
  await sender.step();

  assert.equal((await sender.call("getSendStatus", { messageId: "already-uncertain" })).overall, "accepted");
  assert.equal((await sender.call("getSendStatus", { messageId: "never-invoked" })).recipients[0].evidence, "notAccepted");
  assert.equal(deliveryCount, 1);
  assert.equal(receiptLookupCount, 1);
});
