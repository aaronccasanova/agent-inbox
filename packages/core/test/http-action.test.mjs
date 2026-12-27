import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as events from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as path from "node:path";
import * as test from "node:test";
import * as url from "node:url";
import * as util from "node:util";

import { createFixture } from "../../../tests/helpers.mjs";
import { executeHttpAction, validateHttpAction } from "../src/http-action.mjs";

const notice = {
  version: 1, noticeId: "notice", instanceId: "instance", mailboxId: "receiver", eligibleCount: 1,
  createdAt: "2030-01-01T00:00:00.000Z", deadlineAt: "2030-01-01T00:00:10.000Z", focusBypass: false, text: "Inspect this notice.",
};
const acknowledgment = { version: 1, noticeId: notice.noticeId, outcome: "submitted" };

test.test("HTTP configuration rejects ambiguous destinations and keeps credentials outside the binding", async () => {
  for (const endpoint of [
    "file:///tmp/notice", "http://localhost", "http://receiver.test/", "http://127.1/", "http://[::2]/",
    "https://user:secret@receiver.test/", "https://@receiver.test/", "https://receiver.test/?token=secret",
    "https://receiver.test/#", "https://receiver.test/?", "https://receiver.test:0/", "https://receiver.test:80000/",
    "https://receiver.test\\other", "https://receiver.test/\n", "https:///receiver.test", "https://receiver.test/" + "a".repeat(2048),
  ]) {
    const action = { kind: "http", url: endpoint, allowInsecureLoopback: true };

    assert.throws(() => validateHttpAction(action), { code: "CONFIG_INVALID" }, endpoint);

    const result = await executeHttpAction(action, notice);
    assert.equal(result.outcome, "blocked");
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  }

  for (const action of [
    { url: "http://127.0.0.1/" }, { credentialRef: "" }, { credentialRef: "bad/name" }, { allowInsecureLoopback: 1 },
    { headers: { authorization: "secret" } }, { token: "secret" },
  ]) {
    assert.throws(() => validateHttpAction({ kind: "http", url: "https://receiver.test", ...action }), { code: "CONFIG_INVALID" });
  }

  validateHttpAction({ kind: "http", url: "https://receiver.test/notices", credentialRef: "receiver.v1" });
  validateHttpAction({ kind: "http", url: "http://[::1]:3000/", allowInsecureLoopback: true });
});

test.test("Only a complete, bounded acknowledgment for this notice can report an action outcome", async (testContext) => {
  let reply;
  let requests = 0;

  const action = await startReceiver(testContext, (request, response) => {
    requests += 1;
    request.resume();
    reply(response);
  });

  for (const outcome of ["submitted", "temporaryFailure", "uncertain", "blocked", "busy"]) {
    reply = (response) => response.end(JSON.stringify({ ...acknowledgment, outcome, message: "secret", code: "secret" }));

    const result = await executeHttpAction(action, notice);
    assert.equal(result.outcome, outcome);
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  }

  const body = JSON.stringify(acknowledgment);
  reply = (response) => response.end(body.padEnd(8192));
  assert.equal((await executeHttpAction(action, notice)).outcome, "submitted");

  const invalidResponses = {
    empty: (response) => response.end(),
    bare204: (response) => response.writeHead(204).end(),
    ambiguous500: (response) => response.writeHead(500).end(body),
    upgrade: (response) => response.writeHead(101, { connection: "upgrade", upgrade: "other" }).end(),
    redirect: (response) => response.writeHead(307, { location: action.url }).end(body),
    encoding: (response) => response.writeHead(200, { "content-encoding": "gzip" }).end(body),
    malformed: (response) => response.end('{"secret":'),
    wrongNotice: (response) => response.end(JSON.stringify({ ...acknowledgment, noticeId: "other" })),
    extra: (response) => response.end(JSON.stringify({ ...acknowledgment, extra: true })),
    cancellation: (response) => response.end(JSON.stringify({ ...acknowledgment, outcome: "canceledBeforeInvocation" })),
    duplicate: (response) => response.end(`{"noticeId":"other",${body.slice(1)}`),
    invalidUtf8: (response) => response.end(Buffer.concat([Buffer.from(`{"message":"`), Buffer.from([0xff]), Buffer.from(`",${body.slice(1)}`)])),
    oversized: (response) => response.end(body.padEnd(8193)),
    oversizedChunks: (response) => { response.write(body); response.end(" ".repeat(8192)); },
    oversizedHeader: (response) => response.writeHead(200, { "x-padding": "x".repeat(9000) }).end(body),
    truncated: (response) => response.writeHead(200, { "content-length": body.length + 1 }).end(body),
  };

  for (const [name, sendResponse] of Object.entries(invalidResponses)) {
    reply = sendResponse;

    const result = await executeHttpAction(action, notice, { deadlineMs: 2000 });
    assert.equal(result.outcome, "uncertain", name);
    assert.equal(result.code, "HTTP_ACK_UNAVAILABLE", name);
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  }

  assert.equal(requests, 6 + Object.keys(invalidResponses).length);
});

test.test("Before transmission, provider errors retry, unusable tokens block, and expired lookups never send", async (testContext) => {
  let requests = 0;
  const action = await startReceiver(testContext, (request, response) => {
    requests += 1;
    response.end(JSON.stringify(acknowledgment));
  });
  action.credentialRef = "receiver";

  const transient = await executeHttpAction(action, notice, { credentialProvider() { throw new Error("secret"); } });
  assert.equal(transient.outcome, "temporaryFailure");
  assert.doesNotMatch(JSON.stringify(transient), /secret/);

  for (const credential of [null, "", "secret\ninjection", "secret ", "a".repeat(4097)]) {
    const result = await executeHttpAction(action, notice, { credentialProvider: () => credential });
    assert.equal(result.outcome, "blocked");
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  }

  let context;
  const lookup = Promise.withResolvers();
  const timeout = await executeHttpAction(action, notice, {
    deadlineMs: 50,
    credentialProvider(options) { context = options; return lookup.promise; },
  });

  assert.equal(timeout.outcome, "temporaryFailure");
  assert.equal(timeout.code, "ACTION_TIMEOUT");
  assert.ok(context.deadlineMs > 0 && context.deadlineMs <= 50);
  assert.equal(context.signal.aborted, true);
  lookup.resolve("secret");

  const controller = new AbortController();
  controller.abort();

  const canceled = await executeHttpAction(action, notice, { signal: controller.signal, credentialProvider: () => "secret" });

  assert.equal(canceled.outcome, "temporaryFailure");
  assert.equal(canceled.code, "ACTION_CANCELED");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 0);
});

test.test("A timeout or cancellation after transmission destroys the request and leaves acceptance uncertain", async (testContext) => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const disconnected = Promise.withResolvers();
    const action = await startReceiver(testContext, (request, response) => {
      response.once("close", disconnected.resolve);
      if (cancel) controller.abort();
    });

    const result = await executeHttpAction(action, notice, { signal: controller.signal, deadlineMs: 500 });
    assert.equal(result.outcome, "uncertain");
    assert.equal(result.code, cancel ? "ACTION_CANCELED" : "ACTION_TIMEOUT");
    await disconnected.promise;
  }
});

test.test("HTTPS withholds the POST until the server certificate is trusted", async (testContext) => {
  let requests = 0;
  const server = https.createServer({
    key: fs.readFileSync(new URL("./fixtures/transport-test-key.pem", import.meta.url)),
    cert: fs.readFileSync(new URL("./fixtures/transport-test-certificate.pem", import.meta.url)),
  }, (request, response) => {
    requests += 1;
    request.resume();
    response.end(JSON.stringify(acknowledgment));
  });
  await listen(testContext, server);

  const action = { kind: "http", url: `https://127.0.0.1:${server.address().port}/notices` };
  const moduleUrl = new URL("../src/http-action.mjs", import.meta.url).href;
  const source = `
    import { executeHttpAction } from ${JSON.stringify(moduleUrl)};
    const result = await executeHttpAction(${JSON.stringify(action)}, ${JSON.stringify(notice)});
    process.stdout.write(JSON.stringify(result));
  `;
  const authorityFilePath = url.fileURLToPath(new URL("./fixtures/transport-test-ca.pem", import.meta.url));

  for (const authority of ["", authorityFilePath]) {
    const result = await util.promisify(childProcess.execFile)(process.execPath, ["--input-type=module", "-e", source], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: authority },
    });

    assert.equal(JSON.parse(result.stdout).outcome, authority ? "submitted" : "blocked");
    assert.equal(requests, authority ? 1 : 0);
  }
});

test.test("A fresh connection avoids the idle close race without retrying the POST", async (testContext) => {
  const sockets = new Set();
  const action = await startReceiver(testContext, (request, response) => {
    request.resume();
    sockets.add(request.socket);

    if (!request.socket.writableEnded) response.end(JSON.stringify(acknowledgment));
  });

  // A control client pools the idle connection. Close the server end and
  // start the next POST before the client gets a turn to observe the FIN.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  testContext.after(() => agent.destroy());

  function sendPooledRequest() {
    return new Promise((resolve) => {
      const request = http.request(action.url, { method: "POST", agent }, (response) => {
        response.resume();
        response.once("end", () => resolve({ reused: request.reusedSocket, acknowledged: true }));
      });
      request.on("error", () => resolve({ reused: request.reusedSocket, acknowledged: false }));
      request.end(JSON.stringify(notice));
    });
  }

  assert.deepEqual(await sendPooledRequest(), { reused: false, acknowledged: true });
  for (const socket of sockets) socket.end();
  assert.deepEqual(await sendPooledRequest(), { reused: true, acknowledged: false });

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    assert.equal((await executeHttpAction(action, notice)).outcome, "submitted");
    assert.equal(sockets.size, 1 + attempt);
  }
});

test.test("A late credential cannot send or impose a hold, and a repaired provider resumes delivery", async (testContext) => {
  let requests = 0;
  const action = await startReceiver(testContext, async (request, response) => {
    requests += 1;
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const received = JSON.parse(Buffer.concat(chunks));
    response.end(JSON.stringify({ ...acknowledgment, noticeId: received.noticeId }));
  });
  action.credentialRef = "receiver";

  const fixture = await createHttpFixture(testContext, action, "hold", { actionDeadlineMs: 250 });

  for (const synchronous of [true, false]) {
    let lookupSignal;

    const result = await fixture.call("stepEngine", { maxAttempts: 1 }, {
      credentialProviders: {
        receiver({ signal }) {
          lookupSignal = signal;
          if (!synchronous) return new Promise(() => {});

          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
          return "too-late";
        },
      },
    });

    assert.equal(result.attemptsSettled, 1);
    assert.equal(lookupSignal.aborted, true);

    const status = await fixture.call("getNotificationStatus", { mailboxId: "receiver" });
    const history = await fixture.call("listNotificationAttempts", { mailboxId: "receiver" });

    assert.equal(status.route.uncertainHold, null);
    assert.equal(history.items.at(-1).outcome, "temporaryFailure");
    assert.equal(history.items.at(-1).code, "ACTION_TIMEOUT");
    assert.equal(requests, 0);
    fixture.advance(60000);
  }

  await fixture.step(null);
  const blocked = await fixture.call("getRoute", { mailboxId: "receiver" });
  assert.equal(blocked.route.blocked.code, "HTTP_CREDENTIAL_INVALID");

  fixture.advance(60000);
  assert.equal((await fixture.step("repaired")).attemptsStarted, 0);
  await fixture.call("retryNotifications", { requestId: "repair", mailboxId: "receiver" });
  assert.equal((await fixture.step("repaired")).attemptsSettled, 1);
  assert.equal(requests, 1);
});

for (const policy of ["retry", "hold"]) {
  test.test(`A refused connection backs off under ${policy} without an uncertainty hold`, async (testContext) => {
    const server = http.createServer();
    await listen(testContext, server);
    const action = { kind: "http", url: `http://127.0.0.1:${server.address().port}/`, allowInsecureLoopback: true };
    await new Promise((resolve) => server.close(resolve));

    const fixture = await createHttpFixture(testContext, action, policy);
    await fixture.step();

    const status = await fixture.call("getNotificationStatus", { mailboxId: "receiver" });
    const history = await fixture.call("listNotificationAttempts", { mailboxId: "receiver" });

    assert.equal(history.items[0].outcome, "temporaryFailure");
    assert.equal(history.items[0].code, "HTTP_CONNECTION_FAILED");
    assert.equal(status.route.uncertainHold, null);
    assert.ok(status.retryNotBefore);
    assert.equal((await fixture.step()).attemptsStarted, 0);
  });

  test.test(`A commit followed by a lost response follows ${policy} across owner and credential changes`, async (testContext) => {
    const authorizations = [];
    const action = await startReceiver(testContext, async (request, response) => {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/notices");
      assert.equal(request.headers["content-type"], "application/json");
      assert.equal(request.headers.connection, "close");
      authorizations.push(request.headers.authorization);

      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const receivedNotice = JSON.parse(Buffer.concat(chunks));
      fs.appendFileSync(logFilePath, JSON.stringify(receivedNotice) + "\n", { flush: true });

      if (authorizations.length === 1) {
        response.destroy();
        return;
      }

      response.end(JSON.stringify({
        ...acknowledgment, noticeId: receivedNotice.noticeId,
        code: "secret-code", message: request.headers.authorization,
      }));
    });
    action.credentialRef = "receiver";

    const fixture = await createHttpFixture(testContext, action, policy);
    const logFilePath = path.join(fixture.directoryPath, "received.jsonl");
    await fixture.step("secret-first");

    const status = await fixture.call("getNotificationStatus", { mailboxId: "receiver" });
    const history = await fixture.call("listNotificationAttempts", { mailboxId: "receiver" });
    const attempt = history.items[0];

    assert.equal(attempt.outcome, "uncertain");
    assert.equal(attempt.code, "HTTP_ACK_UNAVAILABLE");
    assert.equal(authorizations.length, 1);
    assert.ok(status.retryNotBefore);
    assert.equal((await fixture.step("secret-second")).attemptsStarted, 0);

    fixture.advance(10000);

    let expectedRevision = status.route.revision;

    if (policy === "hold") {
      assert.equal((await fixture.step("secret-second")).attemptsStarted, 0);
      assert.equal(status.route.uncertainHold.attemptId, attempt.attemptId);
      assert.equal(authorizations.length, 1);
      const resolution = await fixture.call("resolveNotificationHold", {
        mailboxId: "receiver", requestId: "resolve", expectedRevision: status.route.revision,
        routeRevision: attempt.routeRevision, attemptId: attempt.attemptId,
      });
      expectedRevision = resolution.resources[0].revision;
    } else {
      assert.equal(status.route.uncertainHold, null);
    }

    assert.equal((await fixture.step("secret-second")).attemptsSettled, 1);
    assert.deepEqual(authorizations, ["Bearer secret-first", "Bearer secret-second"]);

    const received = fs.readFileSync(logFilePath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(received.length, 2);
    assert.equal(received[0].noticeId, attempt.attemptId);
    assert.notEqual(received[1].noticeId, received[0].noticeId);
    assert.ok(received[0].effectId);
    assert.equal(received[1].effectId, received[0].effectId);
    assert.doesNotMatch(JSON.stringify(received), /secret|inspectionCommand|message-body|instance\.json/);

    const settledHistory = await fixture.call("listNotificationAttempts", { mailboxId: "receiver" });
    const settledStatus = await fixture.call("getNotificationStatus", { mailboxId: "receiver" });
    const receipt = await fixture.call("getMutationStatus", { requestId: "configure" });

    assert.equal(settledStatus.route.revision, expectedRevision);
    assert.deepEqual(settledHistory.items.map((entry) => entry.outcome), ["uncertain", "submitted"]);
    assert.equal(settledStatus.counts.unreadInbox, 1);
    assert.doesNotMatch(JSON.stringify({ settledHistory, settledStatus, receipt }), /secret/);
    assert.equal(fs.readFileSync(fixture.databaseFilePath).includes("secret-"), false);
  });
}

async function createHttpFixture(testContext, action, uncertainOutcomePolicy, scheduleOverrides = {}) {
  const fixture = await createFixture(testContext);
  let now = Date.now();

  async function call(operation, input, options = {}) {
    const result = await fixture.call(operation, input, { clock: () => now, ...options });

    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.data;
  }

  await call("createMailbox", { mailboxId: "receiver" });
  await call("configureRoute", { requestId: "configure", mailboxId: "receiver", action, uncertainOutcomePolicy, includeEffectId: true, scheduleOverrides });
  await call("setRouteEnabled", { requestId: "enable", mailboxId: "receiver", enabled: true });
  await call("sendMessage", { messageId: "message", senderMailboxId: "receiver", recipientAddresses: [{ instanceId: "test-instance", mailboxId: "receiver" }], body: "message-body" });

  return {
    ...fixture, call,
    advance(milliseconds) { now += milliseconds; },
    step(credential) {
      return call("stepEngine", { maxAttempts: 1 }, { credentialProviders: { receiver: () => credential } });
    },
  };
}

async function startReceiver(testContext, handleRequest) {
  const server = http.createServer(handleRequest);
  await listen(testContext, server);

  return { kind: "http", url: `http://127.0.0.1:${server.address().port}/notices`, allowInsecureLoopback: true };
}

async function listen(testContext, server) {
  server.listen(0, "127.0.0.1");
  await events.once(server, "listening");
  testContext.after(() => {
    server.closeAllConnections();
    server.close();
  });
}
