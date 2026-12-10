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

## Traverse pages lazily

`iteratePages(operation, input, context, options)` is an async iterator over the existing result envelopes for `listInboxes`, `listMessages`, and `listNotificationAttempts`. It calls the same bounded operations used by `execute`. It is a client helper, not another operation in the schema inventory.

```js
import { iteratePages } from './packages/core/dist/index.mjs';

for await (const pageResult of iteratePages('listMessages', {
  inboxId: 'reviewer',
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

The optional fourth argument is `{maxPages: 10}`, where `maxPages` must be a positive safe integer. It caps page reads, including empty pages. A cap can leave the final successful page's `nextCursor` non-null. Save that cursor and start another iterator with the same operation/context and required inbox ID to resume. Unknown options and unsupported operations produce an `INVALID_INPUT` envelope before any operation executes. Omitting the cap traverses to the captured scan bound unless the consumer stops or a read fails.

`limit` still controls candidates per page, and `context.deadlineMs` applies separately to each read. Neither is a total traversal budget. Pages retain live filtering within the captured upper position, so the traversal is not a historical snapshot. A page cursor resumes after the entire page: if you stop partway through its items, retain the remaining items before resuming from that cursor.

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
