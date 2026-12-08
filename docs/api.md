# Programmatic API

Import the built core using its explicit path from a checkout or local snapshot. The example assumes your script is in that root directory. Consumers can also configure a local dependency named `@agent-inbox/core`. No registry package is required.

```js
import { execute, parseJson, startEngine } from './packages/core/dist/index.mjs';

const context = { instanceManifestFilePath: '/absolute/path/instance.json' };
const input = parseJson('{"inboxId":"reviewer","messageId":"update-1"}');
const result = await execute('getMessage', input, context);

if (!result.ok) {
  console.error(result.error.code);
} else {
  console.log(result.data.body);
}
```

`execute(operation, input, context)` returns the versioned result envelope for every bounded operation. All 30 operation names and their closed request schemas are available through `execute('getSchema', {})`, along with minimum result schemas and the storage options schema. Retrieve a single operation with `{operation:'sendMessage'}`. Unknown request fields fail. Compatible outputs may contain additional fields.

Named instance methods have the same `(context, input)` signature and return the same envelope, for example `sendMessage(context, input)` or `getInbox(context, input)`. `createInstance(input)`, `generateId()`, `getVersion()`, `getSchema(input)`, and `resolveContext(selectors)` are context-free. Use the documented schemas for the complete inventory. The raw synchronous client helpers `getSchemaDocument(input)` and `resolveClientContext(selectors, options)` return only their data shapes and are intended for client construction.

The core never reads environment variables to infer sender identity. The client resolver is explicit. In complete JSON input, omitted sender is null. Generate an ID first and retain the entire send/control input through uncertain outcomes. Read `error.outcome`, not only `ok`. A send with `ok:true` can have rejected or unresolved recipients.

```js
const result = await execute('sendMessage', {
  messageId: 'review-1',
  recipientInboxIds: ['reviewer'],
  body: { subject: 'Review requested', change: 'Example change' },
}, context);
```

Plain text is a JSON string. Bodies are opaque data. `parseJson` detects duplicate keys before normal parsing can erase them. Both the parser and API reject non-finite numbers, unsafe integers, invalid Unicode, cyclic or non-JSON values, and nesting beyond 256 containers. Encode precision-sensitive quantities as strings. Arrays retain order and Unicode is not normalized.

## Inspect a message's notification attempts

```js
let attemptPage = await execute('listNotificationAttempts', {
  inboxId: 'reviewer',
  messageId: 'review-1',
  limit: 100,
}, context);

while (attemptPage.ok) {
  console.log(attemptPage.data.items);

  if (attemptPage.data.nextCursor === null) break;

  attemptPage = await execute('listNotificationAttempts', {
    inboxId: 'reviewer',
    cursor: attemptPage.data.nextCursor,
  }, context);
}

if (!attemptPage.ok) console.error(attemptPage.error);
```

Continue until `nextCursor` is null, even after an empty page. The cursor inherits the message selector and page size. Explicit changes fail with `CURSOR_INVALID`. The scan keeps its original upper admission position, excluding later attempts.

Filtering matches retained admission membership, including active attempts and messages later read, archived, or deleted. It returns existing attempt rows without bodies or a new delivery/read guarantee. Without a cursor, omitting `messageId` starts the ordinary unfiltered scan. No retained match returns an empty page with inbox-wide `earliestRetainedPosition` and `historyTruncated`, not a missing-message error or proof that no older attempt occurred.

## Engine lifecycle

```js
const handle = await startEngine(context, {
  inspectionExecutableFilePath: '/absolute/snapshot/bin/agent-inbox',
});

console.log(handle.started);
await handle.stop();
const stoppedResult = await handle.completion;
```

`runEngine` is an alias for `startEngine`. Startup refusal rejects with `InboxError`; completion returns a versioned `runEngine` envelope. The foreground handle does not have a bounded call deadline. `execute('runEngine', ...)` explains that a lifecycle handle is required. The CLI exposes the same lifecycle through `engine run` and signals.

Use `stepEngine(context, input)` or `execute('stepEngine', input, context)` for bounded work. Its default budget is 60 seconds. Ordinary calls default to 30 seconds. Set `context.deadlineMs` explicitly when needed. A step never waits for a future due time and never admits an action unless its full deadline plus one second for settlement fits. Startup requires a usable absolute inspection executable. The engine never creates inboxes or enables routes.

The generic command action is the shipped integration boundary. Internal clock, jitter, delivery, persistence-fault, and recipient-availability hooks support deterministic conformance tests. They are not alternate public notification policy or an advertised remote storage implementation.
