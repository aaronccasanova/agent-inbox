# Programmatic API

Import the built core using its explicit path from a checkout or local snapshot. The example assumes your script is in that root directory. Consumers can also configure a local dependency named `@agent-mail/core`. No registry package is required.

```js
import { execute, parseJson, startEngine } from './packages/core/dist/index.mjs';

const context = { instanceManifestFilePath: '/absolute/path/instance.json' };
const input = parseJson('{"mailboxId":"reviewer","messageId":"update-1"}');
const result = await execute('getInboxMessage', input, context);

if (!result.ok) {
  console.error(result.error.code);
} else {
  console.log(result.data.body);
}
```

`execute(operation, input, context)` returns the version-2 result envelope for every bounded operation. All operation names and their closed request schemas are available through `execute('getSchema', {})`, along with minimum result schemas and the storage options schema. Retrieve a single operation with `{operation:'sendMessage'}`. Unknown request fields fail. Compatible outputs may contain additional fields.

Named instance methods have the same `(context, input)` signature and return the same envelope, for example `sendMessage(context, input)` or `getMailbox(context, input)`. `createInstance(input)`, `restoreInstance(input)`, `generateId()`, `getVersion()`, `getSchema(input)`, and `resolveContext(selectors)` are context-free. Use the documented schemas for the complete inventory. The raw synchronous client helpers `getSchemaDocument(input)` and `resolveClientContext(selectors, options)` return only their data shapes and are intended for client construction.

The core never reads environment variables to infer sender identity. The client resolver is explicit. A send requires `senderMailboxId` or `context.defaultMailboxId`, and that mailbox must exist in the originating instance. An explicit null sender is invalid. Both complete JSON and convenience CLI input apply the selected default when the sender is omitted. Generate an ID first and retain the entire send/control input through uncertain outcomes. Read `error.outcome`, not only `ok`. A send with `ok:true` can have rejected or unresolved recipients.

```js
const sent = await execute('sendMessage', {
  messageId: 'review-1',
  senderMailboxId: 'researcher',
  recipientAddresses: [{ instanceId: 'example-team', mailboxId: 'reviewer' }],
  body: { subject: 'Review requested', change: 'Example change' },
}, context);
if (!sent.ok) throw new Error(sent.error.code);
console.log(sent.data.overall, sent.data.recipients);
```

Here `example-team` is the selected local instance. Plain text is a JSON string. Bodies are opaque data. `parseJson` detects duplicate keys before normal parsing can erase them. Both the parser and API reject non-finite numbers, unsafe integers, invalid Unicode, cyclic or non-JSON values, and nesting beyond 256 containers. Encode precision-sensitive quantities as strings. Arrays retain order and Unicode is not normalized.

## Traverse pages lazily

`iteratePages(operation, input, context, options)` is an async iterator over the existing result envelopes for `listMailboxes`, `listInboxMessages`, `listNotificationAttempts`, and `listOutboxMessages`. It calls the same bounded operations used by `execute`. It is a client helper, not another operation in the schema inventory.

```js
import { iteratePages } from './packages/core/dist/index.mjs';

for await (const pageResult of iteratePages('listInboxMessages', {
  mailboxId: 'reviewer',
  readState: 'unread',
  limit: 100,
}, context)) {
  if (!pageResult.ok) throw new Error(pageResult.error.code);

  const nextMessage = pageResult.data.items[0];

  if (!nextMessage) continue;

  console.log(nextMessage);
  break;
}
```

The iterator yields empty pages too, follows their continuation cursors, and stops after a page with `nextCursor: null`. It performs no reads until iteration starts and no prefetch. Breaking the loop prevents further page requests. It does not cancel an already pending read. Input and traversal options are captured when iteration first advances. Later edits to those values or to a yielded result cannot redirect the scan.

Each page retains its original result envelope, including observation time, upper position, cursor, and any attempt-retention metadata. A failed read is yielded once with `ok: false`, then iteration ends. Check `ok` on every result: an error is not evidence of an empty or completed scan. There is no automatic retry, cursor reset, notice-scope fallback, body fetch, or read-state mutation.

The optional fourth argument is `{maxPages: 10}`, where `maxPages` must be a positive safe integer. It caps page reads, including empty pages. A cap can leave the final successful page's `nextCursor` non-null. Save that cursor and start another iterator with the same operation, context, and required selectors to resume. Unknown options and unsupported operations produce an `INVALID_INPUT` envelope before any operation executes. Omitting the cap traverses to the captured scan bound unless the consumer stops or a read fails.

`limit` still controls candidates per page, and `context.deadlineMs` applies separately to each read. Neither is a total traversal budget. Pages retain live filtering within the captured upper position, so the traversal is not a historical snapshot. A page cursor resumes after the entire page: if you stop partway through its items, retain the remaining items before resuming from that cursor.

## Control notifications without moving messages

Use `setNotificationMode` to change the mailbox or a selection of messages. For a mailbox, use `scope: {kind: 'mailbox', mailboxId: 'reviewer'}`. The following example mutes notifications for only one message.

```js
const muted = await execute('setNotificationMode', {
  requestId: 'mute-review-1',
  scope: { kind: 'messages', mailboxId: 'reviewer', messageIds: ['review-1'] },
  notificationMode: { mode: 'muted' },
}, context);
if (!muted.ok) throw new Error(muted.error.code);
```

Use a fresh request ID and `{mode: 'active'}` to resume, or `{mode: 'snoozed', until: '2030-01-01T12:00:00Z'}` with a future deadline to snooze. A mailbox setting covers current and future arrivals. Resuming one scope preserves the other. `setFocus(context, {requestId, mailboxId, enabled, allowBypass})` controls focus separately. Omitting `allowBypass` preserves the previous choice. None of these controls changes delivery, placement, or read state.

## Inspect a message's notification attempts

```js
let attemptPage = await execute('listNotificationAttempts', {
  mailboxId: 'reviewer',
  messageId: 'review-1',
  limit: 100,
}, context);

while (attemptPage.ok) {
  console.log(attemptPage.data.items);

  if (attemptPage.data.nextCursor === null) break;

  attemptPage = await execute('listNotificationAttempts', {
    mailboxId: 'reviewer',
    cursor: attemptPage.data.nextCursor,
  }, context);
}

if (!attemptPage.ok) console.error(attemptPage.error);
```

Continue until `nextCursor` is null, even after an empty page. The cursor inherits the message selector and page size. Explicit changes fail with `CURSOR_INVALID`. The scan keeps its original upper admission position, excluding later attempts.

Filtering matches retained admission membership, including active attempts and messages later read, archived, or deleted. It returns existing attempt rows without bodies or a new delivery/read guarantee. Without a cursor, omitting `messageId` starts the ordinary unfiltered scan. No retained match returns an empty page with mailbox-wide `earliestRetainedPosition` and `historyTruncated`, not a missing-message error or proof that no older attempt occurred.

## Register a notification handler

Use a stable action name and optional nonsecret JSON input to bind a route. Only the application that runs the engine registers code. The following example assumes an existing mailbox and a receiver that can commit to a queue.

```js
import { configureRoute, setRouteEnabled, stepEngine } from "./packages/core/dist/index.mjs";

const configured = await configureRoute(context, {
  requestId: "configure-builds",
  mailboxId: "builds",
  action: { kind: "handler", name: "publish", input: { channel: "builds" } },
  includeEffectId: true,
});
if (!configured.ok) throw new Error(configured.error.code);

const enabled = await setRouteEnabled(context, {
  requestId: "enable-builds", mailboxId: "builds", enabled: true,
});
if (!enabled.ok) throw new Error(enabled.error.code);

const options = {
  handlers: {
    async publish(notice, { input, signal, deadlineMs }) {
      if (input?.channel !== "builds") return { outcome: "blocked", code: "UNKNOWN_CHANNEL" };

      const receipt = await queue.submit(input.channel, notice, { signal, deadlineMs });
      if (receipt.committed) return { outcome: "submitted" };
      if (receipt.refusedForCapacityBeforeSubmission) return { outcome: "busy" };

      return { outcome: "uncertain" };
    },
  },
};

const step = await stepEngine(context, {}, options);
if (!step.ok) throw new Error(step.error.code);
console.log(step.data.engineObservation.skippedRoutes);
```

Use `busy` only for explicit refusal before submission due to capacity or a missing required live consumer. A queue that commits offline can acknowledge that commit. A forwarding command must explicitly report `uncertain` after a possible effect to engage a reconciliation hold. Nonzero exit alone means `temporaryFailure`.

Pass the same options to `startEngine(context, input, options)` or `execute("stepEngine", input, context, options)`. Registration maps are captured at startup or step. The same owner can also run [HTTP actions](notification-http.md) and commands. Supply `input.inspectionExecutableFilePath` for commands. A missing capability appears in `skippedRoutes`, with the mailbox, route revision, and reason. A skipped route consumes no attempt or pacing budget. A capable successor reevaluates it under the existing schedule.

Validate the meaning of handler input yourself. It can contain up to 16 KiB of canonical JSON, appears in receipts and status, and arrives as a separate snapshot. Reordering keys preserves identity. Changing the input, name, endpoint, credential reference, or command replaces the binding. When a name starts pointing somewhere else, change the durable binding too.

Return a valid handler result before the deadline. Throwing, returning malformed data, or losing the result leaves submission uncertain. Respect the abort signal. A timer cannot interrupt synchronous work, and an ignored abort can let a previous call overlap a retry. Blocking the event loop can also prevent lease renewal. Move blocking code to a worker, command, or service. Document what counts as submission and keep secrets out of handler diagnostics.

### Validate and inspect a notice

Use `getSchemaDocument().notifications` for the [wire contracts and exported validators](spec/interface.md#42-notice-payload). Validate untrusted JSON with `validateNotice(parseJson(text))` for HTTP or `validateCommandNotice(parseJson(text))` for command stdin. A validated identifier grants no access. After authorizing the instance and mailbox, call `listInboxMessages(context, {mailboxId, noticeId})` to inspect just the notice's coverage. Fetch selected bodies with qualified `getInboxMessage` calls. On `NOTICE_UNAVAILABLE` report expired or unknown coverage. An unread listing answers a separate question and can include quiet items.

## Engine lifecycle

```js
const handle = await startEngine(context, {
  inspectionExecutableFilePath: '/absolute/snapshot/bin/agent-mail',
});

console.log(handle.started);
await handle.stop();
const stoppedResult = await handle.completion;
```

Startup refusal rejects with `AgentMailError`. The foreground handle has no bounded call deadline. Use `startEngine` directly for lifecycle control. `execute('startEngine', ...)` returns an `INVALID_INPUT` envelope. The CLI exposes the same lifecycle through `engine run` and signals.

`handle.started` describes the lease acquired by this invocation. The engine builds that snapshot in the acquisition transaction and returns it after commit. The first settings read can still fail before any work starts. Always check `handle.completion` for the final `startEngine` envelope.

To check this invocation's progress, call `getEngineStatus(context)`. Look for `status: "running"` and the same `ownerId` and `ownerEpoch` as `handle.started`. A matching non-null `lastReconciliationOwnerEpoch` confirms that this owner committed a reconciliation. The timestamp alone can come from a previous owner. Delivery requires separate evidence.

Use `stepEngine(context, input)` or `execute('stepEngine', input, context)` for bounded work. Its default budget is 60 seconds. Ordinary calls default to 30 seconds. Set `context.deadlineMs` explicitly when needed. A step never waits for a future due time and never admits an action unless its full deadline plus one second for settlement fits. Only command routes need an inspection executable. The engine never creates mailboxes or enables routes.

The engine continues to process the outbox when notification routes are disabled. Application code can rely on the public operations and the shipped transport. The test suite injects clocks, jitter and faults for controlled checks.

## Send outcomes and qualified addresses

The outbox retains the complete immutable request before dispatch. Check `data.overall` and each recipient's `status` for acceptance. `accepted` and `rejected` are terminal, while `unresolved` means acceptance has not been established. Dispatch state (`scheduled`, `inFlight`, `blocked`, `cancelled`, or `complete`) describes the originating instance's remaining work, not proof of delivery.

Supply `recipientAddresses: [{instanceId, mailboxId}]` even for local delivery. The sender must belong to the originating instance. Set an explicit return destination with `replyAddress: {instanceId, mailboxId}`. Received metadata exposes `replyInstanceId` and `replyMailboxId`. Use `resolveReply` to select that address or fall back to the sender. A reply is a new send with its own ID and a reference to the original via `inReplyToMessageId` and, for a different origin, `inReplyToOriginInstanceId`.

Recipient message identity is `(originInstanceId, messageId)`. Point retrieval, selected controls, notification status, and attempt filters accept an optional `originInstanceId`. Omission selects the local origin. Message listing without an origin filter includes all origins. Message-scoped notification mode puts `originInstanceId` inside `scope`.

```js
const pending = await execute('sendMessage', {
  messageId: 'remote-review-1',
  senderMailboxId: 'researcher',
  recipientAddresses: [{ instanceId: 'review-host', mailboxId: 'reviewer' }],
  body: { subject: 'Review requested' },
}, context);

const history = await execute('listOutboxMessages', {
  mailboxId: 'researcher',
  dispatchState: 'blocked',
  limit: 100,
}, context);

const retained = await execute('getOutboxMessage', {
  mailboxId: 'researcher',
  messageId: 'remote-review-1',
}, context);
```

Outbox lists include completed sends. They are metadata-only and support `destination`, `outcome`, and `dispatchState` filters. Full retrieval returns `{metadata, contentAvailable, body}`. `getSendStatus`, all outbox queries, and recipient queries are read-only. Polling does not dispatch or retry. After a lost response, inspect the original identity or repeat the exact send. Never substitute a new ID to recover the old operation. An interrupted process can leave committed work for the next engine process.

`cancelOutboxMessage` and `pruneOutboxMessage` take `{requestId, mailboxId, messageId, expectedRevision?}` and return normal mutation receipts. Cancellation irreversibly stops future dispatch. It cannot recall an accepted recipient copy or prove that an in-flight attempt was not accepted. Reconciliation can still establish its terminal outcome. Pruning removes full outbox content only when dispatch/reconciliation no longer needs it. Cancelled work can be pruned while acceptance is unresolved because subsequent reconciliation uses receipt identity rather than the body. Minimal identity, intent fingerprint, outcomes, and cancellation evidence remain, so retrying cannot resurrect pruned content or resume cancelled work. Recipient copies are independent.

## Configure peers and serve transport

Configure an explicitly pinned destination using `configurePeer` with `{requestId, instanceId, recoveryGeneration, endpointUrl, credentialFilePath, expectedRevision?}`. `getPeer` takes `{instanceId}`. Routing and credentials can change independently of the immutable message addresses. Credential contents must be 32-4096 printable ASCII characters without spaces after surrounding whitespace is trimmed. They are read from files and excluded from public results. The server loads inbound credentials at startup. Restart it after rotating those files. Outbound requests read the configured credential file for each request. Obtain the intended instance identity and generation through your trusted setup process. The client checks the generation you configured.

```js
import { startTransportServer } from './packages/core/dist/index.mjs';

const server = await startTransportServer(context, {
  host: '127.0.0.1',
  port: 8080,
  authorizedOrigins: [{
    instanceId: 'research-host',
    credentialFilePath: '/absolute/private/research-host.credential',
  }],
});

console.log(server.started);
await server.stop();
await server.completion;
```

Use `startTransportServer` for the foreground transport lifecycle. Startup refusal rejects with `AgentMailError`. The handle exposes `started: {endpointUrl, instanceId, recoveryGeneration}`, `stop(reason?)`, and a completion promise resolving to `{event: "stopped", reason}`. The CLI wraps these observations in version-2 result envelopes. `execute("startTransportServer", ...)` returns guidance to use the lifecycle handle. Literal loopback addresses may use HTTP. Other addresses require TLS using `{keyFilePath, certificateFilePath}`. HTTPS clients use normal Node.js certificate and hostname verification. Configure a trusted private CA through `NODE_EXTRA_CA_CERTS` in the sender process when needed. Peer protocol version 2 uses `POST /v2/messages` for delivery and `POST /v2/receipts` for read-only reconciliation. Each request identifies the origin in `x-agent-mail-origin`. The receiver authenticates the origin and binds each request to its intended destination identity and recovery generation. Receiver acceptance is committed before acknowledgement. A lost response is reconciled against retained acceptance evidence, including after a recipient copy is deleted.

The transport server receives messages. The sender's engine advances outbox work. Applications may supervise either foreground process. Starting either process does not install a service, create a mailbox, enable a notification route, or activate an agent UI.

## Restore an Agent Mail backup

`restoreInstance({sourceManifestFilePath, targetManifestFilePath, targetDatabaseFilePath})` reads a stopped Agent Mail backup. Supply absolute paths and unused targets outside the source artifacts. The operation [creates a quarantined copy](storage.md#restore-discontinuity) for inspection, rotates the recovery generation, and blocks new commitments, acceptance, and dispatch. It needs no selected instance.

The API and peer protocol use version 2. Agent Mail storage, manifests, client configuration, and notices use version 1. Inspect `getVersion` and `getSchema` for the supported surfaces.

## Signal notification readiness

After an explicit `busy` refusal with no submission, call `signalNotificationReady(context, {requestId, mailboxId, attemptId})` when the receiver has capacity or its required live consumer is ready. Use the refused notice's `noticeId` as `attemptId`. An optional `expectedRevision` adds a configuration precondition. The operation always verifies the refusal's route revision. A successful receipt records one request for an early check. Only the engine can admit a notification. See [receiver readiness](usage.md#signal-capacity-after-a-busy-refusal).

Set `includeEffectId: true` in `configureRoute` to receive a stable batch key for [equivalent consecutive retries](usage.md#deduplicate-retries-at-a-receiver). Always use the unique per-attempt `noticeId` for membership and readiness.

## Hold uncertain notification effects

Set `uncertainOutcomePolicy: 'hold'` in `configureRoute` when a receiver must reconcile a possibly completed effect before another invocation. The default is `'retry'`. Inspect `getRoute` or `getNotificationStatus` for `route.uncertainHold`, containing `{attemptId, routeRevision, since, code}`. While held, messages are still accepted and retrievable, but the entire route stops notifications, including for new arrivals.

Each attempt uses the policy at admission. Pausing, resuming, or editing timing during an attempt preserves its ability to establish a hold, including during crash recovery. Replacing the action ends that ability even if you later restore it. An existing hold survives all these edits.

After checking the external effect and updating messages or controls as needed, release the observed hold.

```js
const routeResult = await execute('getRoute', { mailboxId: 'reviewer' }, context);
if (!routeResult.ok) throw new Error(routeResult.error.code);
const route = routeResult.data.route;
if (route?.uncertainHold) {
  const resolution = await execute('resolveNotificationHold', {
    requestId: 'resolve-notice-1',
    mailboxId: 'reviewer',
    attemptId: route.uncertainHold.attemptId,
    routeRevision: route.uncertainHold.routeRevision,
    expectedRevision: route.revision,
  }, context);
  if (!resolution.ok) throw new Error(resolution.error.code);
}
```

All three fences are required. Keep the request unchanged if its outcome is unknown. Resolution preserves cooldowns and reevaluates current work. It does not claim the effect occurred, rewrite the uncertain outcome, mark messages read, or advance repeats. A new notice can have different membership. Route edits, enabling/disabling, `retryNotifications`, and switching policy to `'retry'` preserve an existing hold. Read the current route again after a revision conflict and use a new request ID only for a deliberate new resolution.
