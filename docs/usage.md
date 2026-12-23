# Agent usage

Use explicit instances, caller-known identities, and separate retrieval and read operations. `agent-inbox --help` lists every command. `agent-inbox schema get` publishes machine-readable request, result, notification, and storage schemas. All examples assume an installed `agent-inbox` executable and a deliberately selected instance.

## Select your context

Select an absolute manifest with `--instance`, `AGENT_INBOX_INSTANCE`, or an explicitly selected client JSON configuration. No command searches parent directories for an instance. The default inbox is independent: use `--inbox`, `AGENT_INBOX_INBOX`, or `defaultInboxId` in that configuration.

```json
{
  "version": 1,
  "instanceManifestFilePath": "/absolute/path/to/instance.json",
  "defaultInboxId": "researcher",
  "format": "json",
  "deadlineMs": 30000
}
```

```sh
agent-inbox context resolve --config /absolute/path/to/client.json
agent-inbox inbox get --instance /absolute/path/to/instance.json --inbox researcher
```

For each field the order is explicit selector, its environment variable, selected configuration, then default. Environment names are `AGENT_INBOX_INSTANCE`, `AGENT_INBOX_INBOX`, `AGENT_INBOX_CONFIG`, `AGENT_INBOX_FORMAT`, and `AGENT_INBOX_DEADLINE_MS`. Invalid selected values fail rather than falling back. There is no implicit instance or inbox default. Set each agent's inbox deliberately when creating its environment. Child processes otherwise follow the environment inheritance chosen by their caller.

`context resolve` is read-only. It reports selected values, their origins, diagnostics, and `valid`. Ordinary deadlines default to 30000 ms and allow 100-300000. `engine step` defaults to 60000 ms and allows 100-600000. `engine run` and `transport serve` have no bounded client deadline and rejects an explicit deadline flag.

## Prepare identity and input

Generate an ID before dispatch when you don't have a suitable stable ID:

```sh
agent-inbox id generate
```

Supply a caller-known inbox ID to create, a message ID to send, and a request ID for every persistent control mutation. Retain the exact input with that identity until its outcome is settled. Reuse the identity only to recover that same intent. Do not manufacture a fresh ID after a timeout, as that can create a duplicate operation.

Every command accepts its complete operation input as JSON through an absolute file or stdin:

```sh
agent-inbox message send --input @/absolute/path/to/send.json
agent-inbox message send --input - < send.json
agent-inbox schema get --operation sendMessage
```

```json
{
  "messageId": "update-001",
  "recipientInboxIds": ["coordinator", "reviewer"],
  "senderInboxId": "researcher",
  "body": {"subject": "Comparison ready", "references": ["report.md"]}
}
```

Do not mix JSON input with operation-specific flags. Context, output, and traversal flags may accompany JSON. If JSON supplies an inbox, an explicit `--inbox` must agree. An explicit JSON inbox takes precedence over an ambient default. Fixed aliases reject contradictions, such as `message mark-read` with JSON `readState:"unread"`.

Both convenience sends and complete JSON input use the selected default inbox when the sender is omitted. Override it with `--from` or JSON `senderInboxId`. A sender is required and must exist in the originating instance. Explicit null and `--no-sender` are rejected. Recipients are always explicit. Use `--to inbox` for a local destination or `--to instance/inbox` for a qualified destination; repeat the flag for multiple recipients. JSON accepts either local `recipientInboxIds` or qualified `recipientAddresses`, not both.

Text is opaque. Use exactly one body flag: `--text`, `--text-file`, `--body-json`, or `--body-file`. File flags accept `-` for stdin. Text files retain trailing newlines. JSON body files preserve value semantics and reject duplicate keys, invalid Unicode, and unsupported numbers. Encode precision-sensitive numbers as strings. The CLI never evaluates message text or shell syntax.

## Retrieve and manage messages

```sh
agent-inbox inbox list
agent-inbox message list --inbox coordinator --read-state unread
agent-inbox message get --inbox coordinator --message-id update-001
agent-inbox message reply-route --inbox coordinator --message-id update-001
agent-inbox message mark-read --request-id read-001 --inbox coordinator --message-id update-001
agent-inbox message archive --request-id archive-001 --inbox coordinator --message-id update-001
agent-inbox message restore --request-id restore-001 --inbox coordinator --message-id update-001
agent-inbox message mark-unread --request-id unread-001 --inbox coordinator --message-id update-001
agent-inbox message delete --request-id delete-001 --inbox coordinator --message-id update-001
```

`message mark` and `message place` are canonical commands accepting `--read-state` and `--placement`. Their aliases set the same fields. Add `--origin-instance` for a message originating in another instance; selected commands otherwise address the local origin. `message list` without that filter includes all origins. Repeat `--message-id` to select multiple items for atomic mutations. Conditional revisions and other advanced fields use `--input`.

Listing returns metadata without bodies or previews, in acceptance order. Getting a body does not change read state, placement, or notification progress. Mark read explicitly when that declaration is appropriate. Read does not mean comprehension or completed work. Archive preserves read state and controls. Restore preserves them too. Delete permanently removes that recipient copy from public retrieval. Send retry records prevent an old retry from restoring a deleted copy.

Follow `nextCursor` until null, including when a filtered page is empty. A cursor captures an upper acceptance position and binds context, filters, and page size. Omitted continuation filters inherit it. Explicit mismatches fail. A new scan is needed for later arrivals or an older item restored behind your scan.

### Traverse multiple pages

Use `--pages <count|all>` on `inbox list`, `message list`, `notification attempts`, or `outbox list` to follow cursors through the core SDK helper:

```sh
agent-inbox message list --inbox coordinator --read-state unread --limit 100 --pages all
agent-inbox notification attempts --inbox coordinator --message-id update-001 --pages 10
agent-inbox message list --pages 3 --input @/absolute/path/to/list.json
```

JSON mode emits one existing result envelope per line, including empty pages. Text mode renders each page separately. Check every envelope's `ok` field. A failed read is emitted once and exits with the ordinary error status. Output is streamed without collecting the scan in memory, and output failure stops further page requests.

`--pages` accepts a positive safe integer or the literal `all`. A count limits candidate pages, including empty pages. `--pages all` continues until the cursor is exhausted or a read fails. Reaching the cap is a successful bounded traversal, but a non-null final `nextCursor` means the scan is incomplete. Resume with `--cursor` and the same command/context. Only a successful page with `nextCursor: null` establishes completion of that scan. An empty items array or exit status zero alone does not.

Without `--pages`, each invocation still returns one page. `--limit` remains the per-page candidate limit and `--deadline-ms` applies separately to each read. Traversal has no separate overall time limit. Use `--pages all` to traverse the captured bound, or stop the process when enough results have been received. Later arrivals require a new scan, and changing filters remain live at each page's observation point.

Reply-route resolution does not send, mark read, or reply to all recipients. Prepare a new send with a new ID to the returned qualified address and preserve its original message reference. Use `--reply-to instance/inbox` to set a qualified reply destination and `--in-reply-to-origin` with `--in-reply-to` when referring to another origin.

## Control notifications independently

```sh
agent-inbox notification suppress --request-id quiet-001 --scope messages --inbox coordinator --message-id update-001
agent-inbox notification postpone --request-id later-001 --scope inbox --inbox coordinator --until 2030-01-01T12:00:00.000Z
agent-inbox notification resume --request-id resume-001 --scope inbox --inbox coordinator
agent-inbox focus set --request-id focus-001 --inbox coordinator --enabled true --allow-bypass true
agent-inbox focus set --request-id focus-002 --inbox coordinator --enabled false
agent-inbox notification status --inbox coordinator --message-id update-001
```

Choose an actual future `--until`. Absolute timestamps make identical retries stable. Item suppression affects the selected messages only. Inbox suppression affects current and future arrivals. Resuming one scope does not clear the other. Postponing replaces the selected suppression with a deadline. Neither operation requires fetching a body.

A quiet send starts suppressed. Its retained item can be resumed later. Quiet and bypass cannot be combined. Focus is a separate per-inbox gate. `--bypass-focus` on a send passes only the focus gate and only if that inbox allows bypass. It cannot defeat suppression, postponement, disabled routes, blockage, or cooldown. Focus and all these settings persist across restarts.

## Select the delivery host

Use `notification route configure --input` for all three actions. Choose a command for a local executable, [HTTP](notification-http.md) for an outbound POST, or a [handler](api.md#register-a-notification-handler) for trusted application code. The engine needs no inbound listener for any of them.

```sh
agent-inbox notification route configure --input - <<'JSON'
{"requestId":"bind-builds","inboxId":"builds","action":{"kind":"handler","name":"publish","input":{"channel":"builds"}}}
JSON
agent-inbox notification route enable --inbox builds --request-id enable-builds
agent-inbox notification route get --inbox builds
agent-inbox notification status --inbox builds
agent-inbox engine status
```

The stock CLI runs commands and HTTP actions. Bind an HTTP bearer token at startup or step with `--credential-file builds=/absolute/builds.token` for a route with `credentialRef: "builds"`. Repeat the flag for other references. File paths and contents stay on that host. Only an embedding application registers handlers. If any route needs a handler, run that application as the exclusive owner. A CLI owner will skip the route and keep the lease.

Inspect `skippedRoutes` at startup, after a step, and in engine status. Match the owner epoch and route revision. A missing handler, credential provider, or inspection executable creates no attempt or block. Other routes and outgoing sends continue. Switch to a capable host or repair the host configuration without clearing retry state or holds. A supplied but unreadable credential file can block a route. Fix the file and use `notification retry`.

## Configure command delivery and run the engine

Create a trusted command that reads one versioned notice JSON value from stdin and performs one bounded submission. It must not implement an unbounded retry loop. The engine supplies retry scheduling. A route input looks like this:

```json
{
  "requestId": "route-001",
  "inboxId": "coordinator",
  "action": {
    "kind": "command",
    "executableFilePath": "/absolute/path/to/notice-handler",
    "arguments": ["--destination", "coordinator"],
    "workingDirPath": "/absolute/path/to/workspace",
    "environment": {"NOTICE_MODE": "compact"}
  }
}
```

```sh
agent-inbox notification route configure --input @/absolute/path/to/route.json
agent-inbox notification route get --inbox coordinator
agent-inbox notification route enable --request-id enable-001 --inbox coordinator
agent-inbox engine step --max-attempts 1
agent-inbox engine run
```

Routes begin disabled. Configuring or running an engine does not opt them in. Use Ctrl-C or SIGTERM to stop the foreground engine. Stopping it leaves messages and notification eligibility intact. A consumer may supervise the foreground command. This package doesn't install operating-system services.

The `started` event records successful lease acquisition. Check the final result even if startup succeeded. To see whether this owner has reconciled, run `agent-inbox engine status`. Look for `running`, the same owner ID and epoch as the start event, and a `lastReconciliationOwnerEpoch` equal to that epoch. A different epoch means the timestamp belongs to an earlier owner. A missing or null value means the owner of the last reconciliation is unknown. Reconciliation alone doesn't confirm delivery.

The action executes without an implicit shell using an executable, literal argument array, working directory, and inherited engine environment plus explicit overrides. The notice contains no message body. It provides the exact instance, inbox, notice ID, coverage count, and an inspection command. The default inspection executable is this CLI's resolved real path. Override it using `--inspection-cli /absolute/executable` when necessary. Programmatic hosts supply `inspectionExecutableFilePath` to run commands. JSON input may omit that field to use the CLI default. An explicit contradictory override fails.

A notice inspection command selects exact admission members with `message list --notice-id`, rather than the entire unread backlog. Current filters apply: messages subsequently read, archived, or deleted may disappear. Use `--read-state any --placement any` in a separate inspection when you need retained members regardless of those fields. Unknown or pruned notice membership returns `NOTICE_UNAVAILABLE`. Start a deliberate general inbox scan without a notice selector if desired. The CLI never broadens the scope automatically.

Exit zero with empty stdout records submitted. Optional action stdout is exactly one object:

```json
{"version":1,"outcome":"temporaryFailure","code":"ENDPOINT_UNAVAILABLE","message":"Try again later."}
```

The other outcomes are `submitted`, [`busy`](#signal-capacity-after-a-busy-refusal), `uncertain`, and `blocked`. A nonzero exit cannot become submitted through its output. Timeout or signal termination after invocation is uncertain. Invalid executable/configuration is blocked. Malformed output falls back to process evidence with a bounded diagnostic. Logs belong on stderr. Neither success nor a structured result marks messages read.

The default schedules repeat pending notifications after nominal 30, 60, 120, then 120 seconds. Consecutive failures use nominal 5, 15, 30, 60, 120, then 300 seconds. Jitter is 80%-100%, selected once and persisted. The default minimum admission interval is five seconds. Inspect and configure settings through `instance get`, `instance configure --input`, and route configuration. Existing chosen deadlines survive changes and restarts.

```sh
agent-inbox notification attempts --inbox coordinator
agent-inbox notification attempts --inbox coordinator --message-id update-001
agent-inbox engine status
agent-inbox notification retry --request-id retry-001 --inbox coordinator
agent-inbox notification route disable --request-id disable-001 --inbox coordinator
```

Use `notification attempts --message-id` to find attempts that included one message at admission. This reads retained history, including active attempts and attempts for messages subsequently read, archived, or deleted. It does not require the message to still exist. Results retain the normal attempt shape and admission order. `submitted` does not prove receiver confirmation or reading.

Follow `nextCursor` until null, including empty filtered pages. A continuation can omit `--message-id` and `--limit` to inherit them. Explicit values must agree with the cursor, and an unfiltered cursor cannot acquire a message selector midway. Later admissions require a new scan. `earliestRetainedPosition` and `historyTruncated` describe the whole inbox history even when no matching attempts remain. Empty results do not establish that an older attempt never happened.

Repair blocked configuration before retrying. Retry requests preserve controls and an unexpired failure cooldown. A configured route is not proof an engine is running. Inspect the engine observation and gate reasons.

## Recover outcomes

Default CLI stdout is one result envelope for each bounded operation. `--pages` streams page envelopes, and `engine run` and `transport serve` write started and stopped envelopes. Check `version` (currently 2), `ok`, and structured data/error fields. Unknown optional output fields can be ignored. Diagnostics stay on stderr.

| Exit | Interpretation |
| --- | --- |
| 0 | All send recipients accepted; otherwise successful operation or read-only observation |
| 2 | Invalid input/configuration, missing resource, or a definite refusal |
| 3 | Send with terminal accepted/rejected destinations |
| 4 | Unresolved or uncertain outcome |
| 5 | Operational failure known to prevent new effects |

For sends, inspect every recipient outcome. Accepted and rejected outcomes are terminal. A send commits its full outgoing responsibility before dispatch. `outgoingRecorded` is not acceptance and does not by itself produce exit zero. Retry the exact send only to recover that same intent; unresolved work belongs to the outbox and is progressed by the engine. A missing send status does not prove another in-flight call cannot commit. A lost stdout response does not undo a commit.

```sh
agent-inbox message status --message-id update-001
agent-inbox mutation status --request-id read-001
```

A replayed mutation receipt is a historical result, not current state. Use get/list/status to inspect current state. Replaying an older control cannot undo a newer control. If a revision conflict was recorded, retrying that ID returns the same conflict. A deliberate edit after inspecting current state needs a new request ID.

Storage accepts messages without a running engine. Notification side effects cannot be made exactly once: a command can submit and lose its result, and a recovered retry can submit again. Route integration must document endpoint binding, busy input, draft safety, activation, and interruption capabilities before claiming them. Local notice paths need explicit translation when forwarding to another host.


## Inspect and control the outbox

The outbox belongs to the existing sender inbox. A successful local send appears there even when every recipient was accepted in the original transaction. A remote send can be durably recorded while returning exit 4 because its recipient is unavailable or its peer is not configured.

```sh
agent-inbox message send --from researcher --message-id remote-001 --to review-host/reviewer --text 'Review ready'
agent-inbox message status --message-id remote-001
agent-inbox outbox list --inbox researcher --dispatch-state blocked --pages all
agent-inbox outbox list --inbox researcher --destination review-host/reviewer --outcome unresolved
agent-inbox outbox get --inbox researcher --message-id remote-001
agent-inbox outbox cancel --inbox researcher --message-id remote-001 --request-id cancel-001
agent-inbox outbox prune --inbox researcher --message-id remote-001 --request-id prune-001
```

Lists omit bodies. `outbox get` reports full retained content with `contentAvailable`; pruned content is null. Use `--expected-revision` for a conditional cancel/prune after inspecting metadata. Queries and status checks do not trigger dispatch. Cancel stops new dispatch but cannot recall a recipient copy or prove an already in-flight attempt failed. Its unresolved acceptance can remain uncertain until reconciliation. Prune refuses while content is still required for delivery or reconciliation. Cancelled work may be pruned while acceptance remains unresolved: subsequent reconciliation queries receipts without the body. Pruning keeps the minimal identity and outcome evidence needed to prevent resurrection, and does not delete independent recipient copies.

For example, if the sender loses the acceptance response, keep `remote-001` and its exact input. The engine can reconcile the original delivery after restart. If one recipient accepted and another remains unresolved, inspect both; neither a nonzero command exit nor cancellation erases the accepted copy. If the send process exits after the outgoing commit but before dispatch, the next engine process resumes responsibility without needing the original producer.

## Run cross-instance delivery

Each destination is identified by instance and inbox IDs, not its URL. Configure the sender's trusted peer record through `peer configure --input`:

```json
{
  "requestId": "peer-001",
  "instanceId": "review-host",
  "recoveryGeneration": "generation-from-trusted-destination-setup",
  "endpointUrl": "https://review-host.example:8443",
  "credentialFilePath": "/absolute/private/review-host.credential"
}
```

```sh
agent-inbox peer configure --input @/absolute/path/to/peer.json
agent-inbox peer get --peer-instance review-host
```

On the recipient host, run `transport serve --input` with a server configuration:

```json
{
  "host": "127.0.0.1",
  "port": 8080,
  "authorizedOrigins": [
    {"instanceId": "research-host", "credentialFilePath": "/absolute/private/research-host.credential"}
  ]
}
```

```sh
agent-inbox transport serve --input @/absolute/path/to/server.json
```

Literal loopback HTTP supports local testing. Other bind addresses require a `tls` object containing absolute `keyFilePath` and `certificateFilePath`. Supply a secret of 32-4096 printable ASCII characters without spaces through each private credential file, never inline token arguments. Surrounding whitespace is trimmed. The server loads inbound credentials at startup, so restart it after rotating those files. Outbound requests read their configured credential file for each request. HTTPS verifies certificates and hostnames; when using a private CA, configure `NODE_EXTRA_CA_CERTS` in the sender process before starting it. The configured origin and destination identities are authenticated; endpoint changes do not change message identity. A changed destination recovery generation blocks automatic replay instead of silently accepting the new history.

Run the sender's `engine run` or bounded `engine step` to advance outgoing work. The recipient's transport server accepts incoming delivery; its own engine manages notifications. These responsibilities are independent. Notification suppression or a disabled notification route does not pause outgoing delivery. A supervisor can restart the foreground processes, which stop on SIGINT/SIGTERM. The package installs no service and performs no agent activation.

To inspect or control a remotely originated recipient copy, preserve its origin:

```sh
agent-inbox message get --inbox reviewer --origin-instance research-host --message-id remote-001
agent-inbox message mark-read --inbox reviewer --origin-instance research-host --message-id remote-001 --request-id read-remote-001
agent-inbox notification attempts --inbox reviewer --origin-instance research-host --message-id remote-001 --pages all
```

Receiver deletion does not erase acceptance evidence. Reconciliation of an old retry must not create a replacement recipient copy. Notifications can still repeat after uncertain command submission or according to the configured reminder schedule; acceptance of a message and submission of a notification are separate facts.

## Migrate or restore an offline copy

Stop processes using the source, retain it as the recovery source, and select unused absolute target paths:

```json
{
  "sourceManifestFilePath": "/absolute/source/instance.json",
  "targetManifestFilePath": "/absolute/migrated/instance.json",
  "targetDatabaseFilePath": "/absolute/migrated/data.sqlite"
}
```

```sh
agent-inbox instance migrate --input @/absolute/path/to/copy.json
agent-inbox instance restore --input @/absolute/path/to/restore-copy.json
```

Migration accepts a stopped, intact schema 1 or 3 source. Restoration accepts a schema 3 or 4 backup. Both create schema 4 targets. Follow the [offline migration guide](storage.md#offline-migration-to-schema-4) before switching writers. Schema 2 remains unsupported. Keep it with its matching executable and use a new instance for adoption. Never alter the schema marker to force a reader to accept it. Each command creates a new copy without rewriting the source and does not require `--instance`. Use distinct unused targets outside the source instance artifacts for each command. Migration preserves legacy receipts and deduplication evidence, but cannot invent missing outgoing bodies or sender ownership. Such legacy content remains unavailable and cannot be automatically resent. Legacy status reports `outgoingRecorded: false` and `historicalContentUnavailable: true`; it does not appear under an invented outbox owner. The original identity remains reserved, and retrying that send returns `HISTORY_UNAVAILABLE`.

Restore declares a history discontinuity: it rotates the recovery generation and quarantines unresolved outgoing work. The restored copy also refuses new outgoing commitments and new incoming acceptances. This release has no command to clear that quarantine; use the copy for inspection and external reconciliation. Do not treat peer reconfiguration or a new message ID as a recovery shortcut. Reconcile uncertain responsibilities before deliberately creating new work. The system does not claim to detect an undeclared rollback or reconstruct evidence lost from every retained copy.

Result envelopes use version 2 and storage uses schema 4. Manifests and client configurations remain version 1. Transport protocol version 1 is independent. Inspect `version` and `schema get` for the exact supported surfaces before writing an adapter.

## Signal capacity after a busy refusal

When your queue is full or a required live consumer is absent and you know you submitted nothing, save the notice's `inboxId` and `noticeId`. A handler can return the following result directly. An HTTP receiver must also include the matching `noticeId` and respond with HTTP 200. A command writes this result to stdout and exits nonzero. This lets older command runners fall back to temporary failure if they don't recognize `busy`.

```json
{"version":1,"outcome":"busy"}
```

When capacity returns, supply that notice ID as the attempt ID. Keep the same request ID if you lose the response or receive `NOTIFICATION_ATTEMPT_PENDING` before settlement.

```sh
agent-inbox notification ready --inbox coordinator --attempt-id NOTICE_ID --request-id ready-001
```

The engine can check current work once before the fallback deadline. It still honors pacing, recovery, focus, holds, and current unread membership. Even an empty check spends the signal. Inspect `notification status` for `route.readiness`, `nextEvaluationAt`, and `retryNotBefore`. A readiness conflict means there is no matching window to signal. Never substitute the ID of another refusal. Without a signal, ordinary retries continue.

## Deduplicate retries at a receiver

For a receiver that can record idempotency keys, set `"includeEffectId": true` in the JSON passed to `notification route configure --input`. Repeat the option when reconfiguring the route. The default is off. Use a single build for every writer and engine. If your receiver requires a key, refuse unkeyed notices before submitting work.

Use `(instanceId, inboxId, effectId)` as the key for one batch. Atomically record the key with the receiver's enqueue operation. If the same key is already committed, return `submitted` without enqueueing again. Each retry has a new `noticeId`. Only command notices include a refreshed `inspectionCommand`. Keep the latest cue if the receiver needs to inspect membership later, as older attempt history can expire.

Consecutive equivalent retries can share a key indefinitely, including after an engine restart. A receiver with a fixed retention window only protects retries within that window. A later reminder or changed batch gets a fresh key. For example, if B joins A on retry, the receiver can see A again. See the [batch identity rules](spec/specification.md#optional-batch-effect-ids). Use the hold policy when a changed batch also requires reconciliation.

## Pause notifications after an uncertain effect

For a receiver that appends to a queue or otherwise needs external reconciliation after uncertainty, include `"uncertainOutcomePolicy": "hold"` in route configuration JSON. Omitting it selects the existing automatic retry policy. An uncertain action outcome or recovered interrupted attempt then holds the whole route, including notifications for newer messages. Message acceptance and direct retrieval continue.

Pausing and resuming a route cannot bypass a hold, even if the pause happens before the engine records the outcome. Timing edits also preserve that protection. Policy changes apply to future attempts. Replacing an action while it runs prevents that attempt from creating a hold on the replacement. Once a hold exists, only explicit resolution releases it.

Inspect `notification route get` or `notification status`. After checking the external effect and adjusting message state or controls as needed, release exactly the observed hold:

```sh
agent-inbox notification hold resolve --request-id resolve-001 --inbox coordinator --attempt-id NOTICE_ID --route-revision HOLD_REVISION --expected-revision CURRENT_ROUTE_REVISION
```

Use the held `attemptId` and `routeRevision`, plus the route's current `revision`. Those revisions can differ after route edits. All selectors are mandatory, and the command also accepts complete JSON through `--input`. Stale resolutions fail without changing the current route. Retain the same request for response recovery. Configuration, enablement, explicit retry, and policy changes do not release a hold.

Resolution only permits ordinary current-state evaluation. It preserves focus, suppression, pacing, failure cooldowns, and uncertain attempt evidence. It neither marks messages read nor confirms submission. Another notice can include newer messages, so reusing the old notice ID as an external deduplication key is not a substitute for reconciliation. Successful submissions still follow the ordinary repeated-notice policy.
