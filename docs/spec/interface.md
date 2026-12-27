# Agent Mail CLI and API contract

This is the normative interface appendix to the [behavioral specification](specification.md). It defines the complete required public surface. Names and numerical limits are engineering selections for revision 10. Implementation language bindings may use native types, but MUST preserve these inputs, outputs, errors, and effects.

Read this appendix with the [outbox contract](outbox.md). Agent Mail checks its SQLite application ID before verifying storage schema 1. Protocol versions are independent of the Git commit a consumer selects.

## 1. Common contract

Every operation has a stable action-first API name and a CLI mapping. The core accepts explicit instance context and normalized operation input. Instance context is `{instanceManifestFilePath, defaultMailboxId?, deadlineMs?}` or an already-verified open-instance handle carrying the same identity/location. Client conveniences such as environment resolution occur before entering the core. No core operation implicitly identifies a process, terminal, or organizational role.

Requests and results use UTF-8 JSON with camelCase fields. API major version 2 is selected by the library/CLI contract, not by a `version` member inside every operation input. Result envelopes carry `version:2`. Client configuration, manifests, compact notice payloads, and structured action results retain `version:1`. The separate HTTP protocol carries `protocolVersion:2`. Unknown operation-input fields and unsupported enum values are validation errors. Required fields cannot be null. Optional fields may be omitted where a default is specified. Null is accepted only for explicitly nullable fields. Returned objects may gain optional fields in compatible releases. Consumers MUST ignore unknown output fields, while checking version and required fields.

All object shapes below are closed request shapes and minimum required result shapes. `?` marks optional fields in descriptive tables, not literal JSON syntax. Empty objects are accepted only where an operation has no inputs. A field described as an ID uses the ID syntax in the main specification. A `revision` or acceptance `position` is a nonnegative decimal string, avoiding language-specific integer overflow. A timestamp is an RFC 3339 UTC instant with millisecond precision, rendered with `Z`. Inputs with offsets may be normalized to UTC. Durations are integer milliseconds. Bytes mean UTF-8 or explicitly canonicalized bytes as specified.

### 1.1 Result envelope

Each bounded operation returns:

| Field | Meaning |
| --- | --- |
| `version` | `2`. |
| `operation` | Stable API operation name. |
| `instanceId` | Resolved ID for instance operations, null for context-free operations. |
| `requestId` | Control request ID when supplied, otherwise null. Sends return their message ID inside data. |
| `ok` | Whether the operation produced its documented result rather than a top-level error. A send can have `ok=true` with partial recipient outcomes. |
| `data` | Operation result, or null on top-level error. |
| `error` | Null, or `{code, message, retryable, outcome, details}`. |
| `replayed` | True only when returning the recorded historical result of a control `requestId`. Always false for send, status, and creation operations, which have their own result semantics. |

Error `outcome` is `noEffect`, `unknown`, or `partial`. `noEffect` means this invocation is known not to have added effects, not that another concurrent invocation cannot commit. Only terminal recorded outcomes settle a logical request. `details` contains bounded structured diagnostics, never message bodies or secret environment values.

Owned-store cleanup cannot replace an already-established failure envelope, including engine ownership and attempt evidence. If the operation succeeded but closing its store fails, return a structured failure with `details.phase="cleanup"` and `cleanupOperation="closeStore"`. Its outcome is `unknown` for engine and mutating operations, or `noEffect` for known reads. Engine cleanup failures retain the final engine observation and a status-query cue. Successful message bodies are not copied into diagnostics. Caller-supplied stores remain caller-owned. Unclassified CLI failures default to `unknown`, while proven input refusals retain `noEffect`.

A returned mutation receipt may describe earlier state if replayed after subsequent edits. It MUST NOT claim to be the current state. Use the ordinary get operation for current inspection. A lost whole response leaves the caller uncertain and must be recovered using the original message/request identity.

### 1.2 Common fields and idempotency

- `requestId` is required for every persistent mutation except `createMailbox` and `sendMessage`, whose caller-known mailbox/message IDs supply their own creation/retry identity. `createInstance` also uses its caller-known instance ID plus exact manifest/storage intent. Restoration uses explicit source and target paths and requires an unused target, rather than a mutation receipt ID.
- `expectedRevision` is optional for single-resource setting changes except hold resolution, where it is required. A mismatch returns `REVISION_CONFLICT`, makes no change, and records that terminal result for the request ID. Replay does not re-test a changed revision.
- For selected-item changes, `expectedRevisions` may map every selected message ID to its expected item revision. Partial maps are invalid. Validation and revision checks are atomic with the mutation.
- Request identity binds operation, target instance, selected resources, normalized values, and expected revisions. Same ID/different intent is `INTENT_CONFLICT`.
- Temporary failures before a terminal recorded result remain retryable with the same identity. If an implementation cannot establish whether the commit happened, it returns `unknown` and does not invent a rejection.
- A scalar `revision` increments only when that resource's effective stored fields change. Engine scheduling updates use separate progress revisions, so ordinary item revisions do not churn on every attempt.
- Replay lookup precedes current-state validation after syntax and intent can be identified. Preserve omitted patch fields as omission in intent comparison, not as values read from current state. For example, omitted `allowBypass` means preserve and never becomes a different retry intent when another call changes it. Fixed send defaults still normalize as specified.

## 2. Public data shapes

### 2.1 Instance and mailbox

`Instance`: `{instanceId, schemaVersion, createdAt, revision, storageDriver, settings, recoveryGeneration, recoveryBlocked}`. Public inspection omits secret storage credentials. `settings` has the fields in section 7.

`InstanceManifest`: `{version:1, instanceId, storage:{driver, options}}`. Storage options obey the shipped driver's published schema. Create binds the supplied manifest path, instance ID, storage descriptor, and normalized initial settings as creation intent. Exact repeated creation returns the current Instance without restoring initial settings. A different creation intent for existing storage or manifest fails with `INTENT_CONFLICT` or `INSTANCE_MISMATCH`. Neither creation replay nor mailbox creation is a historical state snapshot. Partial initialization is completed only when its saved creation intent matches.

`Mailbox`: `{mailboxId, createdAt, registrationPosition, revision, notificationMode, focus}`. There is no implicit agent profile, terminal address, ownership role, or online status.

`NotificationMode` is one of:

- `{mode:"active"}`.
- `{mode:"muted"}`.
- `{mode:"snoozed", until:<timestamp>}`.

`Focus` is `{enabled:<boolean>, allowBypass:<boolean>}`. A get result also includes effective notification mode at `evaluatedAt`, without rewriting the persisted configured mode.

### 2.2 Message metadata and content

`MessageMetadata` contains:

| Field | Meaning |
| --- | --- |
| `originInstanceId`, `messageId`, `mailboxId` | Qualified recipient item identity. |
| `senderInstanceId`, `senderMailboxId`, `replyInstanceId`, `replyMailboxId`, `inReplyToOriginInstanceId`, `inReplyToMessageId` | Both sender fields are required and non-null. Absent reply and correlation fields are null. |
| `recipientCount` | Number of unique destinations in the fixed send set. Use `getInboxMessage` for the full destination list. |
| `bypassFocus`, `quiet` | Immutable sender intent. Quiet is initial intent, not current mute state. |
| `acceptedAt`, `position` | Committed acceptance timestamp and order. |
| `bodyBytes` | Size of canonical JSON body. |
| `readState` | `unread` or `read`. |
| `placement` | `inbox` or `archived`. |
| `notificationMode` | Current item control. |
| `revision`, `updatedAt` | Recipient item revision and most recent state change. |

`Message` is `{metadata:<MessageMetadata>, recipientAddresses:[{instanceId,mailboxId}], body:<JSON value>}`. The destination list is normalized and fixed. Metadata does not include a preview or generated summary. A deleted item is absent from get/list. Its minimal deletion/deduplication record is not a `Message` and cannot be fetched as content.

`Page<T>` is `{items:[T], nextCursor:<string|null>, upperPosition:<decimal string>, evaluatedAt:<timestamp>}`. The initial default page size is 100 and maximum is 1,000, configurable through `limits.pageSize` and `limits.pageSizeMax`. Per-call `limit` selects a size within the effective maximum. An empty items array may still have a cursor when bounded scanning skipped filtered candidates. Consumers continue until `nextCursor=null`.

Cursors survive ordinary process restart but not restoration into another recovery generation. Every list operation returns `CURSOR_INVALID` for a cross-history cursor. SDK and CLI traversal preserve that failure and do not restart or report successful exhaustion.

#### Lazy traversal helper

`iteratePages(operation, input={}, context={}, options={})` returns an async iterator of the existing result envelopes. Supported operations are `listMailboxes`, `listInboxMessages`, `listOutboxMessages`, and `listNotificationAttempts`. The helper is separate from `execute` and the operation schema inventory. Unsupported operations MUST fail before execution. The closed options shape is `{maxPages?:positive safe integer}`. Invalid helper options or an unsupported operation yield one `INVALID_INPUT` envelope and terminate.

Initialization and the first read occur only when iteration advances. Capture operation input and options at that point. Each advance performs at most one bounded list call and yields its unchanged envelope, including an empty page. Capture the continuation state before yielding so consumer edits cannot steer later reads. Continue using the bound cursor, preserving required context and selectors. End after `nextCursor=null`, a failed envelope, the optional page cap, or consumer termination. No prefetch, retries, scan restarts, or selection broadening occur. Caller-owned open-instance handles remain caller-owned.

A page cap counts reads rather than matching items. If the cap ends traversal with a non-null cursor, preserve that cursor and all page metadata without claiming completion. A failed read is emitted once as its original error envelope. Each underlying call keeps its own deadline; there is no separate overall traversal deadline. Scope, upper bound, live filtering, retention, and page-level resumption retain the ordinary list contract.

### 2.3 Send outcomes

`SendResult` is `{originInstanceId, messageId, overall, dispatchState, recipients, recordedAt}`.

- A recorded send retains the complete request in the outbox. Acceptance is independent for each destination.
- `dispatchState` is `scheduled`, `inFlight`, `blocked`, `cancelled`, or `complete`. Each recipient also reports its qualified instance/mailbox, dispatch state, and next attempt time.
- `overall` is `accepted` if every recipient is accepted, `rejected` if every recipient is rejected, `partial` for a mix of terminal accepted/rejected outcomes, and `unresolved` if any destination is unresolved.
- `recipients` contains one entry per normalized qualified destination, sorted by canonical address.
- An entry includes `{instanceId, mailboxId, status, code, evidence, acceptedAt, position, dispatchState, nextAttemptAt}`. Entries also expose `attemptCount`, `lastAttemptAt`, `lastError`, and `expectedRecoveryGeneration`. Accepted entries have their original timestamp and position. Rejected entries have a reason and null acceptance fields. Unresolved entries have `evidence=notAccepted|unknown`. Terminal entries have `evidence=terminal`.
- A status query for a known send returns the same outcome vocabulary, and never exposes the body.

Terminal rejection codes include `MAILBOX_NOT_FOUND` and `RECIPIENT_REJECTED`. This contract does not require a policy that produces the latter, but external storage boundaries may reject a destination. Resource or transport unavailability is ordinarily unresolved rather than terminal rejection. Replayed acceptances are returned even if current limits were subsequently tightened.

### 2.4 Mutation receipt

`MutationReceipt` is `{requestId, operation, recordedAt, changed, resources}`. Each resource is `{kind, id, mailboxId, revision, changedFields, deleted}`. Kind is `instance`, `mailbox`, `inboxMessage`, `route`, `outboxMessage`, or `peer`. ID is that resource's ID (mailbox ID for a route), and mailboxId is null for instance and peer resources. Qualified message resources include `originInstanceId`. `changedFields` maps changed public field names to resulting values, redacting secret action environment values. It is empty for deletion and no-op. `deleted` is a boolean. The receipt contains no body. `changed=false` is a successful no-op. A terminal mutation failure is recorded as the result envelope's error with its request ID.

`getMutationStatus` returns `{found, receipt, error}`. For found=false, both other fields are null. For found=true, exactly one of receipt or recorded error is non-null. A missing receipt does not prove an in-flight request cannot commit. The operation does not replay or progress the mutation.

## 3. Complete operation inventory

All operations in this table are required. Inputs shown exclude common instance context and result envelopes. Client-only operations are still exposed by the supplied programmatic client and CLI. Backend plugin internals are not public agent APIs and do not require arbitrary CLI method invocation.

### 3.1 Context and instance operations

| API operation | CLI | Input | Result and effect |
| --- | --- | --- | --- |
| `generateId` | `id generate` | `{}` | `{id}`. Generate one UUIDv4, no persistence. |
| `getVersion` | `version` | `{}` | `{productVersion, apiVersion, schemaVersions, storageDrivers}`. |
| `getSchema` | `schema get` | `{operation?:name}` | Machine-readable JSON Schema for named operation or complete index, including settings and result types. |
| `resolveContext` | `context resolve` | Client selectors from section 6 | Effective manifest, instance ID when openable, default mailbox, value origins, and validation diagnostics. Read-only. |
| `createInstance` | `instance create` | `{instanceId, manifestFilePath, storage:{driver, options}, settings?:<partial settings>}` | `Instance`. Explicitly initialize storage and manifest. Same identity/intent recovers interrupted creation. Existing unrelated data is never overwritten. |
| `getInstance` | `instance get` | `{}` | `Instance`. Open existing scope and verify identity/schema. |
| `setInstanceSettings` | `instance configure` | `{requestId, expectedRevision?, settings:<partial settings>}` | `MutationReceipt`. Patch named settings atomically. Omitted values remain. |
| `getMutationStatus` | `mutation status` | `{requestId}` | Recorded outcome or found=false, read-only. |

`getVersion` returns productVersion as a release string, apiVersion as integer 2, schemaVersions as supported persistent-schema integers, and storageDrivers as supported driver name strings. `getSchema` returns `{apiVersion:2, operations, notifications, storageDrivers}`. Operations maps each requested API name to `{input:<JSON Schema>, result:<JSON Schema>}`. StorageDrivers maps each shipped driver to its options schema. Each schema declares its dialect. `notifications` always contains the five closed version-1 schemas in section 4.2, including for single-operation queries. No operation's input/result semantics may be delegated to undocumented generated fields.

`resolveContext` accepts `{instanceManifestFilePath?, defaultMailboxId?, clientConfigFilePath?, format?:json|text, deadlineMs?}` as explicit client selectors, above ambient environment and selected file defaults. It returns `{instanceManifestFilePath, instanceId, defaultMailboxId, format, deadlineMs, origins, valid, diagnostics}`. Unresolved IDs/paths are null. Origins maps each setting to `explicit`, `environment`, `clientConfig`, or `default`. Diagnostics is an array of `{code, message, retryable?, outcome?, details?}`. Runtime storage-probe failures retain the common error envelope's normalized retryability, outcome, and bounded details. Ordinary selector-validation diagnostics need only code and message. Instance-bound CLI commands preserve these runtime fields in their failure envelope. It reports validation failure with valid=false without performing a mutating open/create. Other instance-bound operations fail on that invalid context rather than proceeding. For engine-step resolution, the caller selects its documented special deadline default; explicit values remain authoritative.

Storage `driver` names and `options` are provider-specific configuration, not opaque unchecked escape hatches. Every shipped driver MUST publish a closed input schema via `getSchema` and document location, credentials, durability, concurrency, and recovery assumptions. At least one durable local driver must ship. Backend-specific provisioning is outside ordinary agent messaging. A failed creation leaves a recognizable recoverable initialization record or no instance, never an apparently usable partial instance.

### 3.2 Mailbox and message operations

| API operation | CLI | Input | Result and effect |
| --- | --- | --- | --- |
| `createMailbox` | `mailbox create` | `{mailboxId}` | `{mailbox:<Mailbox>, created:<boolean>}`. Exact repeat opens that mailbox without resetting it. |
| `getMailbox` | `mailbox get` | `{mailboxId}` | `Mailbox` plus effective modes/evaluation timestamp. Unknown ID errors. |
| `listMailboxes` | `mailbox list` | `{limit?, cursor?}` | `Page<Mailbox>`, registration order. |
| `sendMessage` | `send` | `{messageId, body, recipientAddresses:[Address], senderMailboxId?:ID, replyAddress?:Address\|null, inReplyToMessageId?:ID\|null, inReplyToOriginInstanceId?:ID, quiet?:boolean, bypassFocus?:boolean}` | `SendResult`, with independent recipient acceptance. |
| `getSendStatus` | `send status` | `{messageId}` | `{found, sendResult}`. Result is null when found=false. Body-free, no progress of unresolved destinations. |
| `listInboxMessages` | `inbox list` | `{mailboxId, originInstanceId?:ID, noticeId?:ID, readState?:any\|unread\|read, placement?:inbox\|archived\|any, limit?, cursor?}` | `Page<MessageMetadata>`. Defaults any read state and inbox placement. Optional noticeId restricts membership as specified below. |
| `getInboxMessage` | `inbox get` | `{mailboxId, messageId, originInstanceId?:ID}` | `Message`, no state change. |
| `resolveReply` | `inbox reply-route` | `{mailboxId, messageId, originInstanceId?:ID}` | `{recipientAddresses:[Address], inReplyToMessageId, inReplyToOriginInstanceId}`. Uses the explicit reply address or falls back to the sender. Does not send. |
| `setReadState` | `inbox mark-read` or `inbox mark-unread` | `{requestId, mailboxId, messageIds, originInstanceId?:ID, readState:read\|unread, expectedRevisions?}` | `MutationReceipt`. Atomic selected set. |
| `setPlacement` | `inbox archive` or `inbox restore` | `{requestId, mailboxId, messageIds, originInstanceId?:ID, placement:inbox\|archived, expectedRevisions?}` | `MutationReceipt`. Atomic selected set. |
| `deleteInboxMessages` | `inbox delete` | `{requestId, mailboxId, messageIds, originInstanceId?:ID, expectedRevisions?}` | `MutationReceipt`. Atomic selected set, irreversible through public retrieval. |

`inbox mark-read` and `inbox mark-unread` select `read` and `unread` respectively. `inbox archive` selects `archived` and `inbox restore` selects `inbox`. A command with a fixed value MUST reject contradictory JSON input.

For `listInboxMessages`, `noticeId` is the attempt ID from a notification payload for this instance/mailbox. It selects exact admission membership, not every currently due item or every item with bypass intent. Return current metadata for retained members matching the requested filters, in acceptance order. The upper position is the maximum captured member position. There is no body, automatic read mutation, or scheduling effect. Read/archive/deletion can shrink the filtered result. Selecting `readState=any` and `placement=any` permits inspection of all retained members, including ones whose state has since changed. A later generation of the same retained item remains inspectable without being treated as newly covered by the old attempt.

The cursor binds noticeId in addition to the usual context, filters, page size, and position. An omitted noticeId on a continuation inherits the cursor's selection. Explicit disagreement is `CURSOR_INVALID`. Without a cursor, omission means an ordinary inbox scan. Membership must remain available at each page's observation point. Unknown/pruned membership returns `NOTICE_UNAVAILABLE` even if current mailbox contents might appear to reconstruct it. A retained, valid membership with no current matches returns an empty page rather than that error. A separate scan without noticeId/cursor is the explicit general inbox fallback.

`messageIds` is a nonempty, deduplicated set within one mailbox. There is no implicit query-selector mutation or ambiguous `--all`. A consumer can list and select a bounded set, or operate on the mailbox notification scope as below. Expected revisions for already-deleted items are checked against their retained terminal revision when deleting again.

### 3.3 Notification controls and routes

`NotificationScope` is `{kind:"mailbox", mailboxId}` or `{kind:"messages", mailboxId, messageIds, originInstanceId?:ID}`. It never silently expands to other mailboxes or future items for a message selection.

| API operation | CLI | Input | Result and effect |
| --- | --- | --- | --- |
| `setNotificationMode` | `notification snooze`, `notification mute` or `notification resume` | `{requestId, scope:<NotificationScope>, notificationMode:<NotificationMode>, expectedRevision?, expectedRevisions?}` | `MutationReceipt`. Use expectedRevision for mailbox scope, expectedRevisions for message scope, never both. |
| `setFocus` | `focus enable` or `focus disable` | `{requestId, mailboxId, enabled, allowBypass?:boolean, expectedRevision?}` | `MutationReceipt`. Omitted bypass choice preserves current setting. |
| `getRoute` | `notification route get` | `{mailboxId}` | `{configured, route}` with redacted action/environment secrets. Absence is not an unknown-mailbox error. |
| `configureRoute` | `notification route configure` | `{requestId, mailboxId, action:<NotificationAction>, includeEffectId?:boolean, uncertainOutcomePolicy?:"retry"\|"hold", scheduleOverrides?:<partial schedule>, expectedRevision?}` | `MutationReceipt`. New route starts disabled. Updating a route preserves enabled state. Replaces action, override set, effect ID option (default `false`), and uncertainty policy (default `retry`). Validates before commit. Preserves any existing hold. |
| `setRouteEnabled` | `notification route enable` or `notification route disable` | `{requestId, mailboxId, enabled, expectedRevision?}` | `MutationReceipt`. Requires a configured route. Enabling reconciles. Disabling does not reset controls or progress. |
| `retryNotifications` | `notification retry` | `{requestId, mailboxId, expectedRevision?}` | `MutationReceipt`. Validate route, clear a repairable block, prompt evaluation. Does not bypass controls, cooldown, or an uncertain-outcome hold. |
| `signalNotificationReady` | `notification ready` | `{requestId, mailboxId, attemptId, expectedRevision?}` | `MutationReceipt`. Request one paced check for the latest busy refusal on the same route revision before its fallback deadline. Use the refused notice ID as `attemptId`. |
| `resolveNotificationHold` | `notification hold resolve` | `{requestId, mailboxId, attemptId, routeRevision, expectedRevision}` | `MutationReceipt`. All fields required. Match the held attempt ID and original route revision, plus the current route revision. Releases only that hold and prompts current-state reevaluation. |
| `getNotificationStatus` | `notification status` | `{mailboxId, messageIds?:[ID], originInstanceId?:ID}` | Status described in section 4. No mutation or attempt. |
| `listNotificationAttempts` | `notification attempts` | `{mailboxId, messageId?:ID, originInstanceId?:ID, limit?, cursor?}` | `Page<Attempt>`, bounded retained history, with an explicit retention boundary. |

`notification mute` sets `muted`, `notification snooze` sets `snoozed`, and `notification resume` sets `active`. When using flags, provide `--scope mailbox` or `--scope messages` and an explicit `--mailbox`. Mailbox scope governs current and future arrivals. Message scope requires one or more `--message-id` values. Snoozing requires `--until` with an absolute future instant. Resuming one scope leaves the other unchanged.

These controls affect notifications only. Messages still arrive, remain visible, and retain their placement and read state. The focus commands set `enabled` independently. Omission of `--allow-bypass` preserves `allowBypass`. A `--quiet` send starts with muted message notifications and cannot also specify `--bypass-focus`.

### 3.4 Engine operations

| API operation | CLI | Input | Result and effect |
| --- | --- | --- | --- |
| `getEngineStatus` | `engine status` | `{}` | Ownership, last heartbeat/reconciliation, active count, blocked route count, current execution status and observation timestamp. |
| `startEngine` | `engine run` | `{inspectionExecutableFilePath?}` | Foreground long-running engine handle. Starts no recipient agent directly and changes no opt-in settings. Handle supports graceful stop. |
| `stepEngine` | `engine step` | `{inspectionExecutableFilePath?, maxAttempts?:integer}` | `EngineStepResult` defined below. Default one total attempt, maximum the larger of the configured notification and outbox concurrency limits (at most 256). Bounded by call budget and action deadlines. |

Run and step coordinate through the same scheduler ownership protocol. Invoking step against another active exclusive owner returns `ENGINE_BUSY` rather than bypassing it. A long-running API handle exposes `stop()` and completion status. `stop()` requests shutdown and returns the same finalized result promise as `completion`, including any owned-store cleanup failure. The CLI exposes graceful stop using ordinary interrupt/termination signals. A stop ends this engine execution only. It is not a persisted disable-notifications command. Engine lifecycle controls do not require mutation request IDs because they do not express replayable user changes to message/control state. Internal attempts still have durable identities.

`inspectionExecutableFilePath` is an absolute executable path. The CLI fills it with its own installed executable, or an explicit `--inspection-cli` override. The programmatic engine permits omission. An absent or unusable executable skips command routes before admission. A supplied relative path fails input validation. The verified instance context supplies the manifest path. Only command notices include these paths.

`startEngine(context, input?, options?)`, `stepEngine(context, input?, options?)`, and the fourth argument of `execute("stepEngine", input, context, options)` accept host registrations. `options.handlers` and `options.credentialProviders` are records mapping IDs to trusted functions. Each invocation takes a snapshot of the registrations. These are host capabilities outside operation JSON. The CLI never loads handler modules. Both CLI engine commands accept repeatable `--credential-file <reference>=<absolute-path>` alongside JSON. References must be unique. File contents supply a bearer token for each attempt, with one optional trailing LF or CRLF.

The current owner skips enabled routes that lack a required capability. A CLI owner still holds the exclusive lease. Stop it and start an embedding host to run registered handlers.

The foreground engine builds `handle.started` and the CLI's `started` observation from the acquisition transaction, after recovery and lease assignment. It uses the acquisition time for `observedAt` and exposes the snapshot only after commit succeeds. The observation identifies the owner that acquired the lease even if ownership changes before the caller receives it. It guarantees neither current ownership nor completed reconciliation or delivery.

An acquisition failure includes `details.startupPhase="acquisition"`, `acquisitionOutcome=notCommitted|unknown`, `expectedOwnerId`, `expectedOwnerEpoch`, and `statusOperation="getEngineStatus"`. If observation construction fails before commit, storage rolls back the acquisition. Only a proven `noEffect` result establishes `notCommitted`. An ambiguous commit remains `unknown` with a null expected epoch. The expected owner identifies this invocation. Inspect `getEngineStatus` for a fresh observation.

After confirmed acquisition, engine-loop and bounded-step failures report `acquisitionOutcome="committed"` and outcome `unknown` without a startup phase. This includes a failed first settings read before any attempt starts. An unreleased lease expires normally. An immediate retry can return `ENGINE_BUSY`.

`EngineObservation` is `{status, observedAt, ownerId, ownerEpoch, lastHeartbeatAt, lastReconciliationAt, lastReconciliationOwnerEpoch, activeAttemptCount, outboxActiveAttemptCount, blockedRouteCount, inspectionExecutableFilePath, skippedRoutes}`. Status is `running`, `stopped`, or `unknown`. Owner and time/path fields are nullable when unavailable. Counts are nonnegative integers or null if unavailable. A stale heartbeat yields unknown, never proof that a process has stopped. The release's ownership mechanism defines and exposes its heartbeat staleness threshold. An explicit clean shutdown can record stopped. `getEngineStatus` returns this shape.

`skippedRoutes` lists `{mailboxId, routeRevision, reason}` for the observed engine epoch. Reasons are `missingHandler`, `missingCredentialProvider`, and `missingInspectionExecutable`. Omit entries for superseded revisions. Refresh on acquisition and evaluation, including when all slots are occupied. Step and stop report their own release snapshot. After release or expiry these entries are historical. Only a running owner's matching entries gate notification status. Skipped work can remain due with no timed evaluation, no attempt, and no change to failure or readiness state.

A successful reconciliation records `lastReconciliationAt` and `lastReconciliationOwnerEpoch` together. The epoch is a decimal string. It can belong to a previous owner until the new owner reconciles. Return null when attribution is unavailable. Never infer attribution from timestamp ordering.

`EngineStepResult` is `{reconciled, attemptsStarted, attemptsSettled, outboxAttemptsStarted, outboxAttemptsSettled, uncertainAttemptIds, remainingDue, nextEvaluationAt, stoppedReason, engineObservation}`. Reconciled is a boolean indicating whether the bounded pass finished. Attempt counts are nonnegative integers covering both lanes. `outboxAttemptsStarted` and `outboxAttemptsSettled` count only attempts to deliver outbox messages. `uncertainAttemptIds` identifies admitted but unresolved attempts from either lane, and remainingDue is boolean or null if not fully evaluated. NextEvaluationAt is a nullable timestamp. StoppedReason is `idle`, `waiting`, `attemptLimit`, or `budget`. Waiting means work is retained but nothing is admissible now. Step does not wait for future due/cooldown times, and a clean step release does not create a new recovery floor. Its default budget is 60000 ms unless explicitly overridden. A step admits no action unless its full action deadline plus 1000 ms fits the remaining budget. If the budget nevertheless expires, cancel outstanding invocation work and preserve admitted uncertain records. If even result persistence cannot be established, return a top-level unknown error with available attempt IDs. Neither a timeout nor cancellation implies rollback.

### 3.5 Outbox, transport, and restoration

| Operation | CLI | Input and result |
| --- | --- | --- |
| `listOutboxMessages` | `outbox list` | `{mailboxId, destination?:{instanceId,mailboxId}, outcome?, dispatchState?, limit?, cursor?}`. Returns a metadata page, including completed history. |
| `getOutboxMessage` | `outbox get` | `{mailboxId,messageId}`. Returns `{metadata,contentAvailable,body}`. Pruned content has false and null. |
| `cancelOutboxMessage` | `outbox cancel` | `{requestId,mailboxId,messageId,expectedRevision?}`. Returns an ordinary mutation receipt. Cancellation is irreversible and does not retract in-flight effects. |
| `pruneOutboxMessage` | `outbox prune` | Same input fields as cancellation. Removes eligible retained sender content, preserving correctness facts. |
| `configurePeer` | `peer configure` | `{requestId,instanceId,recoveryGeneration,endpointUrl,credentialFilePath,expectedRevision?}`. Returns a receipt. URLs use HTTPS except literal loopback HTTP. |
| `getPeer` | `peer get` | `{instanceId}`. Returns `{configured,peer}` without credential contents. |
| `startTransportServer` | `transport serve` | `{port,host?,authorizedOrigins:[{instanceId,credentialFilePath}],tls?:{keyFilePath,certificateFilePath}}`. Default host is `127.0.0.1`. CLI lifecycle emits started/stopped envelopes. Core `startTransportServer(context,input)` returns started/stop/completion handles. The bounded `execute` dispatcher refuses lifecycle operations. |
| `restoreInstance` | `instance restore` | `{sourceManifestFilePath,targetManifestFilePath,targetDatabaseFilePath}`. Create a quarantined copy of an Agent Mail backup in a new recovery generation. |

Restoration bypasses ambient instance selection. Use absolute paths and stop source writers first. It preserves the source, refuses existing target artifacts, invalidates cursors, and returns `{instance,targetManifestFilePath,targetDatabaseFilePath,quarantined:true}`. No operation clears quarantine.

`sendMessage` requires `recipientAddresses` and accepts an optional `replyAddress`. Every address uses `{instanceId, mailboxId}`, including for local delivery. Received metadata exposes `replyInstanceId` and `replyMailboxId`. The message reference is `{originInstanceId, messageId}`. For correlation, pair `inReplyToMessageId` with `inReplyToOriginInstanceId`. An omitted origin defaults to the local instance. Recipient get, control, status, and attempt filters accept `originInstanceId`. Each selected set uses one origin. List metadata can include multiple origins. `resolveReply` returns qualified recipients and correlation.

CLI `--to` and `--reply-to` accept `instance/mailbox` or local shorthand. `--origin-instance` scopes recipient selections. `--in-reply-to-origin` qualifies correlation. Outbox `--destination`, `--outcome`, and `--dispatch-state` express filters. Complete JSON input exposes the same capabilities without lossy string assembly.

`getSendStatus` looks up a send by message ID at its origin without requiring a mailbox, reading the body, or advancing delivery. `outbox list` includes completed sends. Use `--outcome unresolved` to narrow the list to sends with unresolved acceptance. Outbox metadata includes addresses, correlation, body size, per-recipient outcomes, scheduling, revision, cancellation, and content availability.

Engine step additionally returns `outboxAttemptsStarted` and `outboxAttemptsSettled`. Its overall attempt budget is shared fairly between notification and outbox lanes, while each lane keeps its own concurrency limits. Engine busy diagnostics preserve structured ownership reasons and original storage errors as specified in the outbox contract.

## 4. Route, status, and delivery shapes

### 4.1 Route

`Route`: `{mailboxId, enabled, revision, action, includeEffectId, uncertainOutcomePolicy, uncertainHold, readiness, scheduleOverrides, effectiveSchedule, blocked, lastBlockEvidence?, progress}`.

- `includeEffectId` is a boolean. Omission and `false` have the same configuration intent. Changing this option increments the route revision.
- `uncertainOutcomePolicy` is `retry` or `hold`. Omitted configuration defaults to `retry`. Each attempt uses the policy in effect at admission.
- `uncertainHold` is null or `{attemptId, routeRevision, since, code}`. Its revision identifies the causing attempt, not a later configuration. Route configuration, enablement, and explicit retry do not clear it. Resolution requires this cause plus the current `revision` as `expectedRevision`.
- `readiness` is null or `{attemptId, routeRevision, signaledAt}` for the current busy window. A null `signaledAt` means the receiver can signal. A timestamp means the check is pending. The signal changes progress without incrementing the configuration revision. `nextEvaluationAt` can precede the preserved `retryNotBefore` deadline.
- `blocked` is null or `{code, message, since, routeRevision}`.
- `lastBlockEvidence` is optional and contains null or `{code, message, since, routeRevision, attemptId, position}`. It records the last block for diagnosis even after repair.
- `progress` contains `lastAdmissionAt`, `retryNotBefore`, `consecutiveFailures`, `activeAttemptId`, and the earliest currently known due time. These are observations, not writable policy fields.
- Public getters show environment variable names but redact their values and secret storage options. They do not need a public secret-export operation. Configuration setters accept exact values from a trusted caller.
- A route revision changes on action, overrides, effect ID option, uncertainty policy, enablement, or hold resolution changes. An unrelated item/control update has its own revision.

`NotificationAction` is exactly one of the following closed shapes. Configuration and repair validate the stored description without requiring host registrations. Changing the action increments the revision and replaces the binding. Compare complete JSON by value, including handler input. Missing command environment and `{}` are equivalent. Receipts, route getters, and status expose nonsecret action configuration. Never put credentials into a URL, reference, or handler input.

**Command** uses `{kind:"command", executableFilePath, arguments, workingDirPath, environment?}`. Paths are absolute. Arguments is an array of literal strings. Environment is a map of string names to string values, applied over the engine's inherited environment. The release MUST document inherited environment use. Environment is trusted configuration and must not derive from message text. The action must not invoke a shell implicitly.

**HTTP** uses `{kind:"http", url, credentialRef?:ID, allowInsecureLoopback?:boolean}`. Use an absolute HTTPS URL of up to 2048 printable ASCII characters without spaces, backslashes, userinfo, query, fragment, or port zero. Only `allowInsecureLoopback:true` permits plain HTTP, limited to literal `127.0.0.1` and `[::1]`. A credential provider receives `{signal, deadlineMs}` and returns a bearer token or a promise for one. Return `null` for a configuration fault or throw for a transient lookup failure. An invalid token blocks the route. See [HTTP delivery](../notification-http.md) for token syntax and redaction.

**Handler** uses `{kind:"handler", name:ID, input?:JSON}`. Input is limited to 16384 canonical UTF-8 bytes. A handler receives `(notice, {input, signal, deadlineMs})`. Omitted input is `undefined`. JSON null is distinct. The engine supplies an isolated snapshot, an `AbortSignal`, and the remaining milliseconds. Return a handler result or a promise for one. The engine cannot preempt synchronous code. Honor cancellation, keep the event loop free, and allow for a late invocation overlapping a retry. See [section 9](specification.md#9-generic-delivery-action) for timeout and lease-loss behavior.

`getNotificationStatus` returns:

- `mailboxId`, `evaluatedAt`, configured and effective mailbox mode, and focus.
- Route configured/enabled/blocked state, redacted effective configuration, and engine observation.
- Counts of retained unread inbox items, eligible items, and currently due items. Counts can be `null` with `countsComplete=false` when a bounded scan has not completed. Never substitute zero for unavailable data.
- `gateReasons`, `nextEvaluationAt`, `retryNotBefore`, and active attempt details when any.
- If message IDs were selected, one `MessageNotificationStatus` per ID: `{originInstanceId, messageId, retained, readState, placement, configuredMode, effectiveMode, eligible, dueAt, gateReasons, generation, repeatStage}`. Missing/unknown items have explicit status instead of being silently omitted.

The exact top-level shape is `{mailboxId, evaluatedAt, configuredMode, effectiveMode, focus, route, engineObservation, counts, countsComplete, gateReasons, nextEvaluationAt, retryNotBefore, activeAttempt, messages}`. Route is the redacted Route or null. Counts is `{unreadInbox, eligible, due}`, each nonnegative integer or null. Messages is null if no selection was requested, otherwise the selected status array. ActiveAttempt and time fields are nullable. A non-retained selected status has readState, placement, mode, dueAt, generation, and repeatStage null, eligible=false, and a deleted or notFound reason. Generation is a decimal string when present. RepeatStage is a nonnegative integer. The effective mode is `active`, `muted`, or `snoozed` with an absolute deadline. Mailbox and selected-item modes are shown independently.

Gate reasons are `deleted`, `notFound`, `read`, `archived`, `messageMuted`, `messageSnoozed`, `mailboxMuted`, `mailboxSnoozed`, `focused`, `routeAbsent`, `routeDisabled`, `routeBlocked`, `uncertainHold`, `notDue`, `cooldown`, `attemptActive`, `recoveryBlocked`, `missingHandler`, `missingCredentialProvider`, `missingInspectionExecutable`, and `engineUnavailable`. A held route reports `uncertainHold` and no next evaluation time, without changing item eligibility. A restored instance reports `recoveryBlocked` and no next evaluation time. Quarantine prevents notification admission and invocation without changing item eligibility, repeat progress, or retained attempt history. Eligibility is the item/control/focus predicate, so route/scheduling reasons may be present while `eligible=true`.

### 4.2 Notice payload

The `notifications` schemas are published through `getSchema` and `schema get`. The core exports the following types and validators. Validators return a validated JSON snapshot or throw `AgentMailError` with `INVALID_INPUT`. Use `parseJson` for text to catch duplicate keys. Standard schema constraints are supplemented by the JSON profile, absolute paths, URL parsing, matching inspection selectors, `x-maxCanonicalBytes` for input, and `x-maxUtf16Length` for result diagnostics.

| Schema | Type | Validator | Use |
| --- | --- | --- | --- |
| `notice` | `Notice` | `validateNotice` | Handler argument and HTTP POST body |
| `commandNotice` | `CommandNotice` | `validateCommandNotice` | Command stdin, including the exact inspection vector |
| `actionResult` | `ActionResult` | `validateActionResult` | Optional structured command stdout |
| `handlerResult` | `HandlerResult` | `validateHandlerResult` | Explicit result with optional `version:1` |
| `httpAcknowledgment` | `HttpAcknowledgment` | `validateHttpAcknowledgment` | Structured result with required `version:1` and `noticeId` |

The common notice contains these fields. Only the command variant adds `inspectionCommand`.

| Field | Meaning |
| --- | --- |
| `version` | `1`. |
| `noticeId` | Same unique identity as the attempt ID. |
| `effectId` | Optional opaque ID for [consecutive retries of one batch](specification.md#optional-batch-effect-ids). Present only when enabled at admission. |
| `instanceId`, `mailboxId` | Explicit scoped destination. |
| `createdAt`, `deadlineAt` | Attempt times. |
| `eligibleCount` | Number of covered due eligible items. Positive and bounded by coverage limit. |
| `focusBypass` | True only if this attempt was admitted during focus under allowed bypass intent. |
| `text` | Compact availability cue, no body, sender quote, generated summary, or unbounded ID list. |
| `inspectionCommand` | Command only. `{executable, arguments}` identifying the actual configured CLI and explicit instance/mailbox, this noticeId, unread filter, and inbox placement. Uses `agent-mail inbox list --instance <manifest> --mailbox <mailboxId> --notice-id <noticeId> --read-state unread --placement inbox`. |

The release MUST provide a usable inspection command for its installation. The instance manifest and CLI path used in this cue are configured execution locations, not secrets or authentication. A command action forwarding to a remote host must translate the cue if those local paths do not apply there. It cannot advertise cross-host retrieval without that consumer configuration.

HTTP and handler notices identify coverage by `instanceId`, `mailboxId`, and `noticeId`. Their text directs the receiver to inspect that coverage and mark read explicitly. No local paths or access grants are included. Integrations authorize each lookup, use the exact qualified membership to select bodies, and surface `NOTICE_UNAVAILABLE` after expiry. A separate unread scan may include quiet work.

The command text is `Agent Mail: unread messages are waiting. Use the supplied inspection command to list the messages covered by this notice. Retrieve selected messages and mark read explicitly, or snooze/mute notifications.` This is a cue, not full usage instruction or a body dump. The structured count is authoritative only for attempt coverage at admission and can be stale by presentation time. A valid inspection may return fewer matches after read/archive/deletion. If coverage is no longer retained, the command returns `NOTICE_UNAVAILABLE` and explains how to start a separate general inbox scan. It never substitutes that scan automatically.

Structured action output is `{version:1, outcome:submitted|temporaryFailure|busy|uncertain|blocked, code?:string, message?:string}`. Stdout must contain exactly one result object plus whitespace or be empty/whitespace-only. Logs belong on stderr. Code and message are bounded at 128 and 2048 UTF-16 code units respectively. Extra lines, extra objects, unknown fields, invalid versions, and truncated JSON are malformed output.

Only the engine may record `canceledBeforeInvocation`. The handler's valid result attests to its own handoff. A throw or invalid result is `uncertain`. The HTTP action accepts only HTTP 200 with complete uncompressed UTF-8 JSON matching `httpAcknowledgment` and the current notice ID. Bound headers and body separately at 8192 bytes. Acknowledge each new ID even when deduplicating by effect ID. Store local diagnostics only. A known pre-send transient failure is retryable. Lost, malformed, mismatched, oversized, or status-only responses after possible submission are uncertain. The command retains its own exit and output precedence.

| Process evidence | Output | Final observation |
| --- | --- | --- |
| Spawn never occurred because configuration/executable is invalid | Any | Blocked. |
| Timeout, signal termination after invocation, cancellation after invocation, or lost result | Any | Uncertain. |
| Exit zero | Empty | Submitted. |
| Exit zero | Valid structured result | Its stated outcome. |
| Nonzero exit | Valid busy, blocked, or uncertain result | Its stated outcome. |
| Nonzero exit | Submitted, temporaryFailure, or empty | TemporaryFailure, with contradiction diagnostic if submitted was claimed. |
| Known exit zero/nonzero | Malformed/truncated output | Fall back to exit evidence (submitted/temporaryFailure) and add diagnostic. |

An output diagnostic never proves model receipt and cannot execute instructions. Captured stderr alone does not select an outcome.

`Attempt`: `{attemptId, effectId?, mailboxId, position, routeRevision, ownerEpoch, admittedAt, deadlineAt, settledAt, outcome, code, diagnostic, diagnosticTruncated, coveredCount, staleResult}`. Position is an immutable decimal admission-order position per mailbox, continuing across route revisions. SettledAt, outcome, code, and diagnostic may be null while active. The [attempt outcomes](specification.md#83-attempt-outcomes) include explicit `busy` refusals. A true `staleResult` prevents changes to repeat progress, backoff, and blocking. An uncertain attempt can still establish a hold after a pause or a timing or policy change if the same action remains bound to its active slot. See [uncertain-outcome holds](specification.md#84-uncertain-outcome-holds). The public attempt row need not expose internal storage keys or every covered ID. Retained admission membership supports listInboxMessages with noticeId, which returns current metadata for still-retained members matching the filters. Active/recovery records additionally retain exact generation/control coverage internally. Neither inspection surface is a message receipt feed.

An optional `messageId` on `listNotificationAttempts` (CLI `notification attempts --message-id ID`) matches exact admission membership for the selected mailbox. Return the unchanged attempt rows, including active attempts with null outcomes and settled attempts across route revisions and work generations. Current message state or deletion does not affect matching. Unknown IDs return ordinary empty pages. Do not retrieve message bodies or infer current delivery/read state.

The cursor binds the message selector. Omitted selectors inherit it, and explicit mismatches return `CURSOR_INVALID`. Adding a selector to an unfiltered cursor is also a mismatch. Without a cursor, omission preserves the unfiltered query. The limit bounds scanned attempt candidates, so empty filtered pages may still have a next cursor. New admissions above the original upper attempt position require a new scan.

Attempt pages extend Page with `earliestRetainedPosition` and `historyTruncated`, a nullable position and boolean. Both describe the selected mailbox's entire retained attempt history, independent of message filtering, page position, or an empty result. No retained match is not proof of no historical attempt. Pruning may create gaps, and older cursors continue forward over retained records with historyTruncated=true when coverage has been lost. They never pretend the remaining records form a complete historical audit. Public mailbox/inbox list cursors instead use their retained-state contract. When any cursor is supplied, omitted filters/page size inherit the cursor's bound values. Explicit values must agree.

## 5. Errors and caller recovery

| Code | Effect and recovery |
| --- | --- |
| `INVALID_INPUT`, `LIMIT_EXCEEDED`, `UNSUPPORTED_VERSION` | Request has no new effect. Correct input with a new logical identity if a prior identity was already bound to different intent. |
| `INSTANCE_REQUIRED`, `INSTANCE_NOT_FOUND`, `INSTANCE_MISMATCH` | No fallback or implicit creation. Select the intended instance. |
| `SCHEMA_UNSUPPORTED`, `STORAGE_UNSUPPORTED` | Check the selected driver and schema, including the journal and body size index. A foreign SQLite application ID fails first with `INSTANCE_MISMATCH`. |
| `MAILBOX_NOT_FOUND`, `MESSAGE_NOT_FOUND`, `OUTBOX_MESSAGE_NOT_FOUND` | The selected mailbox, inbox copy, or outbox message is missing, respectively. Recipient errors during a send follow the per-recipient rules. |
| `OUTBOX_MESSAGE_ACTIVE` | Retain the body while dispatch still needs it. Check send status before deciding whether to cancel. |
| `NOTICE_UNAVAILABLE` | Read-only lookup returns outcome=noEffect, retryable=false, CLI exit 2. Exact membership is unknown or no longer retained for this instance/mailbox, including expiry between pages. Does not assert that messages were deleted or read. The caller may deliberately start an ordinary inbox scan. |
| `INTENT_CONFLICT` | Identity was already bound to another intent. Do not reinterpret it. |
| `NOTIFICATION_ATTEMPT_PENDING` | The matching attempt is still active on this route revision. Retry the same request after settlement. No receipt is recorded. CLI exit 5. |
| `NOTIFICATION_READINESS_CONFLICT` | No matching unsignaled busy refusal is available. The window may have closed, changed, or already been used. No early check is requested. CLI exit 2. |
| `NOTIFICATION_HOLD_CONFLICT` | The selected hold is absent or its attempt ID/original revision differs. Inspect current route state and use a new request identity for a deliberate resolution. |
| `REVISION_CONFLICT` | Conditional mutation made no effect. Inspect current state and use a new request identity for a deliberate new command. |
| `CURSOR_INVALID` | Restart a scan with explicit filters. Do not silently reset position. |
| `ROUTE_NOT_CONFIGURED`, `CONFIG_INVALID`, `ACTION_BLOCKED` | Fix route/configuration through public commands. Messages remain retained. |
| `ENGINE_BUSY` | Ownership observation prevents execution. Structured reason distinguishes an active competitor, expired own lease, changed owner/epoch, or missing valid lease. Inspect the observation and use ordinary acquisition, never force ownership. |
| `STORAGE_UNAVAILABLE`, `STORAGE_FULL`, `DEADLINE_EXCEEDED` | Retry with the same identity after inspecting outcome evidence. Timeout/full storage alone is not proof that earlier effects did not commit. |
| `INTERNAL_ERROR` | Preserve identity, inspect status, and report diagnostics. Do not automatically manufacture a new send. |

`retryable` advises whether repeating identical input could progress after a transient condition. It never tells the caller to change retry identity. Per-recipient accepted/rejected/unresolved remains authoritative for send results. A call error with `outcome=unknown|partial` must include every recoverable known outcome or a status-query cue.

## 6. CLI behavior and ergonomics

### 6.1 Canonical command input

Every mapped bounded command MUST accept `--input @<absolute-file-path>` or `--input -` containing exactly its operation input JSON. This is the complete, lossless way to access all API fields. The command hierarchy in the tables is normative, not a suggested subset. It makes every required API reachable even when a particular convenience flag is absent.

The CLI MUST also provide ordinary flags for common agent operations:

| Input | Required flags |
| --- | --- |
| Context | `--instance`, `--mailbox`, `--config`, `--format json\|text`, `--deadline-ms`. |
| Identities | `--message-id`, `--request-id`, `--mailbox-id` for explicit creation. |
| Sending | Repeatable `--to`, `--from`, `--reply-to`, `--in-reply-to`, `--in-reply-to-origin`, `--quiet`, `--bypass-focus`. |
| Body | Exactly one of `--text`, `--text-file`, `--body-json`, `--body-file`. A file value `-` reads stdin. |
| Listing | `--read-state any\|unread\|read`, `--placement inbox\|archived\|any`, optional `--notice-id` for inbox listing, optional singular `--message-id` for attempt history, `--limit`, `--cursor`, and `--pages <count\|all>`. |
| Selected mutations | Repeatable `--message-id`, `--request-id`. Advanced expected revisions may use JSON input. |
| Notification mode | `--scope mailbox\|messages`, `--until` for snooze, selected IDs for messages. |
| Focus | `focus enable` or `focus disable` with optional `--allow-bypass true\|false`. |
| Receiver readiness | `--request-id`, `--mailbox`, and `--attempt-id`. Optional `--expected-revision`. |
| Hold resolution | `--request-id`, `--mailbox`, `--attempt-id`, `--route-revision`, and `--expected-revision`, all required. |
| Engine step | `--max-attempts`. |

Do not mix operation fields supplied by JSON input with operation-specific convenience flags. That ambiguity is `INVALID_INPUT`. Global context/format flags may accompany JSON input. A mailbox in JSON must agree with an explicit `--mailbox` if both are supplied. Otherwise explicit operation input outranks default mailbox resolution. A command with fixed fields rejects contradictory JSON. Examples include `focus enable` with `enabled:false` and `inbox mark-read` with `readState:"unread"`. The engine inspection-executable default is a documented CLI execution-context default and can accompany JSON input when omitted there, but an explicit contradictory override fails. Help MUST explain these rules and show lossless file/stdin input.

Caller-known IDs are required before mutating dispatch. The CLI MUST NOT silently generate an ID only after beginning a send. `id generate` supports preparation, and wrappers may offer a documented prepare operation later. Automatic IDs are not part of this contract. A text-file body is encoded as a JSON string exactly, including its trailing newline. JSON body files use value semantics and the canonicalization rules.

`mailbox list`, `inbox list`, `outbox list`, and `notification attempts` accept `--pages <count|all>` to invoke the core traversal helper. The value MUST be a positive safe integer or the literal `all`. A numeric count maps to the SDK's `maxPages`; `all` omits that cap. Omission preserves the ordinary one-page call. This is an adapter control and MAY accompany `--input`; it MUST NOT enter operation JSON. Other commands reject this flag.

Traversal streams one existing envelope per page as newline-delimited JSON, or renders each page separately in text mode. Empty pages and terminal empty pages remain visible. The CLI MUST wait for output acceptance before requesting another page and stop further reads on output failure. A failed page uses the existing error exit mapping. An intentional page cap exits zero but retains a non-null continuation cursor when incomplete. Consumers MUST check both success and the cursor to determine completion. Default single-page commands, per-page limits, and per-call deadlines are unchanged.

### 6.2 Context and client configuration

`--config` or `AGENT_MAIL_CONFIG` selects a client JSON file. There is no automatic search. Its closed shape is `{version:1, instanceManifestFilePath?, defaultMailboxId?, format?, deadlineMs?}`. Paths are absolute. Missing explicit files fail. No client configuration means built-in formatting/deadline defaults and no implicit instance.

For each selector/setting: explicit CLI value, then its named environment variable, then selected client configuration, then built-in default. Supported environment variables are `AGENT_MAIL_INSTANCE`, `AGENT_MAIL_MAILBOX`, `AGENT_MAIL_CONFIG`, `AGENT_MAIL_FORMAT`, and `AGENT_MAIL_DEADLINE_MS`. A malformed higher-precedence value errors rather than falling back. Client deadlines are not durable instance policy: ordinary calls default to 30000 ms and allow 100-300000 ms. Engine step defaults to 60000 ms and allows 100-600000 ms so the maximum action deadline plus settlement time fits. Validation uses the selected operation's range. Engine run and transport serve have no bounded call deadline and reject an explicit `--deadline-ms`. Inherited deadline defaults do not terminate either lifecycle.

`context resolve` exposes chosen sources and normalized selectors without exposing credentials. For send, `--from` overrides the selected default sender. Omitted sender uses that same default in both convenience and complete JSON input. An explicit null sender is invalid. The resolved sender must exist. The core uses only explicit input/context and does not resolve environment variables itself.

### 6.3 Output and exit status

Default CLI output is JSON for both terminals and pipes. `--format text` is an optional human presentation of the same result. Without `--pages`, bounded commands print exactly one result envelope to stdout with a trailing newline. Diagnostics go to stderr. ANSI colors and progress text MUST NOT corrupt JSON output. Help and schema output are available without engine execution.

| Exit code | Meaning |
| --- | --- |
| `0` | Bounded operation succeeded, and a send has all recipients accepted. Status/list/get observations also use zero even when they report waiting or blocked work. |
| `2` | Invalid input, configuration, unsupported version, missing resource, or definite refusal with no accepted destinations. |
| `3` | Send has a mixed terminal accepted/rejected result. |
| `4` | Unresolved or uncertain operation outcome. Inspect structured evidence and retain identity. |
| `5` | Operational failure known to prevent new effect, such as an engine ownership conflict or unavailable storage before dispatch. |

The structured result is authoritative, including outbox commitment, dispatch, and per-recipient acceptance. Nonzero send exit does not cancel committed delivery or justify a fresh-ID resend. `overall=unresolved` always exits 4 even if some destinations accepted. A completed unsuccessful mutation's error remains available through its request ID. Failure to write stdout after a commit must not roll back or imply the operation failed. Caller recovery uses identity.

`engine run` is long-running. In JSON mode it writes an initial engine-start observation and final stop result as newline-delimited envelopes with `operation=startEngine`, `requestId=null`, and `replayed=false`. Successful data is `{event:"started", engineObservation}` or `{event:"stopped", engineObservation, reason, uncertainAttemptIds}`. Stop reason is `requested`, `signal`, or `failure`. A failure follows the common envelope: ok=false, data=null, and the stopped observation is carried in error.details. Ordinary diagnostics go to stderr. A signal may prevent a final envelope, so durability cannot depend on it. Graceful requested stop exits zero, startup refusal follows ordinary error codes, and forced termination follows platform signal conventions.

### 6.4 API parity and cancellation

Programmatic operations accept the same explicit inputs, preserve call identities, and return equivalent typed results. Language-specific asynchronous handles may expose cancellation. Canceling a request stops waiting and requests cancellation, but does not promise rollback of committed or in-flight external effects. The caller must inspect or replay with the same identity.

The complete public contract excludes private storage adapter transactions and scheduler internals. There must be no essential mailbox, configuration, or notification control available only through a private library hook. A CLI parity test covers every operation and error family.

## 7. Configuration fields and validation

Instance `settings` has these defaults. A route's `scheduleOverrides` accepts only fields from `schedule`. The route's action is configured separately. Neither can change instance storage or message limits.

| Field | Default | Valid range or rule |
| --- | --- | --- |
| `limits.bodyBytes` | 1048576 | Integer 1-16777216. |
| `limits.recipientCount` | 1000 | Integer 1-10000. |
| `limits.selectionCount` | 1000 | Integer 1-10000. |
| `limits.pageSize` | 100 | Integer 1 through `pageSizeMax`. |
| `limits.pageSizeMax` | 1000 | Integer 1-10000. |
| `limits.retainedBodyBytes` | 268435456 | Integer 1-1099511627776, unique retained body bytes. |
| `limits.messageIdentityCount` | 100000 | Integer 1-10000000, qualified identity facts. |
| `delivery.parallelAttempts` | 8 | Integer 1-256. |
| `delivery.attemptDeadlineMs` | 30000 | Integer 100-300000. |
| `delivery.retryBaseMs` | 1000 | Integer 100-3600000. |
| `delivery.retryMaximumMs` | 300000 | Integer 100-86400000, at least base delay. |
| `delivery.jitterMinimumRatio` | 0.8 | Number 0.1-1. |
| `delivery.blockedCheckMs` | 60000 | Integer 1000-3600000. |
| `schedule.eventTargetMs` | 1000 | Integer 1-60000, evaluation target only. |
| `schedule.reconcileIntervalMs` | 5000 | Integer 100-300000. |
| `schedule.minimumIntervalMs` | 5000 | Integer 100-3600000. |
| `schedule.actionDeadlineMs` | 30000 | Integer 100-300000. |
| `schedule.repeatDelaysMs` | [30000,60000,120000] | Nonempty nondecreasing array, at most 16 entries, each 100-86400000. Last value repeats. |
| `schedule.failureDelaysMs` | [5000,15000,30000,60000,120000,300000] | Same array bounds. |
| `schedule.jitterMinimumRatio` | 0.8 | Number 0.1-1. Upper ratio fixed at 1. |
| `engine.parallelAttempts` | 8 | Integer 1-256. |
| `engine.coverageLimit` | 1000 | Integer 1-10000. |
| `engine.noticeBytesMax` | 16384 | Integer 1024-65536. |
| `engine.outputBytesMax` | 8192 | Integer 1024-65536 per stream. |
| `engine.attemptHistoryCount` | 100 | Integer 1-10000 most recent settled detailed attempts per mailbox across route revisions, plus active/recovery records. Exact notice membership shares this retention. |

These validation ranges are interface bounds, not tested throughput or safe capacity guarantees. Initial implementations must benchmark their supported deployments. Effective route schedules cannot override engine concurrency, storage, or notice resource limits. New configuration is evaluated for consistent values atomically before commit.

Already persisted due times and chosen jitter do not change merely because a schedule is edited. Subsequent schedules use the new values. Extending an invocation deadline affects later attempts, never an active one. Raising/lowering body limits affects new sends and current admissibility for unresolved destinations, never recorded terminal outcomes or retained content. Same-intent retries return terminal outcomes first and explicitly report any current inability to progress unresolved destinations. Lowering page maxima can invalidate an old cursor with `CURSOR_INVALID`, never silently reinterpret it.

## 8. Usage sequences

The following are command shapes, not executed commands. Instance manifests and endpoint commands are consumer-selected. Stable IDs are illustrative caller choices.

1. Create/open an instance explicitly, then create mailboxes with `mailbox create --mailbox-id researcher` and `mailbox create --mailbox-id coordinator` in that instance.
2. Send using `send --message-id update-001 --from researcher --to coordinator --text "The comparison is ready."`.
3. The recipient uses `inbox list --mailbox coordinator --read-state unread`, then `inbox get --mailbox coordinator --message-id update-001`.
4. It explicitly uses `inbox mark-read --request-id read-001 --mailbox coordinator --message-id update-001`, or mutes/snoozes by message scope without fetching the body.
5. For automatic notifications, configure a command, HTTP, or handler route with JSON input, enable that route, and run the supplied engine. The consumer does not implement retry timers.
6. While working with a human, use `focus enable --request-id focus-001 --mailbox coordinator --allow-bypass true`. Ordinary notices wait. A send with `--bypass-focus` can pass only that focus gate.
7. Disable focus with a fresh request ID. The engine evaluates current due work through the normal scheduler, respecting other controls and cooldowns.

All instance-bound examples require the same explicit instance selector or a deliberately configured environment/client setting. A request ID is reused only for recovery of that exact command, never for a different future action. Instructions accompanying the release MUST explain this, the difference between retrieval and marking read, and the duplicate-notice boundary.
