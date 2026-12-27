# Agent usage

Use explicit instances, caller-known identities, and separate retrieval and read operations. `agent-mail --help` lists every command. `agent-mail schema get` publishes machine-readable request, result, notification, and storage schemas. All examples assume an installed `agent-mail` executable and a deliberately selected instance.

## Select your context

Select an absolute manifest with `--instance`, `AGENT_MAIL_INSTANCE`, or an explicitly selected client JSON configuration. No command searches parent directories for an instance. Select the default mailbox separately with `--mailbox`, `AGENT_MAIL_MAILBOX`, or `defaultMailboxId` in that configuration.

```json
{
  "version": 1,
  "instanceManifestFilePath": "/absolute/path/to/instance.json",
  "defaultMailboxId": "researcher",
  "format": "json",
  "deadlineMs": 30000
}
```

```sh
agent-mail context resolve --config /absolute/path/to/client.json
agent-mail mailbox get --instance /absolute/path/to/instance.json --mailbox researcher
```

For each field the order is explicit selector, its environment variable, selected configuration, then default. Environment names are `AGENT_MAIL_INSTANCE`, `AGENT_MAIL_MAILBOX`, `AGENT_MAIL_CONFIG`, `AGENT_MAIL_FORMAT`, and `AGENT_MAIL_DEADLINE_MS`. Invalid selected values fail rather than falling back. There is no implicit instance or mailbox default. Set each agent's mailbox deliberately when creating its environment. Child processes otherwise follow the environment inheritance chosen by their caller.

`context resolve` is read-only. It reports selected values, their origins, diagnostics, and `valid`. Ordinary deadlines default to 30000 ms and allow 100-300000. `engine step` defaults to 60000 ms and allows 100-600000. `engine run` and `transport serve` have no bounded client deadline and reject an explicit deadline flag.

## Prepare identity and input

Generate an ID before dispatch when you don't have a suitable stable ID:

```sh
agent-mail id generate
```

Supply a caller-known mailbox ID to create, a message ID to send, and a request ID for every persistent control mutation. Retain the exact input with that identity until its outcome is settled. Reuse the identity only to recover that same intent. Do not manufacture a fresh ID after a timeout, as that can create a duplicate operation.

Every command accepts its complete operation input as JSON through an absolute file or stdin. The following examples use a fresh `example-team` instance with existing mailboxes `researcher`, `coordinator`, and `reviewer`. Save the payload as `send.json`. Both commands submit the same intent.

```sh
agent-mail send --input @/absolute/path/to/send.json
agent-mail send --input - < /absolute/path/to/send.json
agent-mail schema get --operation sendMessage
```

```json
{
  "messageId": "update-001",
  "recipientAddresses": [
    {"instanceId": "example-team", "mailboxId": "coordinator"},
    {"instanceId": "example-team", "mailboxId": "reviewer"}
  ],
  "senderMailboxId": "researcher",
  "body": {"subject": "Comparison ready", "references": ["report.md"]}
}
```

Do not mix JSON input with operation-specific flags. Context, output, and traversal flags may accompany JSON. If JSON supplies a mailbox, an explicit `--mailbox` must agree. An explicit JSON mailbox takes precedence over an ambient default. Commands with fixed fields reject contradictions, such as `inbox mark-read` with JSON `readState:"unread"`.

Both convenience sends and complete JSON input use the selected default mailbox when the sender is omitted. Override it with `--from` or JSON `senderMailboxId`. A sender is required and must exist in the originating instance. An explicit null sender is invalid. Recipients are always explicit. Use `--to mailbox` for a local destination or `--to instance/mailbox` for a qualified destination. Repeat the flag for multiple recipients. In JSON, use a qualified `recipientAddresses` array and optional `replyAddress` even for local destinations.

Text is opaque. Use exactly one body flag: `--text`, `--text-file`, `--body-json`, or `--body-file`. File flags accept `-` for stdin. Text files retain trailing newlines. JSON body files preserve value semantics and reject duplicate keys, invalid Unicode, and unsupported numbers. Encode precision-sensitive numbers as strings. The CLI never evaluates message text or shell syntax.

## Retrieve and manage messages

```sh
agent-mail mailbox list
agent-mail inbox list --mailbox coordinator --read-state unread
agent-mail inbox get --mailbox coordinator --message-id update-001
agent-mail inbox reply-route --mailbox coordinator --message-id update-001
agent-mail inbox mark-read --request-id read-001 --mailbox coordinator --message-id update-001
agent-mail inbox archive --request-id archive-001 --mailbox coordinator --message-id update-001
agent-mail inbox restore --request-id restore-001 --mailbox coordinator --message-id update-001
agent-mail inbox mark-unread --request-id unread-001 --mailbox coordinator --message-id update-001
```

Add `--origin-instance` for a message originating in another instance. Selected commands otherwise address the local origin. `inbox list` without that filter includes all origins. Repeat `--message-id` to select multiple items for atomic mutations. Conditional revisions and other advanced fields use `--input`.

Listing returns metadata without bodies or previews, in acceptance order. Getting a body does not change read state, placement, or notification progress. Mark read explicitly when that declaration is appropriate. Read does not mean comprehension or completed work. Archive preserves read state and controls. Restore preserves them too. To permanently remove the recipient copy from public retrieval, use `agent-mail inbox delete --request-id delete-001 --mailbox coordinator --message-id update-001` after finishing the examples. Send retry records prevent an old retry from restoring a deleted copy.

Follow `nextCursor` until null, including when a filtered page is empty. A cursor captures an upper acceptance position and binds context, filters, and page size. Omitted continuation filters inherit it. Explicit mismatches fail. A new scan is needed for later arrivals or an older item restored behind your scan.

### Traverse multiple pages

Use `--pages <count|all>` on `mailbox list`, `inbox list`, `notification attempts`, or `outbox list` to follow cursors through the core SDK helper:

```sh
agent-mail inbox list --mailbox coordinator --read-state unread --limit 100 --pages all
agent-mail notification attempts --mailbox coordinator --message-id update-001 --pages 10
agent-mail inbox list --pages 3 --input @/absolute/path/to/list.json
```

JSON mode emits one existing result envelope per line, including empty pages. Text mode renders each page separately. Check every envelope's `ok` field. A failed read is emitted once and exits with the ordinary error status. Output is streamed without collecting the scan in memory, and output failure stops further page requests.

`--pages` accepts a positive safe integer or the literal `all`. A count limits candidate pages, including empty pages. `--pages all` continues until the cursor is exhausted or a read fails. Reaching the cap is a successful bounded traversal, but a non-null final `nextCursor` means the scan is incomplete. Resume with `--cursor` and the same command/context. Only a successful page with `nextCursor: null` establishes completion of that scan. An empty items array or exit status zero alone does not.

Without `--pages`, each invocation still returns one page. `--limit` remains the per-page candidate limit and `--deadline-ms` applies separately to each read. Traversal has no separate overall time limit. Use `--pages all` to traverse the captured bound, or stop the process when enough results have been received. Later arrivals require a new scan, and changing filters remain live at each page's observation point.

Reply-route resolution does not send, mark read, or reply to all recipients. Prepare a new send with a new ID to the returned qualified address and preserve its original message reference. Use `--reply-to instance/mailbox` to set a qualified reply destination and `--in-reply-to-origin` with `--in-reply-to` when referring to another origin.

## Control notifications independently

Use the delivered, unread message from the previous section. Run these commands before deleting it.

```sh
agent-mail notification mute --request-id quiet-001 --scope messages --mailbox coordinator --message-id update-001
agent-mail notification snooze --request-id later-001 --scope mailbox --mailbox coordinator --until 2030-01-01T12:00:00.000Z
agent-mail notification resume --request-id resume-001 --scope mailbox --mailbox coordinator
agent-mail focus enable --request-id focus-001 --mailbox coordinator --allow-bypass true
agent-mail focus disable --request-id focus-002 --mailbox coordinator
agent-mail notification status --mailbox coordinator --message-id update-001
agent-mail notification resume --request-id resume-002 --scope messages --mailbox coordinator --message-id update-001
```

Choose a future `--until`. A snooze ends at that absolute instant. A mute lasts until explicitly replaced. The mute, snooze, and resume commands require an explicit `--mailbox` when using flags. Use `--scope messages` with one or more `--message-id` values for a specific selection. Use `--scope mailbox` for current and future arrivals. Resuming the mailbox leaves individually muted messages muted. The final command resumes the selected message too. Neither scope requires fetching a body.

These controls affect **notifications only**. Messages still arrive, stay visible, and keep their placement and read state. A `--quiet` send starts with notifications muted for each recipient copy. You cannot combine `--quiet` with `--bypass-focus`.

Focus is a separate on/off setting for each mailbox. Enabling it holds ordinary notices. Omitting `--allow-bypass` preserves the existing choice. Sending with `--bypass-focus` can pass the focus gate only when that mailbox allows it. Mutes, snoozes, disabled routes, blocks, and cooldowns still apply. Focus and all these settings persist across restarts.

## Select the delivery host

Use `notification route configure --input` for all three actions. Choose a command for a local executable, [HTTP](notification-http.md) for an outbound POST, or a [handler](api.md#register-a-notification-handler) for trusted application code. The engine needs no inbound listener for any of them.

```sh
agent-mail mailbox create --mailbox-id builds
agent-mail notification route configure --input - <<'JSON'
{"requestId":"bind-builds","mailboxId":"builds","action":{"kind":"handler","name":"publish","input":{"channel":"builds"}}}
JSON
agent-mail notification route enable --mailbox builds --request-id enable-builds
agent-mail notification route get --mailbox builds
agent-mail notification status --mailbox builds
agent-mail engine status
```

The stock CLI runs commands and HTTP actions. Bind an HTTP bearer token at startup or step with `--credential-file builds=/absolute/builds.token` for a route with `credentialRef: "builds"`. Repeat the flag for other references. File paths and contents stay on that host. Only an embedding application registers handlers. If any route needs a handler, run that application as the exclusive owner. A CLI owner will skip the route and keep the lease.

Inspect `skippedRoutes` at startup, after a step, and in engine status. Match the owner epoch and route revision. A missing handler, credential provider, or inspection executable creates no attempt or block. Other routes and outbox sends continue. Switch to a capable host or repair the host configuration without clearing retry state or holds. A supplied but unreadable credential file can block a route. Fix the file and use `notification retry`.

## Configure command delivery and run the engine

Create a trusted command that reads one versioned notice JSON value from stdin and performs one bounded submission. It must not implement an unbounded retry loop. The engine supplies retry scheduling. A route input looks like this:

```json
{
  "requestId": "route-001",
  "mailboxId": "coordinator",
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
agent-mail notification route configure --input @/absolute/path/to/route.json
agent-mail notification route get --mailbox coordinator
agent-mail notification route enable --request-id enable-001 --mailbox coordinator
agent-mail engine step --max-attempts 1
agent-mail engine run
```

Routes begin disabled. Configuring or running an engine does not opt them in. Use Ctrl-C or SIGTERM to stop the foreground engine. Stopping it leaves messages and notification eligibility intact. A consumer may supervise the foreground command. This package doesn't install operating-system services.

The `started` event records successful lease acquisition. Check the final result even if startup succeeded. To see whether this owner has reconciled, run `agent-mail engine status`. Look for `running`, the same owner ID and epoch as the start event, and a `lastReconciliationOwnerEpoch` equal to that epoch. A different epoch means the timestamp belongs to an earlier owner. A null value means the owner of the last reconciliation is unknown. Reconciliation alone doesn't confirm delivery.

The action executes without an implicit shell using an executable, literal argument array, working directory, and inherited engine environment plus explicit overrides. The notice contains no message body. It provides the exact instance, mailbox, notice ID, coverage count, and an inspection command. The default inspection executable is this CLI's resolved real path. Override it using `--inspection-cli /absolute/executable` when necessary. Programmatic hosts supply `inspectionExecutableFilePath` to run commands. JSON input may omit that field to use the CLI default. An explicit contradictory override fails.

The generated inspection command selects exactly the messages covered by this attempt. Run the supplied executable with its literal argument array. For a mailbox named `coordinator`, the equivalent invocation has this form.

```sh
agent-mail inbox list --instance /absolute/path/to/instance.json --mailbox coordinator --notice-id NOTICE_ID --read-state unread --placement inbox
```

Current filters apply. Messages subsequently read, archived, or deleted may disappear. Use `--read-state any --placement any` in a separate inspection when you need retained members regardless of those fields. Unknown or pruned notice membership returns `NOTICE_UNAVAILABLE`. Report this error without automatically falling back. A separate unread scan can include quiet messages or later arrivals outside the notice.

Exit zero with empty stdout records submitted. Optional action stdout is exactly one object:

```json
{"version":1,"outcome":"temporaryFailure","code":"ENDPOINT_UNAVAILABLE","message":"Try again later."}
```

The other outcomes are `submitted`, [`busy`](#signal-capacity-after-a-busy-refusal), `uncertain`, and `blocked`. A nonzero exit cannot become submitted through its output. Timeout or signal termination after invocation is uncertain. Invalid executable/configuration is blocked. Malformed output falls back to process evidence with a bounded diagnostic. Logs belong on stderr. Neither success nor a structured result marks messages read.

The default schedules repeat pending notifications after nominal 30, 60, 120, then 120 seconds. Consecutive failures use nominal 5, 15, 30, 60, 120, then 300 seconds. Jitter is 80%-100%, selected once and persisted. The default minimum admission interval is five seconds. Inspect and configure settings through `instance get`, `instance configure --input`, and route configuration. Existing chosen deadlines survive changes and restarts.

```sh
agent-mail notification attempts --mailbox coordinator
agent-mail notification attempts --mailbox coordinator --message-id update-001
agent-mail engine status
agent-mail notification retry --request-id retry-001 --mailbox coordinator
agent-mail notification route disable --request-id disable-001 --mailbox coordinator
```

Use `notification attempts --message-id` to find attempts that included one message at admission. This reads retained history, including active attempts and attempts for messages subsequently read, archived, or deleted. It does not require the message to still exist. Results retain the normal attempt shape and admission order. `submitted` does not prove receiver confirmation or reading.

Follow `nextCursor` until null, including empty filtered pages. A continuation can omit `--message-id` and `--limit` to inherit them. Explicit values must agree with the cursor, and an unfiltered cursor cannot acquire a message selector midway. Later admissions require a new scan. `earliestRetainedPosition` and `historyTruncated` describe the whole mailbox history even when no matching attempts remain. Empty results do not establish that an older attempt never happened.

Repair blocked configuration before retrying. Retry requests preserve controls and an unexpired failure cooldown. A configured route is not proof an engine is running. Inspect the engine observation and gate reasons.

## Recover outcomes

Default CLI stdout is one result envelope for each bounded operation. `--pages` streams page envelopes, and `engine run` and `transport serve` write started and stopped envelopes. Check `version` (currently 2), `ok`, and structured data/error fields. Unknown optional output fields can be ignored. Diagnostics stay on stderr.

| Exit | Interpretation |
| --- | --- |
| 0 | All send recipients accepted, or another operation succeeded |
| 2 | Invalid input/configuration, missing resource, or a definite refusal |
| 3 | Send with terminal accepted/rejected destinations |
| 4 | Unresolved or uncertain outcome |
| 5 | Operational failure known to prevent new effects |

For sends, inspect every recipient outcome. Accepted and rejected outcomes are terminal. A send records its full request in the outbox before dispatch. Only acceptance by every recipient produces exit zero. Retry the exact send only to recover that same intent. The engine advances unresolved work. `send status` looks up the send at its origin without a mailbox or another delivery attempt. A missing send status does not prove another in-flight call cannot commit. A lost stdout response does not undo a commit.

```sh
agent-mail send status --message-id update-001
agent-mail mutation status --request-id read-001
```

A replayed mutation receipt describes the original result. Use get/list/status to inspect current state. Replaying an older control cannot undo a newer control. If a revision conflict was recorded, retrying that ID returns the same conflict. A deliberate edit after inspecting current state needs a new request ID.

Storage accepts messages without a running engine. Notification side effects cannot be made exactly once: a command can submit and lose its result, and a recovered retry can submit again. Route integration must document endpoint binding, busy input, draft safety, activation, and interruption capabilities before claiming them. Local notice paths need explicit translation when forwarding to another host.

## Inspect and control the outbox

The sender's outbox includes completed sends. Use `outbox list --outcome unresolved` to find sends awaiting confirmation from one or more recipients. A remote send can be durably recorded while returning exit 4 because its recipient is unavailable or its peer is not configured.

```sh
agent-mail send --from researcher --message-id remote-001 --to review-host/reviewer --text 'Review ready'
agent-mail send status --message-id remote-001
agent-mail outbox list --mailbox researcher --dispatch-state blocked --pages all
agent-mail outbox list --mailbox researcher --destination review-host/reviewer --outcome unresolved
agent-mail outbox get --mailbox researcher --message-id remote-001
agent-mail outbox cancel --mailbox researcher --message-id remote-001 --request-id cancel-001
agent-mail outbox prune --mailbox researcher --message-id remote-001 --request-id prune-001
```

Lists omit bodies. `outbox get` reports full retained content with `contentAvailable`. A pruned body is null. Use `--expected-revision` for a conditional cancel/prune after inspecting metadata. Queries and status checks do not trigger dispatch. Cancel stops new dispatch but cannot recall a recipient copy or prove an already in-flight attempt failed. Its unresolved acceptance can remain uncertain until reconciliation. Prune refuses while content is still required for delivery or reconciliation. Cancelled work may be pruned while acceptance remains unresolved. Subsequent reconciliation queries receipts without the body. Pruning keeps the minimal identity and outcome evidence needed to prevent resurrection, and does not delete independent recipient copies.

For example, if the sender loses the acceptance response, keep `remote-001` and its exact input. The engine can reconcile the original delivery after restart. If one recipient accepted and another remains unresolved, inspect both. Neither a nonzero command exit nor cancellation erases the accepted copy. If the send process exits after the outbox commit but before dispatch, the next engine process resumes responsibility without needing the original producer.

## Run cross-instance delivery

This example connects two independent instances on one machine. Select `research-host` with mailbox `researcher` in the sender's shell and `review-host` with mailbox `reviewer` in the recipient's shell. Each shell needs its own `AGENT_MAIL_INSTANCE`. Generate a shared bearer secret for this pair and keep the same value in the two private credential files.

On `review-host`, run `agent-mail instance get` and securely provide its `instanceId` and `recoveryGeneration` to the sender. On `research-host`, put those values in `/absolute/path/to/peer.json`. The URL tells the sender where to connect. The pinned identity and generation specify which instance may accept the message.

```json
{
  "requestId": "peer-001",
  "instanceId": "review-host",
  "recoveryGeneration": "generation-from-trusted-destination-setup",
  "endpointUrl": "http://127.0.0.1:8080",
  "credentialFilePath": "/absolute/private/review-host.credential"
}
```

```sh
agent-mail peer configure --input @/absolute/path/to/peer.json
agent-mail peer get --peer-instance review-host
```

On `review-host`, save the server configuration as `/absolute/path/to/server.json` and start the listener.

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
agent-mail transport serve --input @/absolute/path/to/server.json
```

Literal loopback HTTP supports local testing. Other bind addresses require a `tls` object containing absolute `keyFilePath` and `certificateFilePath`. Supply a secret of 32-4096 printable ASCII characters without spaces through each private credential file, never inline token arguments. Surrounding whitespace is trimmed. The server loads inbound credentials at startup, so restart it after rotating those files. Outbound requests read their configured credential file for each request. HTTPS verifies certificates and hostnames. When using a private CA, configure `NODE_EXTRA_CA_CERTS` in the sender process before starting it. The transport authenticates the configured origin and checks the destination. Endpoint changes preserve message identity. A changed destination recovery generation blocks automatic replay instead of silently accepting the new history.

On `research-host`, send a new message and advance the outbox. If the engine is already running, omit the step.

```sh
agent-mail send --from researcher --to review-host/reviewer --message-id peer-001-message --text 'Ready for review.'
agent-mail engine step
agent-mail send status --message-id peer-001-message
```

Use `agent-mail engine run` for continuous delivery. A single step can return before the next scheduled retry. The recipient's transport server accepts incoming delivery. Its own engine manages notifications. Muting or disabling notifications leaves outbox delivery running. A supervisor can restart the foreground processes, which stop on SIGINT/SIGTERM. The package installs no service and performs no agent activation.

Once the recipient accepts the message, inspect it on `review-host` using the origin instance ID.

```sh
agent-mail inbox get --mailbox reviewer --origin-instance research-host --message-id peer-001-message
agent-mail inbox mark-read --mailbox reviewer --origin-instance research-host --message-id peer-001-message --request-id read-remote-001
agent-mail notification attempts --mailbox reviewer --origin-instance research-host --message-id peer-001-message --pages all
```

Receiver deletion does not erase acceptance evidence. Reconciliation of an old retry must not create a replacement recipient copy. Notifications can still repeat after uncertain command submission or according to the configured reminder schedule. Acceptance of a message and submission of a notification are separate facts.

## Restore an Agent Mail backup

Stop all processes using the backup and select unused absolute target paths outside its directory. Save the following as `/absolute/path/to/restore-copy.json`.

```json
{
  "sourceManifestFilePath": "/absolute/source/instance.json",
  "targetManifestFilePath": "/absolute/restored/instance.json",
  "targetDatabaseFilePath": "/absolute/restored/data.sqlite"
}
```

```sh
agent-mail instance restore --input @/absolute/path/to/restore-copy.json
```

`instance restore` reads an Agent Mail backup directly from its manifest and creates a separate copy. No `--instance` is required. See [backup and recovery](storage.md#restore-discontinuity).

Restoration rotates the recovery generation and quarantines unresolved outbox work. The restored copy also refuses new outbox commitments and new incoming acceptances. No command clears quarantine. Use the copy for inspection and external reconciliation. Do not treat peer reconfiguration or a new message ID as a recovery shortcut. Reconcile uncertain responsibilities before deliberately creating new work. The system does not claim to detect an undeclared rollback or reconstruct evidence lost from every retained copy.

Result envelopes use version 2 and storage uses schema 1. Manifests and client configurations remain version 1. The peer protocol uses version 2. Notices use version 1. Inspect `version` and `schema get` for the exact supported surfaces before writing an adapter.

## Signal capacity after a busy refusal

When your queue is full or a required live consumer is absent and you know you submitted nothing, save the notice's `mailboxId` and `noticeId`. A handler can return the following result directly. An HTTP receiver must also include the matching `noticeId` and respond with HTTP 200. A command writes this result to stdout and exits nonzero.

```json
{"version":1,"outcome":"busy"}
```

When capacity returns, supply that notice ID as the attempt ID. Keep the same request ID if you lose the response or receive `NOTIFICATION_ATTEMPT_PENDING` before settlement.

```sh
agent-mail notification ready --mailbox coordinator --attempt-id NOTICE_ID --request-id ready-001
```

The engine can check current work once before the fallback deadline. It still honors pacing, recovery, focus, holds, and current unread membership. Even an empty check spends the signal. Inspect `notification status` for `route.readiness`, `nextEvaluationAt`, and `retryNotBefore`. A readiness conflict means there is no matching window to signal. Never substitute the ID of another refusal. Without a signal, ordinary retries continue.

## Deduplicate retries at a receiver

For a receiver that can record idempotency keys, set `"includeEffectId": true` in the JSON passed to `notification route configure --input`. Repeat the option when reconfiguring the route. The default is off. Use a single build for every writer and engine. If your receiver requires a key, refuse unkeyed notices before submitting work.

Use `(instanceId, mailboxId, effectId)` as the key for one batch. Atomically record the key with the receiver's enqueue operation. If the same key is already committed, return `submitted` without enqueueing again. Each retry has a new `noticeId`. Only command notices include a refreshed `inspectionCommand`. Keep the latest cue if the receiver needs to inspect membership later, as older attempt history can expire.

Consecutive equivalent retries can share a key indefinitely, including after an engine restart. A receiver with a fixed retention window only protects retries within that window. A later reminder or changed batch gets a fresh key. For example, if B joins A on retry, the receiver can see A again. See the [batch identity rules](spec/specification.md#optional-batch-effect-ids). Use the hold policy when a changed batch also requires reconciliation.

## Pause notifications after an uncertain effect

For a receiver that appends to a queue or otherwise needs external reconciliation after uncertainty, include `"uncertainOutcomePolicy": "hold"` in route configuration JSON. Omitting it selects the existing automatic retry policy. An uncertain action outcome or recovered interrupted attempt then holds the whole route, including notifications for newer messages. Message acceptance and direct retrieval continue.

Pausing and resuming a route cannot bypass a hold, even if the pause happens before the engine records the outcome. Timing edits also preserve that protection. Policy changes apply to future attempts. Replacing an action while it runs prevents that attempt from creating a hold on the replacement. Once a hold exists, only explicit resolution releases it.

Inspect `notification route get` or `notification status`. After checking the external effect and adjusting message state or controls as needed, release exactly the observed hold:

```sh
agent-mail notification hold resolve --request-id resolve-001 --mailbox coordinator --attempt-id NOTICE_ID --route-revision HOLD_REVISION --expected-revision CURRENT_ROUTE_REVISION
```

Use the held `attemptId` and `routeRevision`, plus the route's current `revision`. Those revisions can differ after route edits. All selectors are mandatory, and the command also accepts complete JSON through `--input`. Stale resolutions fail without changing the current route. Retain the same request for response recovery. Configuration, enablement, explicit retry, and policy changes do not release a hold.

Resolution only permits ordinary current-state evaluation. It preserves focus, mute, pacing, failure cooldowns, and uncertain attempt evidence. It neither marks messages read nor confirms submission. Another notice can include newer messages, so reusing the old notice ID as an external deduplication key is not a substitute for reconciliation. Successful submissions still follow the ordinary repeated-notice policy.
