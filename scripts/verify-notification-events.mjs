import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as events from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as module from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as timers from "node:timers/promises";

import * as core from "../packages/core/dist/index.mjs";

// Optional integration probe. Resolve an existing SDK installation outside the product.
if (!process.argv[2]) throw new Error("Supply the directory containing the installed MCP client and server SDKs.");

const requireSdk = module.createRequire(path.resolve(process.argv[2], "package.json"));
const serverSdk = requireSdk("@modelcontextprotocol/server");
const serverEvents = requireSdk("@modelcontextprotocol/server/ext/events");
const clientSdk = requireSdk("@modelcontextprotocol/client");
const clientEvents = requireSdk("@modelcontextprotocol/client/ext/events");
const instanceId = "events";
const mailboxIds = ["direct", "remote"];
const token = crypto.randomUUID();
const subscribers = new Map();
const errors = [];
const extension = new serverEvents.EventsExtension({
  getPrincipal: (context) => context.http?.authInfo?.clientId ?? null,
  onerror: (error) => errors.push(error),
});
const payloadSchema = core.getSchemaDocument().notifications.notice;
const publisher = extension.registerEvent("mailbox.notice", {
  payloadSchema: serverSdk.fromJsonSchema(payloadSchema),
  emitOnly: true,
  match: (context, event) => context.principal === event.data.mailboxId,
});
const handler = serverSdk.createMcpHandler(() => new serverSdk.McpServer(
  { name: "notification-probe", version: "1" }, { extensions: [extension] },
));

await verifyNotifications();

async function verifyNotifications() {
  const directoryPath = fs.mkdtempSync(path.join(os.tmpdir(), "notification-events-"));
  const context = { instanceManifestFilePath: path.join(directoryPath, "instance.json") };
  const receiver = http.createServer((request, response) => {
    receiveNotice(request, response).catch(() => response.destroy());
  });

  try {
    receiver.listen(0, "127.0.0.1");
    await events.once(receiver, "listening");
    const actions = {
      direct: { kind: "handler", name: "publish", input: { principal: "direct" } },
      remote: { kind: "http", url: `http://127.0.0.1:${receiver.address().port}/notices`, allowInsecureLoopback: true, credentialRef: "receiver" },
    };

    unwrap(await core.createInstance({
      instanceId, manifestFilePath: context.instanceManifestFilePath,
      storage: { driver: "sqlite", options: { databaseFilePath: path.join(directoryPath, "db") } },
      settings: {
        engine: { attemptHistoryCount: 1 },
        schedule: { minimumIntervalMs: 100, failureDelaysMs: [60000], repeatDelaysMs: [100], jitterMinimumRatio: 1, actionDeadlineMs: 5000 },
      },
    }));

    for (const mailboxId of mailboxIds) {
      unwrap(await core.createMailbox(context, { mailboxId }));
      unwrap(await core.configureRoute(context, {
        requestId: `configure-${mailboxId}`, mailboxId, action: actions[mailboxId], includeEffectId: mailboxId === "remote",
      }));
      unwrap(await core.setRouteEnabled(context, { requestId: `enable-${mailboxId}`, mailboxId, enabled: true }));

      for (const quiet of [true, false]) {
        const messageId = `${mailboxId}-${quiet ? "quiet" : "ordinary"}`;
        unwrap(await core.sendMessage(context, {
          messageId, senderMailboxId: mailboxId, recipientAddresses: [{ instanceId, mailboxId }], quiet, body: "private body",
        }));
      }
    }

    const options = {
      handlers: { publish: (notice, { input, signal }) => publishNotice(input.principal, notice, signal) },
      credentialProviders: { receiver: () => token },
    };
    const step = async () => unwrap(await core.stepEngine(context, { maxAttempts: 2 }, options));
    const latest = async (mailboxId) => unwrap(await core.listNotificationAttempts(context, { mailboxId })).items[0];

    assert.equal((await step()).attemptsSettled, 2);
    for (const mailboxId of mailboxIds) {
      const refusal = await latest(mailboxId);
      assert.equal(refusal.outcome, "busy");

      // The push subscription resolves on the SDK's active notification.
      subscribers.set(mailboxId, await subscribe(mailboxId));
      unwrap(await core.signalNotificationReady(context, { requestId: `ready-${mailboxId}`, mailboxId, attemptId: refusal.attemptId }));
    }

    assert.throws(() => core.validateNotice({ noticeId: "invalid" }), { code: "INVALID_INPUT" });
    await publisher.emit({ eventId: "invalid", data: { mailboxId: "direct" } });
    assert.equal(errors.length, 1, "A resolved emit with invalid data must not count as a receipt");
    errors.length = 0;

    // Only the engine pacing floor requires elapsed time. Subscription readiness is explicit.
    await timers.setTimeout(110);
    assert.equal((await step()).attemptsSettled, 2);
    const original = new Map();

    for (const mailboxId of mailboxIds) {
      const attempt = await latest(mailboxId);
      const subscriber = subscribers.get(mailboxId);
      const notice = subscriber.received[0];

      assert.equal(attempt.outcome, "submitted", JSON.stringify(attempt));
      assert.equal(subscriber.received.length, 1);
      assert.equal(notice.mailboxId, mailboxId);
      assert.equal(notice.noticeId, attempt.attemptId);
      assert.equal(Object.hasOwn(notice, "effectId"), mailboxId === "remote");
      assert.equal(notice.effectId, attempt.effectId);
      assert.equal(notice.eligibleCount, 1);
      assert.doesNotMatch(JSON.stringify(notice), /private body|instance\.json/);
      original.set(mailboxId, notice);

      assert.equal((await inspect(context, mailboxId === "direct" ? "remote" : "direct", notice)).error.code, "FORBIDDEN");
      const items = unwrap(await inspect(context, mailboxId, notice)).items;
      assert.deepEqual(items.map((item) => item.messageId), [`${mailboxId}-ordinary`]);
      const message = unwrap(await core.getInboxMessage(context, { mailboxId, messageId: items[0].messageId }));
      assert.equal(message.body, "private body");
      assert.equal(message.metadata.readState, "unread");
      assert.equal(unwrap(await core.listInboxMessages(context, { mailboxId, readState: "unread" })).items.length, 2);
    }

    await timers.setTimeout(110);
    assert.equal((await step()).attemptsSettled, 2);
    for (const mailboxId of mailboxIds) {
      const notice = original.get(mailboxId);
      assert.equal(subscribers.get(mailboxId).received.length, 2);
      assert.equal((await inspect(context, mailboxId, notice)).error.code, "NOTICE_UNAVAILABLE");
      assert.equal(unwrap(await core.getNotificationStatus(context, { mailboxId })).counts.unreadInbox, 2);
    }

    assert.equal(errors.length, 0);
    console.log("Both SDK subscribers observed their own notices and reminders. Readiness, invalid payloads, optional effect IDs, authorization, expiry, and unread state passed.");
  } finally {
    for (const subscriber of subscribers.values()) await subscriber.close();
    receiver.closeAllConnections();
    receiver.close();
    fs.rmSync(directoryPath, { recursive: true, force: true });
  }
}

async function subscribe(mailboxId) {
  const clientExtension = new clientEvents.EventsClientExtension();
  const client = new clientSdk.Client({ name: "subscriber", version: "1" }, {
    extensions: [clientExtension], versionNegotiation: { mode: { pin: "2026-07-28" } },
  });
  // A trusted test transport binds each client to its principal before MCP dispatch.
  const transport = new clientSdk.StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init), {
      authInfo: { clientId: mailboxId, scopes: [], token: crypto.randomUUID() },
    }),
  });

  await client.connect(transport);
  const subscription = await clientExtension.subscribe({ name: "mailbox.notice", delivery: "push" });
  const iterator = subscription[Symbol.asyncIterator]();

  return {
    iterator, received: [],
    async close() {
      await subscription.cancel();
      await client.close();
    },
  };
}

async function receiveNotice(request, response) {
  if (request.method !== "POST" || request.url !== "/notices" || request.headers.authorization !== `Bearer ${token}`) {
    response.writeHead(403).end();
    return;
  }

  let body = "";
  for await (const chunk of request) body += chunk;

  const notice = core.validateNotice(core.parseJson(body));
  const result = await publishNotice("remote", notice, AbortSignal.timeout(4000));

  response.end(JSON.stringify(core.validateHttpAcknowledgment({ version: 1, noticeId: notice.noticeId, ...result })));
}

async function publishNotice(principal, payload, signal) {
  const notice = core.validateNotice(payload);

  if (notice.instanceId !== instanceId || principal !== notice.mailboxId) return { outcome: "blocked" };

  const subscriber = subscribers.get(principal);

  if (!subscriber) return { outcome: "busy" };

  await publisher.emit({ eventId: notice.noticeId, data: notice });
  const delivery = await Promise.race([subscriber.iterator.next(), events.once(signal, "abort")]);

  if (signal.aborted || delivery.done || delivery.value.eventId !== notice.noticeId) return { outcome: "uncertain" };

  const received = core.validateNotice(delivery.value.data);
  assert.deepEqual(received, notice);
  subscriber.received.push(received);
  return { outcome: "submitted" };
}

async function inspect(context, principal, notice) {
  if (principal !== notice.mailboxId || notice.instanceId !== instanceId) return { ok: false, error: { code: "FORBIDDEN" } };

  return core.listInboxMessages(context, { mailboxId: notice.mailboxId, noticeId: notice.noticeId });
}

function unwrap(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.data;
}
