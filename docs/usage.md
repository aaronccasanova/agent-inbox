# Agent usage

Use explicit instances, caller-known identities, and separate retrieval and read operations. `agent-inbox --help` lists every command. `agent-inbox schema get` publishes machine-readable request, result, and storage schemas. All examples assume an installed `agent-inbox` executable and a deliberately selected instance.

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

`context resolve` is read-only. It reports selected values, their origins, diagnostics, and `valid`. Ordinary deadlines default to 30000 ms and allow 100-300000. `engine step` defaults to 60000 ms and allows 100-600000. `engine run` has no bounded client deadline and rejects an explicit deadline flag.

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

Convenience sends resolve their default sender from the selected inbox, unless `--from` or `--no-sender` is supplied. Complete JSON input never inserts that sender default. Omitted or null JSON sender means no sender. Recipients are always explicit.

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

`message mark` and `message place` are canonical commands accepting `--read-state` and `--placement`. Their aliases set the same fields. Repeat `--message-id` to select multiple items for atomic mutations. Conditional revisions and other advanced fields use `--input`.

Listing returns metadata without bodies or previews, in acceptance order. Getting a body does not change read state, placement, or notification progress. Mark read explicitly when that declaration is appropriate. Read does not mean comprehension or completed work. Archive preserves read state and controls. Restore preserves them too. Delete permanently removes that recipient copy from public retrieval. Send retry records prevent an old retry from restoring a deleted copy.

Follow `nextCursor` until null, including when a filtered page is empty. A cursor captures an upper acceptance position and binds context, filters, and page size. Omitted continuation filters inherit it. Explicit mismatches fail. A new scan is needed for later arrivals or an older item restored behind your scan.

### Traverse multiple pages

Use `--pages <count|all>` on `inbox list`, `message list`, or `notification attempts` to follow cursors through the core SDK helper:

```sh
agent-inbox message list --inbox coordinator --read-state unread --limit 100 --pages all
agent-inbox notification attempts --inbox coordinator --message-id update-001 --pages 10
agent-inbox message list --pages 3 --input @/absolute/path/to/list.json
```

JSON mode emits one existing result envelope per line, including empty pages. Text mode renders each page separately. Check every envelope's `ok` field. A failed read is emitted once and exits with the ordinary error status. Output is streamed without collecting the scan in memory, and output failure stops further page requests.

`--pages` accepts a positive safe integer or the literal `all`. A count limits candidate pages, including empty pages. `--pages all` continues until the cursor is exhausted or a read fails. Reaching the cap is a successful bounded traversal, but a non-null final `nextCursor` means the scan is incomplete. Resume with `--cursor` and the same command/context. Only a successful page with `nextCursor: null` establishes completion of that scan. An empty items array or exit status zero alone does not.

Without `--pages`, each invocation still returns one page. `--limit` remains the per-page candidate limit and `--deadline-ms` applies separately to each read. Traversal has no separate overall time limit. Use `--pages all` to traverse the captured bound, or stop the process when enough results have been received. Later arrivals require a new scan, and changing filters remain live at each page's observation point.

Reply-route resolution does not send, mark read, or reply to all recipients. Prepare a new send with a new ID to the returned inbox and preserve the returned `inReplyToMessageId`.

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

The action executes without an implicit shell using an executable, literal argument array, working directory, and inherited engine environment plus explicit overrides. The notice contains no message body. It provides the exact instance, inbox, notice ID, coverage count, and an inspection command. The default inspection executable is this CLI's resolved real path. Override it using `--inspection-cli /absolute/executable` when necessary. Programmatic engines require `inspectionExecutableFilePath` explicitly. JSON input may omit that field to use the CLI default. An explicit contradictory override fails.

A notice inspection command selects exact admission members with `message list --notice-id`, rather than the entire unread backlog. Current filters apply: messages subsequently read, archived, or deleted may disappear. Use `--read-state any --placement any` in a separate inspection when you need retained members regardless of those fields. Unknown or pruned notice membership returns `NOTICE_UNAVAILABLE`. Start a deliberate general inbox scan without a notice selector if desired. The CLI never broadens the scope automatically.

Exit zero with empty stdout records submitted. Optional action stdout is exactly one object:

```json
{"version":1,"outcome":"temporaryFailure","code":"ENDPOINT_UNAVAILABLE","message":"Try again later."}
```

The other outcomes are `submitted`, `uncertain`, and `blocked`. A nonzero exit cannot become submitted through its output. Timeout or signal termination after invocation is uncertain. Invalid executable/configuration is blocked. Malformed output falls back to process evidence with a bounded diagnostic. Logs belong on stderr. Neither success nor a structured result marks messages read.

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

Default CLI stdout is one result envelope for each bounded operation. `--pages` streams page envelopes, and `engine run` writes started and stopped envelopes. Check `version`, `ok`, and structured data/error fields. Unknown optional output fields can be ignored. Diagnostics stay on stderr.

| Exit | Interpretation |
| --- | --- |
| 0 | Success, or a read-only observation of blocked/waiting state |
| 2 | Invalid input/configuration, missing resource, or a definite refusal |
| 3 | Send with mixed terminal accepted/rejected destinations |
| 4 | Unresolved or uncertain outcome |
| 5 | Operational failure known to prevent new effects |

For sends, inspect every recipient outcome. Accepted and rejected outcomes are terminal. Retry the exact send only to recover observations or progress unresolved recipients. A missing send status does not prove another in-flight call cannot commit. A lost stdout response does not undo a commit.

```sh
agent-inbox message status --message-id update-001
agent-inbox mutation status --request-id read-001
```

A replayed mutation receipt is a historical result, not current state. Use get/list/status to inspect current state. Replaying an older control cannot undo a newer control. If a revision conflict was recorded, retrying that ID returns the same conflict. A deliberate edit after inspecting current state needs a new request ID.

Storage accepts messages without a running engine. Notification side effects cannot be made exactly once: a command can submit and lose its result, and a recovered retry can submit again. Route integration must document endpoint binding, busy input, draft safety, activation, and interruption capabilities before claiming them. Local notice paths need explicit translation when forwarding to another host.
