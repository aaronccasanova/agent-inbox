import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as events from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import * as test from "node:test";
import * as timers from "node:timers/promises";

import { cliFilePath, createFixture } from "../../../tests/helpers.mjs";

import * as core from "../src/index.mjs";

const handler = { kind: "handler", name: "publish", input: { channel: "builds" } };
const command = { kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.stdin.resume()"], workingDirPath: process.cwd() };
const inspection = { inspectionExecutableFilePath: process.execPath };

test.test("One owner can skip unavailable bindings, dispatch other notices and outbox work, then yield to a capable owner", async (testContext) => {
  const fixture = await createHost(testContext);
  const receiver = await startReceiver(testContext);

  await fixture.addRoute("local", handler);
  await fixture.addRoute("remote", { ...receiver.action, credentialRef: "publish" });
  await fixture.addRoute("child", command);
  await fixture.addRoute("available", receiver.action);
  await fixture.call("createMailbox", { mailboxId: "outbox" });
  await fixture.call("sendMessage", {
    messageId: "pending", senderMailboxId: "local", recipientAddresses: [{ instanceId: "test-instance", mailboxId: "outbox" }], body: "pending",
  }, { recipientAvailability: () => ({ code: "STORAGE_UNAVAILABLE", evidence: "notAccepted" }) });

  const first = await core.stepEngine(fixture.context, { maxAttempts: 8 });

  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal(first.data.outboxAttemptsSettled, 1);
  assert.equal(first.data.attemptsSettled, 2);
  assert.equal(first.data.engineObservation.blockedRouteCount, 0);
  assert.deepEqual(first.data.engineObservation.skippedRoutes.map((entry) => entry.reason).sort(),
    ["missingCredentialProvider", "missingHandler", "missingInspectionExecutable"]);
  assert.equal((await fixture.call("getSendStatus", { messageId: "pending" })).sendResult.overall, "accepted");
  assert.deepEqual(receiver.received.map((entry) => entry.notice.mailboxId), ["available"]);

  for (const skipped of first.data.engineObservation.skippedRoutes) {
    const route = (await fixture.call("getRoute", { mailboxId: skipped.mailboxId })).route;

    assert.equal(route.revision, skipped.routeRevision);
    assert.equal(route.progress.lastAdmissionAt, null);
    assert.equal(route.progress.retryNotBefore, null);
    assert.equal(route.progress.consecutiveFailures, 0);
    assert.equal(route.blocked, null);
    assert.equal((await fixture.call("listNotificationAttempts", { mailboxId: skipped.mailboxId })).items.length, 0);
  }

  const received = [];
  const second = await core.stepEngine(fixture.context, { ...inspection, maxAttempts: 8 }, {
    handlers: { publish(notice, context) { received.push({ notice, context }); return { outcome: "submitted" }; } },
    credentialProviders: { publish: () => "test-token" },
  });

  assert.equal(second.data.attemptsSettled, 3);
  assert.deepEqual(second.data.engineObservation.skippedRoutes, []);
  assert.equal(received[0].notice.mailboxId, "local");
  assert.deepEqual(received[0].context.input, handler.input);
  assert.equal(receiver.received[1].authorization, "Bearer test-token");
  assert.equal(receiver.received[1].notice.mailboxId, "remote");

  for (const notice of [received[0].notice, ...receiver.received.map((entry) => entry.notice)]) {
    assert.equal(Object.hasOwn(notice, "effectId"), false);
    assert.equal(Object.hasOwn(notice, "inspectionCommand"), false);
    assert.doesNotMatch(JSON.stringify(notice), /test-token|private body|channel|instance\.json/);
  }
});

test.test("Overdue skipped work has no timed wake and changes are observed without a new owner", async (testContext) => {
  const fixture = await createHost(testContext);

  await fixture.addRoute("local", handler);
  const step = await core.stepEngine(fixture.context);

  assert.equal(step.data.nextEvaluationAt, null);
  assert.equal(step.data.attemptsStarted, 0);
  assert.equal(step.data.remainingDue, true);

  const store = core.openStore(fixture.context);
  let reads = 0;
  const handle = await core.startEngine({
    ...store,
    read(...parameters) { reads += 1; return store.read(...parameters); },
  }, {}, { handlers: { ready: () => ({ outcome: "submitted" }) } });

  try {
    const skipped = [{ mailboxId: "local", routeRevision: "2", reason: "missingHandler" }];

    assert.deepEqual(handle.started.skippedRoutes, skipped);
    await waitUntil(async () => (await fixture.call("getEngineStatus")).lastReconciliationOwnerEpoch === handle.started.ownerEpoch);
    const status = await fixture.call("getNotificationStatus", { mailboxId: "local", messageIds: ["local"] });

    assert.equal(status.engineObservation.ownerId, handle.started.ownerId);
    assert.deepEqual(status.engineObservation.skippedRoutes, skipped);
    assert.ok(status.gateReasons.includes("missingHandler"));
    assert.ok(status.messages[0].gateReasons.includes("missingHandler"));
    assert.equal(status.nextEvaluationAt, null);
    const initialReads = reads;

    await timers.setTimeout(250);
    assert.ok(reads - initialReads < 12, `Skipped route caused ${reads - initialReads} extra reads`);

    await fixture.call("configureRoute", { requestId: "rebind", mailboxId: "local", action: { kind: "handler", name: "ready" } });
    await waitUntil(async () => (await fixture.call("listNotificationAttempts", { mailboxId: "local" })).items[0]?.outcome === "submitted");
    assert.deepEqual((await fixture.call("getEngineStatus")).skippedRoutes, []);

    await fixture.addRoute("later", command);
    await waitUntil(async () => (await fixture.call("getEngineStatus")).skippedRoutes[0]?.reason === "missingInspectionExecutable");
    assert.equal((await fixture.call("getRoute", { mailboxId: "later" })).route.progress.lastAdmissionAt, null);
  } finally {
    await handle.stop();
    store.close();
  }

  const unavailable = await core.stepEngine(fixture.context, { inspectionExecutableFilePath: path.join(fixture.directoryPath, "missing") });

  assert.equal(unavailable.data.attemptsStarted, 0);
  assert.equal(unavailable.data.engineObservation.skippedRoutes.find((route) => route.mailboxId === "later").reason, "missingInspectionExecutable");
  assert.equal((await core.stepEngine(fixture.context, inspection)).data.attemptsSettled, 1);
});

test.test("A full worker pool still reports missing capabilities on newly enabled routes", async (testContext) => {
  const fixture = await createHost(testContext);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();

  await fixture.call("setInstanceSettings", { requestId: "limit", settings: { engine: { parallelAttempts: 1 } } });
  await fixture.addRoute("occupied", handler);

  const handle = await core.startEngine(fixture.context, {}, {
    handlers: { publish() { started.resolve(); return finish.promise; } },
  });

  try {
    await started.promise;
    await fixture.addRoute("late", { kind: "handler", name: "missing" });
    await waitUntil(async () => (await fixture.call("getEngineStatus")).skippedRoutes[0]?.mailboxId === "late");
    const status = await fixture.call("getNotificationStatus", { mailboxId: "late" });

    assert.equal(status.engineObservation.activeAttemptCount, 1);
    assert.equal(status.nextEvaluationAt, null);
    assert.ok(status.gateReasons.includes("missingHandler"));
  } finally {
    finish.resolve({ outcome: "submitted" });
    await handle.stop();
  }
});

test.test("A successor acquiring immediately after release cannot replace a step's skipped-route report", async (testContext) => {
  const fixture = await createHost(testContext);

  await fixture.addRoute("local", handler);
  const store = core.openStore(fixture.context);
  let acquired = false;

  try {
    const step = await core.stepEngine({
      ...store,
      transact(callback, options) {
        const result = store.transact(callback, options);
        const status = store.read((state) => state.engine.status);

        if (status === "running") acquired = true;
        if (acquired && status === "stopped") {
          store.transact((state) => {
            Object.assign(state.engine, {
              status: "running", ownerId: "successor", ownerEpoch: "2",
              leaseUntil: new Date(Date.now() + 10000).toISOString(), skippedRoutes: [],
            });
          });
        }

        return result;
      },
    });

    assert.equal(step.data.engineObservation.ownerEpoch, "1");
    assert.equal(step.data.engineObservation.skippedRoutes[0].reason, "missingHandler");
    assert.equal(step.data.nextEvaluationAt, null);
    assert.equal((await fixture.call("getEngineStatus")).ownerId, "successor");
  } finally {
    store.close();
  }
});

test.test("A missing owner capability preserves retry pacing and an existing hold", async (testContext) => {
  const fixture = await createHost(testContext);

  await fixture.addRoute("retry", handler);
  await fixture.addRoute("hold", handler, { uncertainOutcomePolicy: "hold" });
  const options = { handlers: { publish: () => ({ outcome: "uncertain" }) } };

  assert.equal((await core.stepEngine(fixture.context, { maxAttempts: 2 }, options)).data.attemptsSettled, 2);

  const readRoutes = async () => Promise.all(["retry", "hold"].map(async (mailboxId) => (await fixture.call("getRoute", { mailboxId })).route));
  const original = await readRoutes();

  assert.ok(original[0].progress.retryNotBefore);
  assert.ok(original[1].uncertainHold);
  const step = await core.stepEngine(fixture.context);

  assert.equal(step.data.attemptsStarted, 0);
  assert.equal(step.data.nextEvaluationAt, null);
  assert.deepEqual(await readRoutes(), original);
});

test.test("CLI JSON config, receipts, schema, skipped routes, credential files, and command checks", async (testContext) => {
  const fixture = await createHost(testContext);
  const receiver = await startReceiver(testContext);
  const action = { ...receiver.action, credentialRef: "sender" };
  const credentialFilePath = path.join(fixture.directoryPath, "bearer");
  const token = "private-credential";
  const runCli = async (args, input) => {
    const child = childProcess.spawn(process.execPath, [cliFilePath, ...args, "--instance", fixture.context.instanceManifestFilePath], {
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("AGENT_MAIL_"))),
    });
    const output = [];

    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stdin.end(JSON.stringify(input));
    const [code] = await events.once(child, "close");
    const content = Buffer.concat(output).toString();

    assert.doesNotMatch(content, /private-credential/);
    assert.equal(content.includes(credentialFilePath), false);
    const result = JSON.parse(content);

    assert.equal(code, result.ok ? 0 : 2, content);
    return result;
  };

  const schema = await runCli(["schema", "get", "--operation", "configureRoute"]);

  assert.ok(schema.data.notifications.httpAcknowledgment);
  assert.deepEqual(schema.data.notifications, core.getSchemaDocument().notifications);

  for (const [mailboxId, selectedAction] of [["local", handler], ["remote", action]]) {
    await fixture.call("createMailbox", { mailboxId });
    const configuration = { requestId: `configure-${mailboxId}`, mailboxId, action: selectedAction };
    const receipt = await runCli(["notification", "route", "configure", "--input", "-"], configuration);

    assert.deepEqual(receipt.data.resources[0].changedFields.action, selectedAction);
    assert.equal((await runCli(["notification", "route", "configure", "--input", "-"], configuration)).replayed, true);
    assert.deepEqual((await runCli(["notification", "route", "get", "--mailbox", mailboxId])).data.route.action, selectedAction);
    await runCli(["notification", "route", "enable", "--request-id", `enable-${mailboxId}`, "--mailbox", mailboxId]);
    await fixture.send(mailboxId);
  }

  const first = await runCli(["engine", "step"]);
  assert.equal(first.data.engineObservation.skippedRoutes.length, 2);
  assert.equal(first.data.attemptsStarted, 0);
  const args = ["engine", "step", "--credential-file", `sender=${credentialFilePath}`];
  assert.equal((await runCli([...args, "--credential-file", `sender=${credentialFilePath}`])).error.code, "INVALID_INPUT");
  assert.equal((await runCli(args)).data.engineObservation.blockedRouteCount, 1);
  fs.writeFileSync(credentialFilePath, token + "\n", { mode: 0o600 });
  await runCli(["notification", "retry", "--mailbox", "remote", "--request-id", "retry"]);
  await timers.setTimeout(110);
  assert.equal((await runCli(args)).data.attemptsSettled, 1);
  assert.equal(receiver.received[0].authorization, `Bearer ${token}`);
  assert.equal((await runCli(["notification", "attempts", "--mailbox", "remote"])).data.items.at(-1).outcome, "submitted");

  const invalid = await core.configureRoute(fixture.context, {
    requestId: "invalid", mailboxId: "local", action: { ...command, executableFilePath: path.join(fixture.directoryPath, "absent") },
  });
  assert.equal(invalid.error.code, "ACTION_BLOCKED");
});

async function createHost(testContext) {
  const fixture = await createFixture(testContext, {
    schedule: { eventTargetMs: 10, reconcileIntervalMs: 2000, minimumIntervalMs: 100, failureDelaysMs: [60000] },
  });

  const host = {
    ...fixture,
    async call(operation, input = {}, options) {
      const result = await fixture.call(operation, input, options);

      assert.equal(result.ok, true, JSON.stringify(result.error));
      return result.data;
    },
    async addRoute(mailboxId, action, settings) {
      await host.call("createMailbox", { mailboxId });
      await host.call("configureRoute", { requestId: `configure-${mailboxId}`, mailboxId, action, ...settings });
      await host.call("setRouteEnabled", { requestId: `enable-${mailboxId}`, mailboxId, enabled: true });
      await host.send(mailboxId);
    },
    send(mailboxId) {
      return host.call("sendMessage", { messageId: mailboxId, senderMailboxId: mailboxId, recipientAddresses: [{ instanceId: "test-instance", mailboxId }], body: "private body" });
    },
  };

  return host;
}

async function startReceiver(testContext) {
  const received = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;

    const notice = core.validateNotice(JSON.parse(body));

    received.push({ notice, authorization: request.headers.authorization });
    response.end(JSON.stringify({ version: 1, noticeId: notice.noticeId, outcome: "submitted" }));
  });

  server.listen(0, "127.0.0.1");
  await events.once(server, "listening");
  testContext.after(() => server.close());

  return { action: { kind: "http", url: `http://127.0.0.1:${server.address().port}/submit`, allowInsecureLoopback: true }, received };
}

async function waitUntil(predicate) {
  const end = Date.now() + 5000;

  while (Date.now() < end) {
    if (await predicate()) return;

    await timers.setTimeout(20);
  }

  assert.fail("The expected engine observation never arrived.");
}
