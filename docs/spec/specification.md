# Agent Inbox specification

Specification revision 9, revised December 23, 2026. API major 2 retains the ordinary send contract. Persistent schema 4 fences engines that cannot interpret all three delivery actions. Use [offline migration](../storage.md#offline-migration-to-schema-4) for intact schema 1 or 3 data. Schema 2 remains unsupported. This document specifies required behavior, not completed validation. The [durable outgoing communication contract](outbox.md) is normative and defines complete sender recovery, history, transport, capacity, migration, and restoration.

Revisions 1-4 established recipient lifecycle, notification controls, exact notice membership, message-filtered attempt history, and lazy page traversal. Those controls remain except for the qualified identities and explicit changes below.

Agent Inbox provides durable, addressed messages between agents and other producers, an explicit inbox lifecycle, and a notification engine that helps recipients notice waiting communication. Applications decide how participants are organized and what they do with messages. Humans and agents use the same controls to manage notifications and protect active interactions.

**The core library, durable persistence, complete CLI, outgoing recovery worker, and notification engine are required deliverables. Using notifications is optional for consumers.** Inbox operations work without a running notification engine, harness plugin, or receipt protocol.

This specification consists of four normative documents:

1. This behavioral contract, including state, scheduling, reliability, configuration, and boundaries.
2. [CLI and API contract](interface.md), including request and result schemas, operations, errors, and command mappings.
3. [Acceptance criteria](acceptance.md), including required failure and concurrency tests.
4. [Durable outgoing communication](outbox.md), including sender history, delivery, transport, capacity, and safe data adoption.

## 1. Authority and requirement levels

MUST and MUST NOT identify conformance requirements. SHOULD identifies a recommendation whose exception requires a documented reason and consequences. MAY identifies optional behavior. These words express this specification's requirements without claiming compatibility with another messaging protocol.

The accepted product decisions are durable inboxes, complete CLI access, required engine delivery, optional notification use, independent inbox and notification controls, scoped addressing, explicit multi-recipient sends, safe retries, ordinary replies, and focus with optional explicit bypass. Those decisions govern this specification.

Concrete operation names, payload fields, ID syntax, ordering and pagination rules, initial notification policy, concurrency rules, limits, and numerical timing values are **engineering defaults selected under delegated design authority**. They are normative for this draft, not claims that the user independently chose each detail. Numerical defaults are tunable starting values and require measurement during implementation. An implementation must not silently substitute different behavior for an accepted product decision.

The chronological design record preserves provenance and superseded proposals. It is not an additional set of implementation requirements. This clean specification replaces competing historical descriptions for implementation planning. Changes to the specification require a recorded version and migration consequences when persisted data or public behavior changes.

## 2. Required delivery scope

The implementation MUST provide:

- A reusable core library implementing the public operations in the interface contract.
- At least one shipped durable local persistence implementation. Other storage implementations may follow, and every implementation advertised as conforming must satisfy the same behavioral guarantees.
- A CLI exposing all public operations, including configuration, inspection, message management, notification controls, and engine execution. Registration of in-process code belongs to the embedding host.
- An outgoing delivery worker with retained complete requests, independent outcomes, and recovery after caller exit.
- A notification engine with recoverable work, event and timer evaluation, pacing, retries, backoff, coalescing, focus, and restart recovery.
- Per-route command, outbound HTTP, and registered in-process actions sharing one admission and settlement contract.
- Machine-readable results, inspectable effective settings and failures, public schemas, command help, and usage instructions sufficient for an agent to participate through ordinary commands.
- The conformance tests described in the acceptance document, including engine tests with controlled delivery actions.

There is no requirement to ship every possible backend or a live harness integration. Library language, database, package layout, state-machine framework, and service manager are implementation choices. The CLI must support foreground engine execution. Embedding and background supervision may be added without changing this contract. No operating-system service installation is implied.

The engine is application behavior, not the language runtime. An instance is a durable messaging scope, not a process. A consumer can run multiple independent instances or deliberately share one. A single engine process may serve an instance without becoming the owner of its message data or participant identities.

## 3. Vocabulary and boundaries

| Term | Meaning |
| --- | --- |
| Instance | A configured durable scope in which inbox IDs and message IDs resolve. |
| Inbox | A stable address and retained collection of recipient items, including archived items accessible through explicit filters. |
| Message | One immutable logical communication with a message ID, body, and envelope. |
| Recipient item | One accepted copy of a message in a particular inbox, with independent read, placement, and notification state. Identified by recipient inbox plus origin instance and message ID. |
| Sender | Existing originating inbox that owns outgoing history. This declaration is not authenticated authorship. |
| Outbox | Retained sender requests and known outcomes, including completed history. |
| Reply destination | Optional return inbox. It falls back to the sender when absent. |
| Acceptance | Durable recording and availability of a recipient item. This is the meaning of an accepted send result. |
| Read | A persisted declaration set through an explicit operation. It is not proof of comprehension or completed work. |
| Notification | A compact signal that eligible unread communication is available, including a usable retrieval cue. |
| Route | The optional notification binding for one inbox, including its delivery action and configuration revision. |
| Engine | The component evaluating notification work, admitting attempts, and recovering their scheduling state. |
| Attempt | One bounded invocation of a delivery action, associated with a specific route revision and covered work. |
| Submitted | The action reported completion of its submission operation. It does not prove presentation, reading, or durable harness receipt. |
| Eligibility | Whether current item state, controls, and focus permit notification work. Scheduling can delay eligible work. |
| Postpone | Defer notifications at a selected scope until an absolute instant. |
| Suppress | Prevent notifications at a selected scope until an explicit control change. |
| Resume | Set the selected notification scope to active. Other restrictions remain. |
| Focus | An inbox-level gate on engine notification admission, with bypass allowed or blocked. |
| Focus bypass | Sender-selected notification intent that can pass the focus gate only when that recipient permits it. |
| Activation | Starting recipient execution through an integration that supports it. |
| Interruption | Introducing input or redirecting ongoing execution through an integration that supports it. |

No public message acknowledgment state or operation exists. A conversational acknowledgment is an ordinary reply. Notification evidence, send acceptance, read state, and message handling remain separate.

The engine does not infer whether the recipient is idle, busy, online, or human-focused from incidental terminal state. Consumers supply a delivery action and set focus explicitly. Queuing, steering, activation, draft protection, and cancellation are integration capabilities, not universal guarantees.

The engine MUST enforce each inbox's focus and other gates on its own notification admissions. That does not make it an endpoint-wide input gate. If multiple inboxes target one terminal or session, focusing one inbox does not focus the others. Consumers coordinate those inboxes or apply their own endpoint policy when they need broader protection. Direct input and other systems remain outside this engine's enforcement boundary. The engine does not infer shared endpoints from similar commands.

## 4. Instance, addressing, and access

### 4.1 Stable identity

An inbox MUST be explicitly created before it can accept messages. Creation uses a caller-known ID so a lost response can be recovered by repeating the same creation. Opening, lookup, sending, or selecting an unknown instance/inbox MUST NOT silently create it or fall back to another scope.

IDs are opaque, case-sensitive ASCII tokens matching `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`. Generated IDs use UUIDv4 text. Caller-selected IDs are allowed. The system MUST NOT infer ancestry, role, presence, or routing from their spelling. Instance, inbox, message, and control-request IDs have separate namespaces. An originating instance and message ID identify one immutable intent. Qualified references distinguish equal IDs from different origins.

Inbox IDs are never automatically recycled. The current contract has no inbox deletion, expiry, ownership transfer, or succession operation. An offline process does not invalidate its inbox. Reconnecting to the same instance and inbox recovers retained data and settings, without asserting that the same model context survives.

### 4.2 Inventory and recipients

Basic inbox lookup and bounded listing MUST be available. They describe registered inboxes, not active agents or a permission directory. Consumers distribute IDs through instructions, configuration, metadata, or their own indexes. They may send directly to a known ID without listing first.

A send supplies a fixed, nonempty set of qualified recipient addresses. Duplicate addresses normalize to one destination. The same inbox ID on different instances identifies distinct destinations. Each recipient has independent acceptance, read status, placement, controls, and deletion. A later participant does not receive an earlier send merely by joining the instance. An announcement can compose inbox listing with an explicit send to that captured set. No named group, membership subscription, or broadcast-to-future-participants primitive is required.

### 4.3 Cooperative trust

The current contract assumes trusted callers with access to an instance. It does not enforce an organizational communication graph or bind inbox commands to particular terminals. Any caller with instance access can use the public inspection and mutation capabilities. Applications can impose narrower conventions or protect access outside this interface.

Sender and reply declarations are data, not credentials. An inbox ID or environment variable conveys no authentication. There is no separate sender-visible read receipt feed, although trusted callers may inspect ordinary item state. Route commands execute with engine process privileges and MUST be configured deliberately by trusted callers. Message bodies MUST NOT be evaluated as commands or interpolated into configured shell code.

The initial local package MUST default to private owner access to its durable files, with explicit sharing left to the operator. It MUST NOT expose an unauthenticated public listener. The authenticated independent-instance HTTP transport follows the separate outbox contract. Hosted shared storage and hostile multi-tenant isolation are not shipped guarantees. This does not prevent different local harnesses using one instance.

## 5. Message and send contract

### 5.1 Immutable envelope

A send consists of a caller-known `messageId`, unique normalized qualified recipient addresses (or local `recipientInboxIds` shorthand), `body`, an existing `senderInboxId` selected explicitly or from context, optional qualified reply and correlation references, and notification intent: `quiet` and `bypassFocus`, both false by default.

The body is opaque JSON-compatible application data. A plain text message is a JSON string. The core does not interpret instructions, infer tasks, or execute attachments. Body array order and Unicode string content MUST remain unchanged. Binary attachment storage, tags, search, and custom routing headers are deferred.

Local shorthand MUST resolve to qualified addresses before commitment. The sender inbox MUST exist in the originating instance. A reply destination need not yet exist and uses ordinary validation when a new reply is sent. `inReplyToMessageId` is an opaque reference and does not require the original item to exist.

Quiet sending sets each new recipient item's notification mode to suppressed. It preserves ordinary visibility and unread state. Quiet plus focus bypass is invalid in this contract. Recipient controls can later change that suppression. Retrying the send MUST NOT reapply its initial state over an existing item.

### 5.2 Intent comparison

Resolve local shorthand, then normalize the recipient set to unique qualified addresses sorted by canonical address, materialize optional null fields and false boolean defaults, and canonicalize the intent using RFC 8785 JCS. Only these envelope normalization rules apply. Do not sort arrays inside the body or normalize Unicode strings. JSON parsing MUST reject duplicate object keys, invalid Unicode, non-finite values, and values outside the documented JCS number profile before lossy parsing can conceal them. Precision-sensitive application quantities SHOULD be encoded as strings.

Server timestamps, current recipient controls, ordering positions, adapter outcomes, and presentation hints are excluded from immutable intent. A cryptographic digest may replace retained canonical content for retry comparison after body deletion. The release MUST name its digest and collision assumption. SHA-256 is the initial profile. A fingerprint is not body recovery or anonymization.

The same ID with the same normalized intent means retry. The same ID with different intent MUST fail with `INTENT_CONFLICT` and produce no new effects. Identical content with a new ID is a new message. Canonical JSON numbers use binary64 value semantics: `1` and `1.0` are equal, and negative zero canonicalizes to zero. To prevent silent integer precision loss in the public JSON profile, integer-valued inputs outside -9007199254740991 through 9007199254740991 MUST be rejected and represented as strings instead. Finite non-integer numbers use JCS binary64 serialization. The parser must detect forbidden integer input before rounding conceals it.

### 5.3 Durable outcomes

| Per-recipient outcome | Contract |
| --- | --- |
| `accepted` | The item, its initial state, its inbox position, and durable outcome are committed. Eligible notification work is recoverable even if event signaling fails. |
| `rejected` | A definite terminal refusal for this send and recipient, with a reason. The implementation has fenced any earlier operation that could contradict it. |
| `unresolved` | No terminal outcome is established. Evidence distinguishes `notAccepted` (known temporary inability) from `unknown` (commit may have happened). |

Common malformed requests and new-commitment limit violations are rejected before any acceptance. Once a valid send begins, recipients are independent. Acceptance at one destination is not rolled back because another rejects or remains unresolved. There is no group-atomic delivery guarantee.

Accepted and rejected outcomes are terminal for that logical send. An inbox created after an unknown-destination rejection does not cause the old send to deliver later. A corrected or intentionally repeated delivery uses a new message ID, targeting only the intended destinations.

An accepted result describes historical acceptance. A recipient may since have read, archived, or deleted the item. Retrying MUST NOT recreate it, reset state, reorder it, or create new notification work. Minimal intent fingerprints, terminal outcomes, acceptance positions/timestamps, and deletion facts MUST persist independently of retained content, without automatic expiry within the retained instance.

Every send commits its complete request in the sender outbox before independently committed recipient effects. Agent Inbox then owns delivery progression under the durable outgoing contract. A bounded send call returns current acceptance outcomes. Exit zero requires every recipient to have accepted. A read-only status operation does not progress them. Absence of a status record while another call is in flight is not proof that no commitment or acceptance can occur.

### 5.4 Replies

A reply is a new send with a new message ID and, normally, `inReplyToMessageId` referencing the original. The ordinary return route is the qualified explicit reply address, otherwise the qualified sender address. Legacy messages may have neither, in which case automatic return-route resolution fails explicitly. A consumer can always choose explicit recipients instead.

The CLI/API MUST provide read-only reply-route resolution. Sending the resulting reply uses ordinary send semantics. It MUST NOT imply reply-all, mark read, archive, completion, or an expectation of response. Deletion of an original item does not remove later replies or other recipients' copies. Resolving a deleted original requires the consumer's retained envelope information or the explicitly retained sender outbox when accessible.

## 6. Recipient lifecycle and retrieval

Each accepted recipient item starts `readState=unread`, `placement=inbox`, and `notificationMode=active` unless the send is quiet. It has a committed acceptance position and a revision. Read state and placement are independent.

| Operation | New state | Other effects |
| --- | --- | --- |
| List or get | Unchanged | No implicit marking read or notification acknowledgment. |
| Mark read | `read` | Retains body and placement. Removes initial-policy eligibility. |
| Mark unread | `unread` | Retains body and placement. Reevaluate if this actually changes state. |
| Archive | `archived` | Preserves read state and controls. Removes initial-policy eligibility. |
| Restore | `inbox` | Preserves read state and controls. Reevaluate if unread. |
| Delete | Deleted, terminal | Removes recipient content from retrieval and cancels its notification work. Minimal retry metadata remains. |

Delete has no trash, undelete, or grace period. It affects only the selected recipient copies. The sender retains independent outgoing content until explicit outbox pruning. It does not promise secure erasure of storage media, backups, independent logs, other recipients' data, or previously fetched content. The public send-status and mutation-status interfaces MUST NOT expose deleted bodies. Retained messages have no automatic expiry. Storage pressure MUST fail visibly rather than silently evict content or acknowledge an uncommitted acceptance.

Crashes do not mark messages unread again. An agent can retrieve retained read messages after restart, but the system cannot restore its lost model context or infer which work it completed. Read remains a declared state, not a work tracker.

### 6.1 Ordering and pagination

Each inbox provides monotonically increasing, immutable committed acceptance positions. Concurrent acceptances receive some definite order. There is no global, causal, sender-clock, or processing-order guarantee. Read/archive/control updates never move an item.

List operations return metadata only, oldest first by acceptance position. Explicit filters select read state and placement. Default placement is inbox and default read filter is any. Each scan captures an upper acceptance position, and its opaque cursor binds instance, inbox, filters, page size, upper bound, and last scanned position. New arrivals above that bound appear in a new scan. State filtering is live at each page, so updates/deletions may change membership. An item restored behind the cursor may require a new scan. This is not a historical snapshot. Default page size and maximum page size are instance settings. A per-call limit can select a different size within the effective maximum.

An optional `noticeId` on message listing restricts candidates to the exact recipient items covered at that notice's admission. The cursor additionally binds that selector. The scan's upper bound is the maximum acceptance position in the captured coverage. Apply the ordinary read/placement filters to current retained metadata without reevaluating notification eligibility, due times, generation, or control revisions. Submission may already have advanced due times. Later arrivals never enter the captured membership. Read/archive/filter changes can change results, and deleted items are omitted. Inspecting a retained item from an older notice does not apply old attempt progress to a newer generation of that item.

Attempt history can be filtered by one qualified message identity within the selected inbox. An omitted origin selects the local origin. Match exact captured admission membership, independently of current message existence, read state, placement, controls, or work generation. Include retained active and settled attempts across route revisions. An unknown or deleted message ID does not cause a missing-message error. No retained matches yields an ordinary empty page, which does not establish that an older attempt never occurred. The message selector is bound to the cursor, inherited when omitted on continuation, and rejected with `CURSOR_INVALID` on explicit disagreement, including adding a selector to an unfiltered scan. Preserve bounded scanning and its original upper attempt position, even when a page has no matches. Retention metadata remains inbox-wide.

Notice inspection is available only while its exact membership is retained under section 8.2. Validate membership availability consistently with each page read, including a terminal empty page. Unknown, pruned, or unavailable membership for the requested instance/inbox returns `NOTICE_UNAVAILABLE`, never a silently broadened inbox scan. A known retained notice with no items matching current filters returns an ordinary empty result. Cursor/selector mismatches remain `CURSOR_INVALID`. Callers can deliberately start a separate general inbox scan when notice inspection is unavailable.

The SDK MUST provide lazy traversal over the existing list operations, and the CLI MUST expose that traversal explicitly. The helper yields each page result, including empty pages, and follows continuation cursors. It MUST preserve failures and page metadata, avoid prefetch, and permit early stopping and a positive page cap without claiming scan completion. It MUST NOT silently retry, restart, broaden selection, or mutate read state. Ordinary list calls retain their existing one-page behavior.

Pages MUST make forward progress and terminate at the bound, even when all candidate items are filtered out. Invalid or mismatched cursors fail explicitly. Inbox inventory follows the same bounded-scan pattern using registration order. Engines MUST NOT rely solely on arrival cursors to discover changes to older items.

### 6.2 Mutation identity and concurrency

Mutating control operations require a caller-known `requestId` bound to operation, normalized selection, values, and optional expected revision. Repeating the same logical request returns its recorded outcome without reapplying it. Reusing an ID for another intent fails. This prevents an old retry of mark-unread, postpone, or resume from undoing newer changes.

For every mutation and creation, parse and normalize enough to identify intent, resolve existing identity and compare that intent, and return any recorded terminal result before applying new-state validation. Later deletion, changed limits, expired deadlines, changed revisions, or newly created destinations cannot invalidate an earlier receipt. A malformed unparseable request cannot be matched. For a partially completed send, preserve terminal outcomes and apply current admissibility rules only to unresolved destinations without rebinding intent. A stricter current limit may leave those destinations unresolved with an explicit configuration reason, not retract prior acceptance.

Mutations over an explicit selected set within one inbox are atomic as a set, bounded by the selection limit. Missing items fail the whole new mutation, except deletion of an already-deleted accepted item is a successful no-op. Selections are fixed IDs, not live queries. To change all current items, list a snapshot and issue selected-set operations. To govern future notifications too, use an inbox notification control.

Independent fields preserve one another. Distinct commands to the same field take effect in committed order. Optional expected revisions allow a caller to refuse a stale edit. A semantic no-op does not rearm notification work. A failed or replayed mutation never fabricates a new effect. Mutation receipts have no automatic expiry in this contract and retain minimal outcomes, not body content. Their growth is an explicit storage tradeoff alongside send deduplication history.

## 7. Notification controls and eligibility

### 7.1 Independent controls

One notification mode exists at each retained item and at its inbox:

- `active` permits evaluation.
- `postponed` carries an absolute `until` instant. It prevents admission before that instant, then becomes effectively active.
- `suppressed` prevents admission until explicitly replaced.

Postpone, suppress, and resume replace the selected scope's mode. Postponing a suppressed scope deliberately replaces indefinite suppression with a future release. Resume selects active only at that scope. Inbox controls cover current and future arrivals. Selected-item controls apply only to those IDs. Each control is durable and idempotent by request identity. A new postpone command with an already-past deadline is invalid. Retrying a previously committed postpone after its deadline is a replay, not a validation failure.

Expiry may be computed rather than physically rewriting the mode. Inspection MUST expose both configured mode and effective mode. An expiry transition may modify storage only if its control revision still matches. An old timer MUST NOT clear a later suppression or postponement.

### 7.2 Focus

Focus is set explicitly per inbox, with `enabled` and `allowBypass` booleans. Both persist across engine restart. Setting focus off preserves its configured bypass choice unless the caller changes it. The initial state is off, with bypass blocked.

During focus, ordinary notices wait. A message with `bypassFocus=true` is eligible through this gate only if `allowBypass=true`. Any caller able to send can request bypass in the original send. This expresses an effect, not urgency, priority, ancestry, or a right to alter focus configuration.

Bypass never clears focus or overrides item/inbox suppression, postponement, route disablement, blockage, pacing, or failure backoff. Its intent persists across repeated notices until state or controls remove eligibility. Thus a permitted bypass can produce repeated interruptions if the recipient leaves the message eligible. Recipients can suppress or postpone without reading.

Focus protects notification admission, not message acceptance or deliberate retrieval. It does not freeze an agent, cancel a task, hide messages, or guarantee that already-admitted input can be withdrawn. Consumers may compose focus commands across inboxes. The current contract has no global focus lock, lease ownership, nesting, or automatic focus expiration.

### 7.3 Eligibility predicate

Under the initial policy, an item is eligible exactly when all of the following hold:

1. It is retained, unread, and in the inbox.
2. Its effective notification mode is active.
3. The inbox's effective notification mode is active.
4. Focus is off, or that item explicitly requests bypass and the inbox permits bypass.

Route enablement, route health, engine availability, due time, and pacing determine whether eligible work can be attempted. They do not change read state or placement. Status MUST expose reasons separately, so a consumer can distinguish an item suppression from a blocked route or an engine that is stopped.

Archive/read/delete remove eligibility, independent controls can defer it, and restore/unread/resume/focus release can restore it. Define base availability as retained AND unread AND placement=inbox, excluding notification controls and focus. Creation establishes a work generation. Every later false-to-true transition of base availability creates a fresh generation, initial due time, and repeat stage. Marking unread while archived creates none until restoration. Suppression, postponement, focus, and route disablement suspend an existing generation and preserve its progress. Quiet send creates a suppressed initial generation. No-op changes never create a generation.

Track a separate notification-control revision for each item and inbox. Focus changes increment the inbox notification-control revision. Capture these revisions at admission. A result predating a relevant control change cannot advance the item's repeat progress after suppression and resumption, even if its base generation is unchanged. Revisions may be derived internally, but these observable protections are mandatory.

## 8. Engine scheduling and delivery

### 8.1 One coordinated schedule

The current contract has at most one configured route per inbox. It can be absent, disabled, enabled, visibly blocked, or held after an uncertain attempt. The engine may execute routes concurrently within a bounded instance limit, but each route admits at most one logically active attempt. Optional future multi-endpoint delivery requires a separate contract.

All new arrivals, state changes, controls, focus transitions, configuration changes, and timers enter the same scheduling evaluation. The engine MUST provide prompt event-driven evaluation and periodic reconciliation. It MUST NOT require an agent to poll in order for engine recovery to work. Events are hints, and durable state is authoritative.

Eligible item generations have a persisted next-notice due time and repeat stage. A new eligible generation is due promptly. Deferral preserves its progress and due time. If an item becomes eligible again after read/archive and later unread/restore, a new generation is due promptly. Resuming suppression, expired postponement, focus release, and route re-enablement make overdue work eligible for ordinary evaluation without erasing route pacing or failure cooldowns.

A fresh message can be due before an older item's next repeat. The older repeat deadline MUST NOT delay it. A route failure cooldown and minimum interval still gate both. New arrivals, repeated focus toggles, or control changes MUST NOT reset that cooldown.

### 8.2 Admission and coalescing

Before admission the owner checks for a registered handler, a provider for any credential reference, or a usable command inspection executable as applicable. A missing host capability MUST skip that route without an attempt, pacing charge, durable block, or change to holds, retries, or readiness. Exclude skipped routes from timed wakeups. Recheck on ownership, configuration changes, and normal reconciliation. Startup and status identify skipped routes by owner epoch, inbox, revision, and reason. Independent routes and outgoing work continue.

At admission, atomically recheck the owner's capability, current item eligibility, due times, control revisions, route enablement/configuration, ownership, route cooldown, the absence of an uncertain-outcome hold, and the absence of another active attempt. Persist an attempt ID, route revision, ownership epoch, admission time, deadline, and covered item generation references before invoking external delivery.

Cover up to the configured maximum of currently due eligible items, ordered by due time then acceptance position. Multiple covered items produce **one compact notice**, not one invocation per message. Work outside coverage remains due. In particular, an attempt admitted during focus can cover only allowed bypass items, and cannot consume the due status of ordinary deferred items.

The notice contains a count of covered eligible items, not an assertion about every unread item in the inbox. It contains no message bodies. The external action receives the bounded payload defined in the interface contract, including instance and inbox selectors, notice/attempt ID, count, focus-bypass indication, and a text cue. Only command notices add an explicit inspection command as an argument vector. That command MUST select this notice's captured membership through `noticeId`, with explicit unread/inbox filters. It must not direct the recipient to an unrestricted unread scan or merely filter every bypass-intent item. Recipients can independently inspect other items using ordinary listing or change the read/placement filters for this notice.

Exact covered message IDs and acceptance positions MUST be persisted with admission and remain available for read-only inspection while the detailed attempt record is retained, including after settlement and restart. Internal generation/control references needed for progress and recovery remain distinct from public membership inspection. Keep coverage for active/recovery records and the most recent `engine.attemptHistoryCount` settled attempts per inbox, across route revisions. The default is 100 settled attempts, with the configurable bounds in the interface. Retention is count-based, not a promised elapsed lifetime. Inspection and pagination do not extend retention. Prune settled coverage with its detailed attempt history, never before it, and never prune recovery data still required for correctness. Minimal block diagnostics can survive pruning without preserving inspectable coverage. Do not retain message bodies in notice history or embed the full member list in compact payloads.

The admission transaction is the ordering boundary for controls. A control committed before admission prevents a conflicting attempt. A control committed afterward prevents later attempts but cannot guarantee retraction of the admitted notice. The engine SHOULD recheck before starting the action when practical, but cannot make external presentation atomic with a database transaction.

#### Optional batch effect IDs

A route can opt into `includeEffectId: true`. Persist an opaque `effectId` atomically with each such admission and include it in the compact notice and public attempt. Every admission still has its own unique `noticeId` for inspection. Omission or `false` disables effect IDs and preserves the original notice shape.

Reuse the immediately preceding admission's effect ID only for a consecutive retry of the same batch. The preceding outcome must be `uncertain` (including takeover), `temporaryFailure`, `busy`, `blocked`, or `canceledBeforeInvocation`. The same action must remain bound, with effect IDs enabled, in the same instance recovery generation and inbox. Compare the entire ordered membership, including origin, message ID, acceptance position, unread generation, and captured item and inbox control revisions. A pause or timing edit preserves identity if these conditions hold. A hold still requires explicit resolution. Repairing a block on the same action preserves the key.

Otherwise generate a fresh ID. This includes every reminder after `submitted`, even for a stale result or a capped repeat stage, and every action replacement, including replacement followed by restoration. A batch containing A and B gets a different ID from A alone. A receiver can see A again in a new batch.

There is no elapsed expiry for consecutive retries. The latest attempt carries the key forward even with a history limit of one. Older attempts and their inspection cues retain the ordinary count limit. Receivers own durable deduplication and must retain keys for as long as they need protection, including delayed deliveries. The ID neither changes retry scheduling nor guarantees exactly-once execution.

### 8.3 Attempt outcomes

| Outcome | Meaning | Scheduling effect |
| --- | --- | --- |
| `submitted` | Delivery action completed its submission step. No harness receipt is required. | Record attempt evidence. For still-current covered generations, advance their repeat stage and schedule their next notice. |
| `busy` | The receiver explicitly refused before any submission due to insufficient capacity or the known absence of a required live consumer. | Apply ordinary failure backoff. Allow one matching readiness signal. |
| `temporaryFailure` | A retryable failure was observed. It may still have produced an external effect unless the action can prove otherwise. | Keep work outstanding and apply route failure backoff. |
| `uncertain` | Deadline, interrupted action, lost result, or interrupted engine leaves external outcome unknown. | Keep work outstanding and apply the same conservative failure backoff. An opted-in route also enters a durable hold. |
| `blocked` | Definite unusable configuration or endpoint requires repair. | Retain work, stop route attempts, expose a reason. |
| `canceledBeforeInvocation` | Only the engine can establish that it canceled an admitted attempt before invoking the action. | Preserve work for current policy evaluation, without counting a delivery failure. |

No outcome creates a message read state or terminal delivered-notification flag. A submitted notice leaves eligible work pending for the next paced notice. That behavior is the required initial profile. A future receipt-aware or notify-once profile is not part of the mandatory baseline.

Route health and item progress have different fences. A matching active attempt, route revision, and ownership epoch may update route failure evidence even if its covered item was read, deleted, or rearmed meanwhile. Updating an item's repeat progress additionally requires its covered generation and captured item/inbox notification-control revisions to match. A stale item result cannot postpone that item's newly resumed work. A stale route result cannot block or reschedule a replacement route. Deletion/read/archive/control changes always remain authoritative. Completing an obsolete attempt may release only its own active slot, never another attempt's slot.

### 8.4 Uncertain-outcome holds

Routes default to `uncertainOutcomePolicy:"retry"`. A route may opt into `"hold"` when another invocation requires external reconciliation. Admission records whether the attempt requires a hold on uncertainty. If it does, the settling owner or the engine recovering an abandoned attempt MUST establish a durable route-wide hold atomically with the `uncertain` outcome while that attempt still occupies the active slot for the same action. The hold records the attempt ID, original route revision, settlement time, and outcome code.

Pausing, resuming, or editing timing keeps this protection. A policy edit affects future admissions. Replacing the action prevents an active attempt from holding the replacement, even if a later edit restores the original binding. This does not release an existing hold.

An intervening route revision still makes the result stale for repeat progress, failure backoff, and blocking. The hold is the only exception. A cancellation confirmed before invocation creates no hold.

While held, the engine admits no further notifications on that route, including for new messages. Acceptance, direct retrieval, message state, and controls remain available. The hold does not report submission, advance repeat progress, or mark messages read. Status reports `uncertainHold` independently of eligibility, and the held route has no timed next evaluation. Other routes and outgoing delivery continue normally.

Only `resolveNotificationHold` releases an existing hold. The command requires a stable request ID, the exact held attempt ID and original route revision, and an expected revision matching the current route. All conditions are checked in one transaction. Configuration, enablement, retry, and uncertainty-policy changes preserve an existing hold. Its original revision evidence remains frozen even if the current route revision changes. Stale resolutions fail without modifying a newer route or hold. Successful resolution increments the route revision and returns an ordinary replayable mutation receipt. Replaying that receipt cannot release a later hold.

Resolution authorizes reevaluation, not a claim about the external effect. It leaves the attempt uncertain and preserves failure cooldowns, pacing, and message progress. The next admission evaluates current unread items, controls, and route settings, with a new notice identity and potentially different membership. Integrations determine whether the external effect occurred and make any necessary message/control changes before releasing the hold. A hold reduces automatic repetition after uncertainty but does not provide exactly-once effects or retract an existing effect. `temporaryFailure` remains retryable under either policy, so an adapter requiring reconciliation must report an ambiguous effect as `uncertain`.

The hold stores its minimal cause directly on the route, independently of detailed attempt retention. The held cause is normally the newest attempt, as no later notification is admitted while held. Notice membership remains subject to the ordinary attempt-history contract.

#### Receiver readiness after a busy refusal

Only a current `busy` settlement opens a readiness window. A live-only receiver can signal after it observes the consumer can accept work. An adapter that accepts offline should report its actual handoff. A lost acknowledgment is insufficient evidence of refusal. An error code, generic failure, lost result, or timeout alone cannot establish that a receiver refused work before submission. A busy attempt counts toward the same failure sequence and keeps the same fallback deadline as a temporary failure.

Before that deadline, `signalNotificationReady` may request one early evaluation for the latest busy attempt on the unchanged route. Record the signal with its mutation receipt. A newer admission or any route revision change invalidates the window, including replacement followed by restoration. The receiver uses the refused `noticeId` as `attemptId`. If readiness races settlement, `NOTIFICATION_ATTEMPT_PENDING` permits retrying the same signal after settlement. A duplicate or stale signal cannot grant a second check. It needs no access to the engine process.

The engine spends the signal at the first available admission check after minimum pacing and the recovery floor. Recheck ownership, active attempts, focus, item state, due times, and all other controls in the usual admission transaction. If work qualifies, admit one current batch and consume the signal atomically. Otherwise consume it without invoking the action. Lack of engine capacity or step budget may delay the check. The signal has no effect after the original deadline. A stopped engine does not start itself.

Signaling never changes failure counts, repeat stages, read state, or holds. A check that finds nothing eligible leaves the original backoff in force. Ordinary settlement rules apply to a new admission. A subsequent busy attempt can receive its own signal.

### 8.5 Timing defaults

All durations below are engineering defaults, not measured optima. Their effective values MUST be inspectable and validated. Numeric changes preserve state and never silently abandon outstanding work.

| Setting | Default | Contract |
| --- | --- | --- |
| Event evaluation target | 1 second | Operational target under available capacity, not a presentation deadline or hard real-time guarantee. |
| Reconciliation interval | 5 seconds | Recover lost signals and due transitions using bounded fair scans. |
| Minimum route admission interval | 5 seconds | Measured between admissions, including repeats, failures, and new arrivals. |
| Action deadline | 30 seconds | Bounds one invocation, never the time a model has to read or act. |
| Pending repeat delays | 30, 60, 120 seconds, then 120 seconds | After successive submitted notices for the same item generation. |
| Failure delays | 5, 15, 30, 60, 120, 300 seconds, then 300 seconds | After consecutive temporary failures, busy refusals, or uncertain attempts on the route. |
| Jitter | Uniform 80%-100% of nominal delay | Chosen once and persisted for that schedule. Subject to the minimum interval. |
| Parallel attempts per engine instance | 8 | Route-independent bounded work, with fair scheduling. |
| Coverage per notice | 1,000 item generations | Coalesce due work within this bound. Additional work stays due. |
| Overall pending lifetime | No automatic expiry | Continue while eligible and operationally permitted. |

On submission, schedule each still-current covered generation at outcome-recording time plus its current repeat-stage delay with jitter, then advance its stage, capped at the last array index. Stage zero schedules 30 seconds after the first submission, stage one schedules 60 seconds after the second, and stage two and later schedule 120 seconds. Failures do not advance item repeat stages. A busy refusal, temporary failure, or uncertain result that still matches the route revision sets a durable route `retryNotBefore` at result time plus the selected failure delay. Successful submission resets the consecutive route failure count when its route fence matches. Receipt of an old route result cannot do so.

Ordinary admission waits for due eligible work, route `retryNotBefore`, and the minimum interval after the last admission. A [matching readiness signal](#receiver-readiness-after-a-busy-refusal) can waive only `retryNotBefore` for one check. Availability of capacity can delay it further. There is no second competing reminder loop. A repeat after submission and a retry after failure have different reasons but share this admission path.

If nothing eligible remains, no action is invoked. Keep route cooldown evidence, but suspend unnecessary due timers. Newly eligible work can wake evaluation without needing a new engine process. Deferrals do not increment failures. A route with an explicit permanent block requires configuration repair or `retryNotifications`, which clears the block only after validating the current action. It does not erase recipient controls or an unexpired failure cooldown.

No built-in attempt-count or age budget abandons eligible work. Consumers can disable, suppress, or postpone explicitly. Invalid destinations remain blocked rather than receiving a tight infinite retry loop. This is persistent scheduled work with bounded invocations, not an indefinitely occupied call stack.

### 8.6 Clock and restart behavior

Use UTC absolute instants for persisted due times and postponements. Use a monotonic clock for elapsed invocation deadlines and minimum intervals during a process lifetime. A clock jump must not produce a busy loop or erase a control. On recovery of abandoned ownership after an abnormal stop, durably record one recovery admission floor per route at recovery time plus that route's effective minimum interval. Admission remains no earlier than this floor and existing deadlines. Persist the floor so subsequent bounded-step processes do not move it forward again. A clean shutdown, clean step handoff, or first-ever startup creates no new recovery floor. Future deadlines and already chosen jitter remain intact.

A forward clock adjustment can make an absolute postponement expire earlier in real elapsed time. A backward adjustment can delay it. The system must document this normal wall-clock dependence, expose clock anomalies, and coalesce overdue work. It does not promise correctness against arbitrary clock corruption or reconstruct elapsed time while the machine was off.

Restart preserves modes, focus/bypass, route settings, item generations, due times, failure progress, and minimal attempt recovery records. An abandoned active attempt becomes uncertain after ownership recovery. Its side effect may already have occurred. Recover one ordinary schedule, not one notice per missed timer. Permanent blockage persists until repair. Uncertain-outcome holds persist until explicitly resolved, including across restart. A stopped engine does not revoke inbox addressability.

## 9. Generic delivery action

### Notification responsibilities

A notification delivery action makes **one bounded attempt** to submit a notice to a configured destination and reports the outcome.

- **Engine.** The engine decides which messages are eligible, groups them into notices, and schedules attempts. It records outcomes and owns retries, reminders, and recovery.
- **Delivery action.** The action submits the notice within the allotted time, honors cancellation, and reports what it can establish. If it cannot determine whether submission succeeded, it must be able to report `uncertain`.
- **Receiver.** The receiving integration decides how to interpret, store, deduplicate, replay, present, or act on the notice. It decides whether to start or interrupt an agent turn.

Each action defines what counts as `submitted`. A receiver might commit a notice to a durable queue before responding. Another might publish it to a live stream. Submission alone proves neither durable receipt nor agent activity. No attempt outcome marks a message read.

If a receiver commits a notice and its response is lost, a retry can repeat the effect. By default, the engine applies backoff and reevaluates eligible work after an uncertain outcome. A route configured to hold on uncertainty waits for explicit resolution. The integration determines what happened at the destination before releasing that hold.

See [attempt outcomes](#83-attempt-outcomes) and [uncertain-outcome holds](#84-uncertain-outcome-holds) for the scheduling rules.

### Durable binding

Store one closed action description per route. Compare JSON by value, ignoring object key order and preserving array order. Command identity includes executable, arguments, directory, and environment (omission means an empty map). HTTP identity includes the stored URL, loopback option, and credential reference. Handler identity includes the registered name and optional input. Any change to the binding replaces it, including a change in kind. Secret rotation behind a stable reference can preserve the destination. A host redirecting a name to a different logical destination MUST also change the stored binding.

Configuration and repair validate durable action data, including existing command executable and directory checks. They need no host registrations. Never persist closures or resolved credentials, evaluate route input as instructions, or load modules selected by a route or message. Handler input, destination URLs, and credential references are visible to trusted callers. Keep secrets out of them.

### Command action

A command action specifies an executable path, an argument array, and optional environment overrides. Invocation MUST avoid a shell by default. Its working directory is explicit. The engine writes one versioned JSON notice payload to stdin, closes stdin, and bounds execution and captured output. The consumer command translates this compact notice to its chosen recipient input path. It need not know message bodies, read state, retry schedules, or storage internals.

An exit status of zero with no structured result records submitted. Valid structured output may instead report failure, uncertainty, or blockage. Other ordinary exits record temporary failure unless valid structured output reports a busy refusal, uncertainty, or blockage. Nonzero exit cannot be upgraded to submitted by output. Failed execution due to missing executable, invalid action configuration, or permission denial is blocked. Timeout or signal termination after invocation is uncertain. An unavailable recipient is ordinarily retryable. Malformed/truncated output falls back to exit/process evidence and adds a diagnostic. No result proves model receipt. The interface appendix defines the exact precedence.

The command MAY emit one structured result containing `version:1` and `outcome`, with optional bounded `code` and `message` fields. Empty output is valid. Structured output can narrow evidence but cannot mark a message read or terminate eligible pending work. The engine MUST NOT require a callback from the model.

No blind shell interpolation of notice text, IDs, or message content is permitted. An operator who deliberately chooses a shell executable owns that configuration, but the engine still supplies notice data through stdin. The action MUST perform one bounded submission attempt and MUST NOT run its own unbounded retry loop. The engine is the shared retry authority.

At timeout, request termination/cancellation and record uncertain. Terminating a child process does not guarantee its descendants, remote calls, or queued terminal input have stopped. No exactly-once external presentation guarantee is made. A live terminal's existence is insufficient evidence that the intended agent owns its current input stream. A consumer integration must document its endpoint binding and limitations before claiming safe activation or interruption.

### Registered handler

The host binds trusted functions when starting or stepping the engine. Call the selected function once with a compact notice, a separate snapshot of its route input, the remaining budget, and an abort signal. An explicit, valid, timely `submitted` result attests to the handler's documented handoff. A throw, rejected promise, invalid result, or cancellation after invocation leaves the result uncertain. A handler MUST honor cancellation and keep the engine's event loop free. Use a worker, command, or service for blocking work.

Maintain a deadline timer even if a handler never settles. Recheck the monotonic budget immediately before invocation and on return. If invocation has begun and the handler overruns it, record `uncertain` with `ACTION_TIMEOUT` even for a late success. Ignore later completion. Cancellation is cooperative. An ignored abort can leave work running concurrently with a retry. Synchronous code can starve unrelated work and lease renewal. A former owner MUST NOT settle after lease loss. The next owner recovers the abandoned attempt as `uncertain` with `OWNER_ABANDONED` under the original policy and binding fences.

### Outbound HTTP

Send one JSON POST over a fresh connection, with no redirects or automatic retries. One remaining budget covers credential lookup, connection, TLS authentication, transmission, and the complete response. Fresh connections avoid the race with a peer closing an idle pooled socket. Effects can still occur before a response is lost. Authenticate remote endpoints with verified HTTPS. Only an explicit development option permits literal loopback HTTP. The [interface](interface.md#42-notice-payload) defines the wire limits.

Only a timely HTTP 200 with a complete, valid acknowledgment matching this notice can report `submitted` or another receiver outcome. A receiver promising durable acceptance must commit before acknowledging. Correlation alone cannot authenticate a receiver. An unusable binding, invalid credential, or failed certificate check requires repair. A transient failure known to precede sending, including connection refusal, gets `temporaryFailure`. After possible transmission, any missing or invalid acknowledgment, including a bare 2xx or ambiguous 5xx, gets `uncertain`. Retain only local diagnostics. Never persist receiver text or credential material.

### Inspection outside the CLI

HTTP and handler notices use the instance, inbox, and notice IDs as the inspection cue. They omit local paths, member lists, and message bodies. The integration supplies authentication, inbox authorization, and any remote means of listing covered items and fetching bodies. Identifiers grant no access. Expired coverage yields `NOTICE_UNAVAILABLE`. Never substitute a current unread scan, which can include quiet messages and exclude previously covered ones. The peer message transport adds no remote read API.

## 10. Persistence, concurrency, and recovery invariants

A conforming persistence adapter MUST provide these semantics, regardless of its internal technology:

1. Acknowledged mutations survive process crash and documented machine restart conditions. The release must state the storage system's durability assumptions, including any network filesystem limitations. An in-memory adapter is test-only.
2. Complete outgoing commitment and recipient acceptance/outcome recording are atomic at their specified boundaries. A crash cannot leave a returned accepted result without its item or its duplicate-prevention history.
3. Same-ID sends and same-request controls are serialized or use conditional uniqueness so concurrent duplicates converge. Common intent conflict validation precedes new recipient effects.
4. State and ordering changes are atomic and visible consistently. An independent-field update cannot overwrite another committed field.
5. Item deletion leaves enough durable history to reject resurrection by retries. Status, receipts, and diagnostics remain body-free. The independently retained sender outbox is an explicit content collection.
6. Notification work is durable or derivable from authoritative state, including relevant changes to old items. A crash between acceptance and event signaling cannot strand it.
7. Attempt admission records ownership and policy state before external invocation. Storage failure during admission prevents that invocation.
8. Only the current scheduler owner can admit an attempt or update its live result. Multiple engine processes serving one instance must coordinate with durable ownership/fencing or reject conflicting execution. Process IDs alone are insufficient fencing tokens.
9. Old owners, results, timers, and configuration revisions cannot overwrite newer progress. Physical duplicate effects remain possible across timeout or process failure.
10. Recovery and scans are bounded and fair. No route can starve indefinitely behind a continuously busy route under capacity the deployment can sustain.

The first implementation may choose one instance-wide engine owner instead of distributed route leases. It MUST still handle stale ownership safely and expose conflicts. A replacement must not treat mere heartbeat absence as proof that the old process cannot later return. Fencing protects stored state. The external command may lack fencing, so the documented duplicate boundary remains.

Persistence alone does not remove concurrency races. The implementation must demonstrate transactions, conditional updates, uniqueness, or equivalent isolation covering each invariant. External action execution is outside that atomic boundary. Failures of result persistence after invocation remain uncertain until recovered, even if the action reported success to the failed process.

Successful reads are consistent at an operation's observation point. Lists use the live filtered pagination contract. A body retrieved before concurrent deletion may still be delivered to the caller afterward. No mutation retracts data already returned or an action already admitted.

## 11. Configuration and lifecycle

### 11.1 Selection and precedence

Use a stable instance manifest to identify instance ID, storage driver, and storage options. Opening it verifies the stored instance identity. A manifest is configuration, not a running engine or a credential. A copied manifest pointing to the wrong stored instance MUST fail identity validation.

CLI selection precedence is explicit flag, environment variable, explicitly selected client configuration, then documented defaults. The current contract MUST NOT search parent directories for an implicit messaging instance. Without an explicit or configured instance, instance-bound commands fail with `INSTANCE_REQUIRED`.

The instance selector and default inbox selector are independent. Use `--instance`, `AGENT_INBOX_INSTANCE`, and client configuration `instanceManifestFilePath` for the instance. Use `--inbox`, `AGENT_INBOX_INBOX`, and `defaultInboxId` for operations that need a default inbox. An explicitly supplied invalid selector never falls back to a lower-precedence value.

For both convenience flags and complete JSON input, omitted sender resolves from the selected default inbox. An explicit sender overrides it. Null and `--no-sender` are invalid. Core calls use only explicit input or explicit context.defaultInboxId, without reading the environment. Recipient selection is always explicit. Commands and results disclose effective instance and inbox. Consumers creating agents must deliberately set each agent's default inbox. The core does not launch recipient agents itself or infer whether an agent should inherit its parent's inbox.

### 11.2 Durable settings

Instance settings contain limits and default scheduling values. A route may override scheduling values, its action, and enablement. Effective values are the route override over current instance defaults, with built-in defaults used only when a field is omitted. Item and inbox controls are durable operational state, not process-local configuration overrides.

Setting changes are atomic, revisioned, and available through the public API/CLI. There is no additional per-run or per-team precedence hierarchy in this contract. Environment variables select context and client behavior, not hidden alternate notification policy. An invalid configuration is rejected before replacing the previous configuration. A new limit does not evict or rewrite retained items or invalidate replay of previously accepted sends.

Changing route action configuration increments its revision. Late outcomes from prior revisions cannot block or reschedule the new route. Rebinding preserves item modes, focus, pending work, and existing pacing deadlines. An already-active old action retains the route's active slot until it settles, times out, or is recovered as uncertain. Rebinding cannot create overlapping logical admissions. A valid repair clears configuration blockage and prompts evaluation, but does not reset an unexpired failure cooldown. Operators can inspect and adjust documented timing settings explicitly when needed.

### 11.3 Engine execution

Provide foreground `engine run`, status, and one bounded `engine step` operation for deterministic processing and embedding. Step performs reconciliation and admits at most its stated attempt budget, subject to ordinary ownership and deadlines. Its default call budget is 60 seconds, separately from the 30-second default for ordinary calls and individual actions. Do not admit a step action unless its full configured deadline plus one second for result handling fits in the remaining call budget. Return a budget-stopped result with work still due if it does not fit. Step does not wait for future due times or cooldowns: it reports waiting and the next known evaluation time, then releases ownership cleanly. Repeated separate step processes must therefore make progress once durable deadlines pass rather than continually resetting a recovery floor. Results distinguish settled attempts from attempts left recoverably uncertain. Run is exempt from bounded client call deadlines. Neither run nor step creates inboxes, enables routes, or launches recipient agents by itself.

Run and step accept an optional absolute inspection executable. The CLI defaults to its own installed path. Programmatic callers supply it for command routes. The verified context supplies the manifest path. An absent or inaccessible executable gates only command routes, including ones enabled later. The CLI runs commands and HTTP actions. An instance needing registered handlers must give ownership to an embedding host.

Stopping the engine ends its execution, not notification eligibility. Graceful stop stops new admissions, allows bounded active invocations to settle, and leaves unsettled attempts recoverably uncertain. Forced termination has the same recovery contract. Service installation, automatic boot startup, and an operating-system process-control API are not required. A consumer can supervise the foreground command with its chosen environment.

Before opening persistent data, verify schema compatibility. Unsupported newer schemas fail without modifying state. Upgrades require a documented migration path preserving identities, outcomes, controls, and retry guarantees. A restore from an old backup can lose later messages and retry history. It MUST be treated as a rollback with explicit consequences, not as ordinary restart recovery.

## 12. Limits and observability

| Limit | Initial value | Behavior at boundary |
| --- | --- | --- |
| Canonical body size | 1 MiB | Reject before any acceptance. |
| Unique recipients per send | 1,000 | Reject before any acceptance. |
| Selected items per mutation | 1,000 | Reject before mutation. |
| Metadata page size | 100 default, 1,000 maximum | Reject invalid requested size. |
| ID length | 128 ASCII characters | Reject, never truncate. |
| Notice payload size | 16 KiB | Invalid configured action/cue blocks route visibly. No bodies included. |
| Captured action output | 8 KiB per stream | Stop collecting beyond bound, mark diagnostic truncation, do not block process draining. |
| Retained detailed attempts | Latest 100 settled per inbox, across route revisions | Matching notice membership shares retention. Pruning preserves active/recovery state, latest block evidence, and scheduling totals. |
| Request call deadline | 30 seconds default | Return unresolved/uncertain when commitment cannot be established. |

Body, recipient, selection, page, output, history, and scheduling limits are inspectable settings within release-published validated ranges. ID syntax and wire format are versioned protocol limits. Configuration MUST reject zero/negative timings, empty backoff arrays, maximums below defaults, non-finite values, and settings that permit tight automatic retry loops. The minimum admission interval cannot be configured below 100 ms. The baseline release need not promise a throughput figure simply because it accepts a large recipient list.

Diagnostics MUST identify instance/inbox, operation or attempt ID, route revision, outcome, timestamps, due time, block reason, and relevant control revisions. Body content and secrets MUST NOT be logged by default. Diagnostic text is bounded untrusted data. Action output cannot issue instructions to the engine. No external telemetry or model call is required by this design.

Status MUST distinguish notification-disabled, no route, no eligible work, waiting for due time, postponed/suppressed/focused, blocked, active attempt, and engine not running. A configured route is not evidence that an engine is running. A heartbeat is a recent observation, not proof that the process cannot have stopped since.

Detailed attempt history may be bounded. Send deduplication, minimal mutation receipts, deletion facts, and active scheduling state MUST NOT be pruned under that history limit. They grow with use. Capacity planning and explicit instance export/retirement can be added later without weakening these guarantees silently.

## 13. Guarantees and limits of the guarantee

| Guaranteed under the documented persistence and access assumptions | Not guaranteed by the primitive |
| --- | --- |
| Accepted recipient data is durable and accessible until explicit deletion. | Recipient is online, will fetch it, or will act. |
| Same logical send does not duplicate or resurrect accepted recipient items. | Exactly-once external notification presentation or recipient effects. |
| Independent message/control fields preserve their specified meanings. | Read means understanding, task completion, or irreversible context retention. |
| Eligible notification work survives missed events and engine restart. | A stopped/blocked/disabled engine presents notifications. |
| Due routes receive fair paced attempts while the engine, storage, and capacity are available. | A bounded real-world delivery deadline, actual model activation, or successful interruption. |
| Focus gates admissions and supports explicit permitted bypass. | Retraction of queued input or isolation from every harness draft/input mode. |
| Per-inbox acceptance order and bounded pagination are defined. | Global order, snapshot reads across arbitrary operations, or processing order. |
| Scoped cooperative access and explicit configuration are supported. | Hostile multi-tenant authorization, authenticated inbox ownership, or verified human authorship. |

Eventual attempted notification assumes the item stays eligible, the engine continues or resumes, clocks are usable, a valid route exists, and service capacity is sufficient for fair progress. Continued attempts do not prove eventual human or model attention. Notifications may repeat, and recipient operations may occur even if no notification ever arrived.

## 14. Deferred capabilities

The initial contract does not require managed threads, priority queues, topic subscriptions, named groups, presence, recipient discovery beyond scoped inventory, orchestration, task completion, organizational permissions, inbox succession, additional transport protocols, automatic read receipts, deletion grace periods, tagging, full-text or semantic search, binary attachments, native event protocols, harness receipts, or multi-endpoint fanout.

Those capabilities may be built above or added alongside this contract. Future integrations must describe any stronger handoff milestone and recovery responsibility honestly. They must not redefine accepted as read, require all consumers to install the integration, or silently replace explicit state operations.

## 15. Rationale and evidence

These sources support patterns, not a claim of universal optimality or proof that this unimplemented design works:

- Consumer-selected fixed recipient sets follow the distinction between selecting recipients and distributing messages in [Enterprise Integration Patterns: Recipient List](https://www.enterpriseintegrationpatterns.com/patterns/messaging/RecipientList.html). Independent outcomes and no automatic membership are Agent Inbox choices.
- Explicit return routes and reply references draw on [Return Address](https://www.enterpriseintegrationpatterns.com/patterns/messaging/ReturnAddress.html) and [Correlation Identifier](https://www.enterpriseintegrationpatterns.com/patterns/messaging/CorrelationIdentifier.html). Sender fallback and the absence of managed threads are local choices.
- Caller-known identity, immutable intent, and atomic identity/effect recording follow [AWS: Making retries safe with idempotent APIs](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/). Retaining minimal retry records without expiry is this product's explicit tradeoff.
- Bounded invocations, ambiguous timeouts, backoff, and jitter follow [AWS: Timeouts, retries, and backoff with jitter](https://builder.aws.com/content/3EumjoZascWd1oZiEgL8ORlv3qE/timeouts-retries-and-backoff-with-jitter). Continued eligible work and the selected numerical schedules are product defaults, not numbers or guarantees supplied by AWS.
- Persistence and concurrency are separate concerns, illustrated by [PostgreSQL: Transaction isolation](https://www.postgresql.org/docs/current/transaction-iso.html). No PostgreSQL dependency is implied. The external action remains outside database atomicity.
- [RFC 8259](https://www.rfc-editor.org/rfc/rfc8259.html) defines JSON interchange, and [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785.html) specifies deterministic canonicalization. RFC 8785 is Informational, not an Internet Standards Track specification. The chosen content profile serves repeatable intent comparison.

Primary sources were checked on November 29, 2026. Implementation acceptance requires the companion tests and measured release evidence. Citations do not substitute for either.
