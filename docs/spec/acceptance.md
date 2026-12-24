# Agent Inbox acceptance criteria

This is the normative verification appendix to revision 9 of the [behavioral specification](specification.md) and [CLI/API contract](interface.md). Sections 2-9 preserve the prior 160 scenario identifiers with revised sender/identity expectations. Sections 12-14 cover outgoing delivery, uncertainty holds, and notification actions. Section 10 defines release evidence. Section 11 provides separate consumer integration guidance, not additional core conformance gates. No test is claimed to have passed merely because this document exists.

## 1. Verification approach

Use controlled clocks, deterministic injectable jitter, fault injection at persistence/external-action boundaries, and independently launched processes where process recovery is the behavior under test. Pure unit tests are insufficient for durable acceptance, ownership, command execution, and crash recovery.

Run the same core contract suite against every persistence driver advertised as conforming. Run CLI parity tests against the shipped CLI and core. Test the engine with controlled delivery commands that can submit, fail, hang, emit malformed output, and simulate a side effect before losing their result. No live model, harness plugin, provider account, or paid inference is required for generic acceptance.

Distinguish injected logical faults from actual process termination and durable storage behavior. The release report must name the operating systems, storage drivers, filesystems, versions, test revisions, and execution conditions. Process-kill testing does not alone prove power-loss durability. Document the storage technology's flush and transaction guarantees, and exercise crash recovery appropriate to its documented failure boundary.

## 2. Instance and addressing tests

| ID | Scenario | Required observation |
| --- | --- | --- |
| A01 | Create a new instance, then reopen it with engine stopped. | Same durable instance identity and settings. No engine dependency. |
| A02 | Interrupt instance creation at each durable boundary, then retry exact creation. | One recoverable instance or explicit failure, never overwrite unrelated existing data. |
| A03 | Point a manifest at data with a different instance ID. | Explicit mismatch, no mutation or fallback. |
| A04 | Create an inbox, lose the response, then repeat the ID. | One inbox, original creation/order/control state retained. |
| A05 | Concurrent create calls for one inbox ID. | All successful responses refer to one inbox. |
| A06 | Send to a missing inbox. Create that inbox afterward and retry the old send. | Original rejection remains terminal. A new send can succeed. |
| A07 | Stop recipient process and engine, then send/list/get. | Inbox accepts and retains communication. No presence assumption. |
| A08 | Send to a set with duplicate IDs. | One outcome and one item per unique ID. |
| A09 | Capture inventory, create another inbox, send to captured IDs. | New inbox does not receive the old announcement. |
| A10 | Use different instance manifests with identical inbox IDs. | Isolated scopes, no implicit cross-instance delivery. |
| A11 | Select an invalid explicit instance with a valid lower-precedence default. | Fail explicitly, never deliver into the fallback. |
| A12 | Use one trusted caller to inspect/change another inbox. | Cooperative access works without terminal binding or inferred hierarchy. |

## 3. Sending, identity, and replies

| ID | Scenario | Required observation |
| --- | --- | --- |
| S01 | Send one text and one structured JSON body. | Both return accepted only after durable availability. Bodies remain opaque. |
| S02 | Kill process after acceptance commit but before returning response. | Same-ID replay/status recovers acceptance and exactly one recipient item. |
| S03 | Many concurrent same-ID/same-intent sends. | One item per recipient and stable terminal results. |
| S04 | Concurrent same-ID/different-intent sends. | Exactly one intent binds. Conflicting call causes no effects for its alternate intent. |
| S05 | Send to accepted, unknown, and temporarily unavailable destinations. | Per-recipient accepted/rejected/unresolved with no misleading all-success result. |
| S06 | Retry S05 with same ID and intent after recovery. | Only unresolved recipients progress. Terminal outcomes stay fixed. |
| S07 | Delete one accepted copy, then repeat the original multi-recipient send. | Deleted copy stays unavailable and has no new notification generation. |
| S08 | Read/archive/suppress a copy, then retry original send. | State, controls, and order are unchanged. |
| S09 | Lose the entire response before knowing any result. | Caller uses original identity and never needs a new ID merely to recover. |
| S10 | Query absent status while a concurrent send is in flight. | Absence is observational, not a terminal rejection or cancellation. |
| S11 | Simulate commit uncertainty or serialization conflict. | No false rejection while an older operation can still accept. |
| S12 | Tighten input limits after a send has terminal outcomes. | Exact replay returns recorded outcomes despite new limits. Conflicting body still fails. |
| S13 | Retry partially completed send after limit change. | Terminal recipients preserved; unresolved ones report current inability explicitly without intent change. |
| S14 | Reorder recipients and object keys, or use `1` versus `1.0`. | Same normalized intent when values are equivalent. |
| S15 | Change body array order, a Unicode string, reply route, or bypass intent under same ID. | Intent conflict. Body arrays are not normalized as sets. |
| S16 | Supply duplicate JSON keys, invalid Unicode, NaN/infinity through API, unsafe integer, or oversized body. | Validation before acceptance. No truncation or silent precision loss. |
| S17 | Supply negative zero and zero in otherwise equivalent inputs. | Canonical equivalence according to the documented profile. |
| S18 | Send same body twice with distinct IDs. | Two intentional messages. |
| S19 | Send with explicit sender, configured default, absent default, and null sender. | Existing resolved sender required. Reply remains independent. No authentication inference. |
| S20 | Resolve reply when both return fields absent. | Explicit no-reply-destination error and no send. |
| S21 | Reply, then delete original in one inbox. | Reply and other recipients' copies remain. No cascading deletion. |
| S22 | Reply to an unknown declared return inbox. | Ordinary recipient rejection, no implicit creation. |
| S23 | Reply to a multi-recipient message. | No automatic reply-all, read change, or archive. |
| S24 | Inspect send status and mutation history after body deletion. | No body recovery through hidden receipt/outcome endpoints. |

## 4. Inbox state and mutations

| ID | Scenario | Required observation |
| --- | --- | --- |
| I01 | List and get unread content repeatedly. | No read, archive, suppression, or notification progress change. |
| I02 | Mark read, crash, reopen. | Read persists, content remains retrievable, no automatic unread reset. |
| I03 | Archive unread and read items, restore both. | Read state preserved in each case. |
| I04 | Delete one of several recipient copies. | Only that copy is gone. No undelete operation or grace period. |
| I05 | Concurrent read-state and placement operations. | Both field changes survive. |
| I06 | Concurrent distinct updates to same field. | A definite committed order, no torn state. |
| I07 | Replay an old mark-unread after a newer mark-read. | Return old receipt, leave current read state unchanged. |
| I08 | Replay old suppress/resume/configure after newer controls. | No reapplication or rollback of newer settings. |
| I09 | Reuse mutation request ID with different selection or values. | Intent conflict, no alternate effects. |
| I10 | Conditional update with stale revision. | Terminal revision-conflict receipt and no mutation. |
| I11 | Atomic selected-set mutation includes unknown item. | Entire new selection fails with no partial field changes. |
| I12 | Repeat already-satisfied field-setting with a new request ID. | Successful no-op, no new generation or notification. |
| I13 | Get after list races with deletion. | Explicit not-found is valid. Previously returned data need not be retracted. |
| I14 | Delete again with new request ID for known deleted item. | No-op success without resurrection. Truly unknown item still errors. |
| I15 | Replay successful postpone after its deadline or delete receipt after content is gone. | Replay lookup precedes new-state validation. |
| I16 | Fill storage to documented failure boundary. | No false durable acceptance and no silent eviction. Already accepted data remains intact. |

## 5. Listing and pagination

| ID | Scenario | Required observation |
| --- | --- | --- |
| L01 | Concurrent accepts, then paginate inbox. | One immutable per-inbox order, no duplicate positions. |
| L02 | Continuously add messages while paginating. | Scan terminates at its captured bound. New scan finds later arrivals. |
| L03 | Read/archive/delete during filtered pagination. | Live membership follows contract, cursor always progresses. |
| L04 | Restore an item behind current cursor. | New scan can discover it; old scan need not revisit it. |
| L05 | Empty filtered page with more candidates. | Cursor progresses until terminal null, no infinite loop. |
| L06 | Reuse cursor with different inbox, instance, filter, or explicit page size. | Explicit cursor-invalid error, no implicit reset. |
| L07 | List metadata for large bodies. | Bodies/previews are absent. Bounded page size enforced. |
| L08 | Prune diagnostic attempt history during pagination. | Explicit retained-history boundary, no claim of complete durable audit history. |
| L09 | Inspect one notice after older quiet items and later due/bypass arrivals exist. | Only the exact retained admission members can appear. Other unread or bypass-intent items are excluded. |
| L10 | Submit successfully, advance member repeat due times, then inspect that notice. | Covered members remain inspectable. Lookup does not require them to be currently due or eligible. |
| L11 | Mark covered items read/archive, suppress them, or rearm them before inspection. | Current metadata and ordinary read/placement filters apply. Any/any can inspect all retained members. No state/progress mutation or attribution of a new generation to an old attempt. |
| L12 | Delete every covered item while keeping the attempt record. | Valid notice inspection returns no matches, never deleted bodies or recreated items. Original covered count remains historical. |
| L13 | Select unknown/pruned notice membership, or select a notice belonging to another instance/inbox. | NOTICE_UNAVAILABLE with no effect, no implicit general-inbox fallback. A cursor conflicting with explicit notice/context is CURSOR_INVALID. |
| L14 | Paginate coverage larger than the page size using configured defaults and per-call limits. | Bounded acceptance-order scan with no duplicate positions, correct maximum member bound, and forward progress. Cursor binds notice ID and inherits omitted selector. Invalid limits/mismatches fail explicitly. |
| L15 | Prune coverage between pages, including before an otherwise empty terminal page. | NOTICE_UNAVAILABLE rather than partial reconstruction, silent broadening, or false completion. |
| L16 | Restart engine or replace route action before inspecting active and retained settled notices, then exceed history count. | Exact membership survives restart/rebinding. Recent settled coverage remains inspectable across route revisions. Pruning removes old detailed records and membership together without losing required recovery data. |
| L17 | Filter attempts by one message ID with interleaved nonmatching notices. | Only exact admission members match, including active/settled attempts across route revisions and work generations. Current read/archive/control changes do not change historical matching. |
| L18 | Delete the selected message, or query an unknown ID or another inbox. | Retained matching attempts remain queryable after deletion without exposing bodies. No retained matches returns an ordinary empty page within the selected inbox. |
| L19 | Continue a filtered attempt scan with omitted/same/different selectors, or add a selector to an unfiltered cursor. | Omission inherits, explicit agreement succeeds, and disagreements return CURSOR_INVALID. Old unfiltered cursors work. Empty intermediate pages progress, and later admissions stay outside the original upper bound. |
| L20 | Filter attempt history before/after pruning, including pruning between pages. | earliestRetainedPosition and historyTruncated remain inbox-wide, including empty/terminal pages. Absence does not claim complete history. |
| L21 | Use message filtering through API, CLI convenience flags, JSON input, help, and schemas. | Equivalent result envelopes and validation. One optional identifier is accepted, repeated convenience selectors are rejected, and existing unfiltered behavior/output shapes remain compatible. |
| L22 | Lazily traverse filtered pages, including the red/read then blue/unread example with limit one. | Empty pages continue to later matches and a terminal null cursor. Constructing or breaking the iterator causes no extra page reads. |
| L23 | Traverse each list operation while arrivals, filters, or history retention change. | Original cursor bounds and live filtering remain authoritative. Preserve complete page envelopes and attempt-retention metadata. |
| L24 | Fail the first or a later page, or pass an unsupported operation/helper option. | Yield one explicit failure and stop without retry, reset, scope broadening, or mutation. Consumer edits cannot redirect continuation. |
| L25 | Cap a traversal, resume it, or stop within a page. | Positive safe-integer maxPages counts pages including empty ones. A non-null cursor remains visibly incomplete and resumes after the full page. |
| L26 | Invoke traversal through CLI flags, JSON input, text output, errors, and a blocked or closed output pipe. | Same core traversal semantics and existing envelopes, streamed with backpressure. Invalid mode/flag combinations fail. Default single-page behavior remains compatible, and failed output stops further reads. |

## 6. Notification control matrix

Cover all combinations of read/unread, inbox/archive, item mode, inbox mode, focus state, bypass intent, and route enablement. Use pairwise/property coverage in addition to these named cases.

| ID | Scenario | Required observation |
| --- | --- | --- |
| N01 | No route and no engine. | Complete inbox functionality, no notifications. |
| N02 | Configured route starts disabled. | No attempt until explicitly enabled. |
| N03 | Enable route with existing eligible work. | Reconcile and admit through ordinary pacing. |
| N04 | Quiet send to enabled route. | Retained unread item, initial suppression, no notice. |
| N05 | Resume quiet item without fetching it. | Normal eligibility and notification evaluation. Read remains unread. |
| N06 | Quiet plus bypass at send. | Validation error before recipient effects. |
| N07 | Inbox suppression, then future arrivals. | Both existing and future items quiet. |
| N08 | Selected-item suppression, then another arrival. | Only selected IDs affected. |
| N09 | Resume item while inbox suppressed. | Item mode active but effective eligibility remains blocked. |
| N10 | Resume inbox while item suppressed. | Item stays suppressed. |
| N11 | Postpone suppressed scope. | Replaces indefinite suppression, then reevaluates at deadline. |
| N12 | Old expiry timer fires after new suppression/postponement. | Newer control remains authoritative. |
| N13 | Mark read while notification work is pending. | That item removed from eligibility; other items continue. |
| N14 | Archive unread, then restore. | Quiet while archived; fresh generation on restore, preserving explicit modes/focus/cooldown. |
| N15 | Mark unread while archived, then restore. | No generation until base availability becomes true. |
| N16 | Delete pending item. | Notification work canceled, no later result can recreate it. |
| N17 | Focus with bypass blocked. | Ordinary and requested-bypass notices wait. Bodies remain retrievable. |
| N18 | Focus with bypass allowed, 150 older quiet unread items, ordinary deferred work, an older bypass item not yet due, and one new due bypass item. | Notice covers only the new due bypass item. Executing its supplied inspection command surfaces that item on the first default page, excluding the backlog and older not-due bypass item. Focus stays enabled and inspection changes no read state. |
| N19 | Bypass while item/inbox suppressed, postponed, route disabled, or cooldown active. | Other restriction wins. |
| N20 | End focus with no due eligible work. | No notice. |
| N21 | End focus with due work and existing failure cooldown. | Prompt evaluation, admission waits for cooldown. No special body dump. |
| N22 | Toggle focus repeatedly or replay same setting. | No backoff reset, repeat-stage reset, or notice flood. |
| N23 | Postpone/focus/disable and later resume. | Existing generation/progress preserved, overdue work coalesced. |
| N24 | Read then unread. | New base generation, not a new message. Stale item results cannot advance its repeat due time. Valid current-route cooldown still applies. |

## 7. Attempt outcomes and scheduling

| ID | Scenario | Required observation |
| --- | --- | --- |
| E01 | Command exits zero without structured output. | Submitted evidence, pending work persists, first repeat at stage-zero delay with persisted jitter. |
| E02 | Successive submitted attempts while unread eligible. | Default nominal repeat sequence 30, 60, 120, 120 seconds. No waiting on model receipt. |
| E03 | Consecutive temporary/uncertain failures. | Default nominal backoff 5, 15, 30, 60, 120, 300, 300 seconds. No item repeat advancement. |
| E04 | Valid current submission after failures. | Reset consecutive route failure count, advance only covered current item generations. |
| E05 | New item arrives while older repeat is not due. | New item can trigger prompt admission after minimum interval/cooldown, without waiting for older repeat. |
| E06 | New item arrives during active attempt. | Older result cannot cover or advance repeat progress for unrepresented work. A valid current-route failure can still impose route cooldown. |
| E07 | More due items than coverage limit. | Bounded coalesced notices and fair progress. No lost remainder. |
| E08 | Many simultaneous due routes. | Instance concurrency bound and per-route single active attempt. Fair progress under sustainable capacity. |
| E09 | Suppression commits before admission. | No conflicting admitted attempt. |
| E10 | Suppression commits after admission. | Later attempts prevented. Already-admitted notice may appear and is documented honestly. |
| E11 | Suppress then resume while action is in flight. | Old item progress cannot advance due time under newer control revision. Current route failure evidence may still apply. |
| E12 | Read/unread while current route action fails. | New generation preserved, but genuine current-route cooldown still applies. |
| E13 | Route replaced/disabled while action is in flight. | The old outcome cannot block or reset a replacement action. It may release only its own slot. U12 covers the hold rule for a paused command. |
| E14 | Command exceeds deadline after making a side effect. | Uncertain outcome, recoverable work, possible duplicate notice on retry explicitly accepted. |
| E15 | Command missing, invalid, or not executable. | Visible blocked route, no tight attempts, inbox preserved. |
| E16 | Ordinary nonzero command exit. | Temporary failure, not automatic permanent blockage. |
| E17 | Valid structured outcome on zero/nonzero exit. | Exact interface precedence, never upgrade nonzero to submitted. |
| E18 | Malformed, oversized, or instruction-like output. | Bounded diagnostic, process-evidence fallback, no execution of output instructions. |
| E19 | Repair route and retry notifications. | Validate, clear block, evaluate without clearing unrelated controls/cooldown. |
| E20 | No eligible work despite unread archived/suppressed items. | No action invocation. Status explains reasons. |
| E21 | Update timing settings during scheduled wait or active attempt. | Existing deadlines/jitter remain. Later scheduling uses new settings. |
| E22 | Increase traffic and focus toggles during repeated failure. | Existing failure cooldown survives; no multiplied retry loops. |
| E23 | Stop and run engine after a long delay. | One normal catch-up schedule, no replay of every overdue timer. |

### Receiver readiness

| ID | Scenario | Required observation |
| --- | --- | --- |
| BR01 | Fail six times, add B, reopen, and check just before and at the deadline. | With no signal, both busy and temporary failure retain the same backoff. Only busy opens a window. |
| BR02 | Signal before pacing expires, change eligibility, and run the engine. | One check after pacing uses current membership. Even an empty check spends the signal. Read state, focus, and holds remain authoritative. |
| BR03 | Race settlement, replace or pause a route, lose a response, and replay against another refusal. | Only a matching active attempt can warrant a later retry of the signal. Stale, repeated, and quarantined attempts cannot grant checks. Replay returns the saved result. |
| BR04 | Use a real busy command, CLI flags, JSON, SDK, and a foreground engine. Retry after an uncertain effect. | Equivalent receipts and a paced early check. With effect IDs enabled, identical coverage preserves the key and expanded coverage gets a fresh one. |

### Batch effect identity

| ID | Scenario | Required observation |
| --- | --- | --- |
| FX01 | Lose an acknowledgement after committing a receiver effect, retry, send a reminder, then mark read and unread. Compare omission with opt-in. | Four distinct attempt IDs. The opt-in receiver can deduplicate only the retry. Reminders remain distinct even at the final repeat stage. |
| FX02 | Kill the engine after a command effect, take over, and retry with history limit one. Resolve a hold in a separate run. | Identical consecutive retries preserve the effect ID. Holds still require resolution. |
| FX03 | Change A to A+B and back to A. Change generation or controls during an attempt. | Each changed batch gets a fresh key, including when a former membership returns. |
| FX04 | Pause, edit timing, opt out, replace and restore a command, or submit a stale result. | Only a continuous binding and equivalent retry preserve the key. A stale submission also ends reuse. Repairing a block on an unchanged binding keeps the key. |

## 8. Durable recovery and fencing

| ID | Injection point | Required observation |
| --- | --- | --- |
| R01 | After acceptance commit, before event signal. | Reconciliation discovers work while preserving accepted send outcome. |
| R02 | Drop all change signals for a running engine. | Periodic reconciliation finds new messages, controls, restored/unread items, and expired postponements. |
| R03 | After attempt admission commit, before command invocation. | Recovery treats uncertain external state conservatively unless non-invocation can be proven. |
| R04 | After external side effect, before result persistence. | Pending work survives. Retry can duplicate notice, never message copy. |
| R05 | After result persistence, before process returns. | Restart preserves selected due time, repeat stage, and jitter. |
| R06 | During control/configuration mutation. | Atomic old or new state, recoverable request outcome, no torn fields. |
| R07 | Engine crash with active focus, suppression, and postponement. | All settings/deadlines persist. Engine restart does not unlock focus. |
| R08 | Two processes attempt to own one route/instance. | One effective admission authority or explicit conflict, no competing logical attempt. |
| R09 | Old owner returns after replacement acquired authority. | Old admission/result cannot alter current live state. External duplicate boundary remains explicit. |
| R10 | Storage becomes unavailable before admission commit. | No external invocation. |
| R11 | Storage becomes unavailable after invocation. | No false durable settled result; later recovery remains uncertain. |
| R12 | Clock moves forward/backward during active execution. | Monotonic attempt bound and pacing, no spin, absolute postponement semantics preserved. |
| R13 | Restart after scheduled deadlines passed. | Deterministic recovery floor, coalescing, no jitter reroll or failure reset. |
| R14 | Graceful stop and forced termination. | Stop admission, bounded settling/cancellation, recoverable unsettled work. |
| R15 | Open newer unsupported schema or corrupted identity. | Explicit failure without opportunistic destructive migration. |
| R16 | Restore a deliberately older backup in a test environment. | Report rollback implications; do not assert lost later deduplication history still exists. |
| R17 | Repeated separate-process engine steps across a due time and after a recovered crash. | Clean handoffs do not recreate the recovery floor. Persisted recovery floor is applied once and pending work progresses. |

## 9. CLI/API and operational acceptance

| ID | Scenario | Required observation |
| --- | --- | --- |
| C01 | Enumerate public operations and CLI mappings. | Every required operation reachable via CLI, including all controls and engine operations. |
| C02 | Run same normalized operations through library and CLI. | Equivalent outcomes, state, and error classifications. |
| C03 | JSON file/stdin input with spaces, Unicode, quotes, and structured bodies. | No shell corruption, implicit execution, or silent field loss. |
| C04 | Mix convenience operation flags and JSON input fields. | Explicit ambiguity error according to contract. |
| C05 | Exercise flags/env/client-config/default precedence. | Higher value chosen, invalid explicit value never falls back. |
| C06 | Default sender for flags and complete JSON, explicit sender, null, and removed `--no-sender`. | Both input paths resolve the same explicit context. Null/no-sender rejected. No hidden terminal inference. |
| C07 | Read stdout as one JSON result for bounded commands. | No progress noise; stderr diagnostics separate. |
| C08 | Partial, rejected, and unresolved sends. | Exit status and structured result preserve all recipient distinctions. |
| C09 | Fail stdout after committed mutation. | Mutation stays committed; same identity recovers. |
| C10 | Inspect schema/help/context without engine. | Useful complete guidance, no notification execution. |
| C11 | Start engine with no configured/enabled routes. | No automatic activation or route creation. |
| C12 | Step with an insufficient budget, a hanging action, and competing owner. | Bounded documented result or ownership error, no untracked delivery. |
| C13 | Inspect route failures, counts, due work, and engine observation. | Missing counts are not zero; configured route is not reported as running engine. |
| C14 | Feed secret action environment and message content. | No body/secret logging by default, redacted public diagnostics. |
| C15 | Invoke action with hostile-looking IDs/text. | Literal argument/environment boundaries and stdin data, no implicit shell evaluation. |
| C16 | Prune detailed attempt history. | Active recovery, latest block evidence, send deduplication, and mutation receipts remain. |
| C17 | First-use instructions followed by an agent using only CLI. | Can create inbox, discover IDs, send, retrieve, mark, archive/restore/delete, configure notifications, focus, and recover errors without custom retry code. |
| C18 | Maximum configured action deadline with a valid maximum step budget. | Action can be admitted with settlement allowance. Insufficient budgets return explicitly without untracked invocation. |

## 10. Release evidence and handoff gate

Before declaring this revision conforming, the implementation owner MUST provide:

- An operation/schema inventory and CLI parity results.
- Passing contract, process-crash, concurrency, and engine-fault test results with test revisions and execution conditions.
- A storage durability/locking explanation tied to the shipped backend, with recovery and schema migration procedures.
- A deterministic scheduling test report demonstrating default sequences, jitter bounds, fairness, and no reset through control/event storms.
- Measured idle, single-route, burst, unavailable-recipient, and restart behavior. Report message/route counts, concurrency, memory/storage growth, event-to-attempt latency, and throughput without presenting one synthetic result as a universal capacity guarantee.
- Published supported platforms, limits, command invocation assumptions, diagnostic retention, and known limitations.
- Agent-facing usage documentation, especially stable IDs, explicit mark-read, independent controls, scope inheritance, and uncertain-result recovery.

Test a representative small collaboration and a synthetic run with at least 100 registered inboxes, while reporting the actual active routes and traffic. This is a validation scenario, not a guaranteed production capacity number. Long-lived tests must measure growth from intentionally retained retry/mutation records.

Optional harness integrations require their own endpoint, activation, busy-input, draft, crash, and receipt evidence only when those capabilities are claimed. They are not a prerequisite for the generic core/CLI/engine release. No live terminal injection, installation, deployment, or implementation is authorized by this design artifact itself.

## 11. Consumer integration experiments

These scenarios guide consuming integrations and may inform configuration. They are not required core behavior changes or proof that a generic release supports a particular harness. Run them only in an authorized test environment and report observed behavior rather than inventing harness receipts.

- Queue a compact notice and return submitted while the recipient remains busy for ten minutes. Measure submitted attempts, actual queued cues, and additional turns after the recipient resumes, including what happens when it marks read or uses notification controls. Repeated notices follow the configured schedule. This experiment can inform consumer coalescing and cadence choices without treating submission as reading or requiring the core to detect a busy model.
- Route two inboxes to one endpoint, focus one, and send eligible ordinary work to each. The engine must suppress admission for the focused inbox while allowing the other route under its own controls. Evaluate how the consumer protects shared input if it requires endpoint-wide protection, for example by coordinating focus across those inboxes. Do not infer shared endpoints from command similarity or silently mark either inbox read. External input and already-admitted notices remain outside the per-inbox gate.


## 12. Durable outgoing and transport acceptance

These gates apply alongside the retained recipient/notification scenarios. The normative details and numerical workload criteria are in [durable outgoing communication](outbox.md).

| ID | Scenario | Required result |
| --- | --- | --- |
| O01 | Complete request commits before caller exit/response loss. | Discover exact content, sender, destinations, and known outcomes from outbox. |
| O02 | Caller exits with mixed accepted/rejected/unavailable recipients. | Fresh process worker advances only unresolved work, with notifications disabled. |
| O03 | No recipient initially accepts, then worker restarts. | Recover entirely from durable outbox without resubmission. |
| O04 | Poll status with worker stopped. | No acceptance progression. |
| O05 | Acceptance-based CLI exits. | Zero only when every recipient accepted. Committed nonzero results preserve worker obligation. |
| O06 | Same identity and same/different intent. | Reconcile or conflict without duplicate effects or changed terminal outcomes. |
| O07 | Acceptance commits but response is dropped. | Read-only receipt/replay establishes one acceptance. |
| O08 | Cancellation races with admitted remote work. | No new dispatch, no claimed recall, uncertainty retained, later receipt may establish acceptance. |
| O09 | Cancelled uncertain content pruned. | Metadata-only receipt reconciliation remains possible. |
| O10 | Active unresolved content pruning requested. | Reject without losing recovery intent. |
| O11 | Worker crashes after durable admission. | Epoch-fenced recovery retains uncertainty and paced scheduling. |
| O12 | Delayed stale result and new owner. | Cannot overwrite claim/outcome. Diagnostics report observed owner/epoch facts. |
| O13 | Blocked authentication/configuration and repair. | Bounded rechecks, no hot loop, original identity and pinned destination retained. |
| O14 | Two origins share the same message ID. | Distinct receiver items, replies, controls, and captured notification membership. |
| O15 | Notification controls and disabled routes. | Acceptance/outgoing recovery independent of notification availability. |
| O16 | Recipient delete and sender prune. | Independent retention, no recreation, content removed only after final real reference disappears. |
| O17 | Outbox filtered empty pages, caps, continuation, and offline destinations. | Metadata-only bounded traversal with honest cursor, retained get works locally. |
| O18 | Capacity and storage failures. | Refuse new commitment accurately, preserve existing obligations and uncertainty. |
| O19 | Long outage and multiple destinations. | Bounded fair progression, capped jittered backoff, no missed-timer burst. |
| O20 | Real authenticated HTTP/HTTPS transport. | Destination identity/generation/digest checked, malformed/auth failures cannot accept, secrets stay out of diagnostics. |
| O21 | Receiver restores before lost acceptance. | Quarantine/generation discontinuity blocks uncertain replay. No same-ID continuity claim from unchanged address alone. |
| O22 | Sender restores before cancellation/outcomes. | Quarantine blocks automatic resumption. Surviving receipts remain historical evidence. |
| O23 | Offline migration and incompatible writers. | Preserve legacy facts, unavailable history explicit, no old send replay, source/target artifacts protected. |
| O24 | Retained-history writes and pages. | All four operation types meet declared p95 gates under four client processes. Report actual environment and limits. |
| O25 | Ownership observation unavailable. | Preserve actual storage error and absent observation, never fabricate competing-owner evidence. |

The process proof for O02-O04 deletes accepted recipient copies before recovery, creates a previously rejected inbox without reviving its rejection, and removes caller-body recovery sources. In-memory transition tests supplement this proof but cannot replace it.

## 13. Uncertain notification hold gates

| ID | Scenario | Required observation |
| --- | --- | --- |
| U01 | A real command appends then reports uncertain, with the policy omitted. Repeat with B arriving before retry. | Automatic retry remains the default. Distinct notices cover A then A, or A then A+B, without duplicating message acceptance. |
| U02 | Opt into hold, append then report uncertain, reopen, and accept B. | One append until resolution, visible durable cause, no next evaluation timer, B retrievable, unchanged unread/repeat state. |
| U03 | Resolve with a wrong attempt, original revision, missing fence, or stale current revision. | Explicit no-effect failure. Current hold/configuration remains unchanged. |
| U04 | Disable/re-enable, retry, or replace configuration/policy while held. | Existing hold and original cause survive. Refreshed explicit resolution can release it. |
| U05 | Read A or change focus/suppression while held, then resolve. | Current state governs new membership. Controls and unexpired cooldowns remain authoritative. No historical attempt is relabeled submitted. |
| U06 | SIGKILL the engine after a flushed command append and before settlement. Restart after lease expiry. | Recovery records uncertain and durably holds the route. No second append before explicit resolution. B stays retrievable. |
| U07 | Replace the command while an old attempt is active, then settle or recover that attempt as uncertain. | Old result is stale and cannot hold the replacement. Its own active slot is released. |
| U08 | Lose the resolution response, recover its receipt, then create another hold and replay the old request. | Historical receipt is replayed without changing the later hold. |
| U09 | Hold after older attempt history at retention limit one. | Held cause and newest membership remain inspectable across reopen. |
| U10 | Resolve using CLI flags, full JSON, and the SDK. | Matching schemas, receipts, and replay behavior. |
| U11 | Open schema 3 with the prior schema-2 engine, and open schema 2 with the current engine. | Refuse before mutation. Preserve source bytes and retained data. No implicit conversion or new effects. |
| U12 | Flush a notice, disable the route before uncertain settlement, then re-enable it. Compare with disabling after settlement and leaving it enabled. Repeat with a crash before settlement. | One write until explicit resolution in every case. A hold from a stale attempt retains the original cause and requires the current revision for release. A stale submission cannot advance repeat progress. |
| U13 | Toggle the route, change timing, change policy in either direction, or replace and restore the command during an active attempt. Exercise both settlement and takeover. | Pauses and timing edits preserve hold protection. Admission determines the policy. Replacement ends the old attempt's ability to establish a hold, even after restoration. Stale results leave backoff and repeat progress unchanged. |

## 14. Notification delivery actions

| ID | Scenario | Required observation |
| --- | --- | --- |
| ND01 | Exercise route configuration, receipts, and discovery through the CLI and core. Check valid and malformed notices and results. | Schemas, validators, and types agree on the wire formats. Only commands carry local paths. No receiver can claim `canceledBeforeInvocation`. |
| ND02 | Run a command, an HTTP receiver, and a registered handler through the same schedule across restarts. | Coalesce eligible messages, omit quiet ones, cancel before invocation, and preserve pacing, retry, hold, repair, and reminder behavior. Each attempt gets a new notice ID. Equivalent retries can reuse an effect ID. Reminders cannot. All messages stay unread. |
| ND03 | Mix routes and outgoing work. Omit a handler, a credential provider, or the inspection executable. Enable an unavailable route while workers are busy. Change owners. | Report skips by owner epoch and route revision without admitting, pacing, blocking, or repeatedly waking for overdue work. Preserve holds and backoff. Other work proceeds. A capable owner resumes without repair. |
| ND04 | Overrun a handler deadline synchronously or asynchronously, ignore cancellation, or lose the lease under each uncertainty policy. | A timer bounds a pending promise. A late result cannot settle as success, even if the timer has yet to run. Only a successor recovers an expired lease. A retry can overlap ignored cancellation. A hold prevents another invocation. |
| ND05 | Reorder handler input keys, change and restore the input during an attempt, rotate a credential, and replace a held route. | Equivalent JSON and secret rotation behind an unchanged reference preserve the binding. Replacement fences stale results and starts a new effect. Existing holds need explicit resolution. |
| ND06 | Refuse a connection, close an idle socket, fail TLS verification, or commit then drop the response. Return a redirect, a bare success status, or a malformed, oversized, or mismatched acknowledgment. | One bounded POST at most. No automatic retry or redirect. Pre-send refusal backs off under both policies. A trust failure blocks. Ambiguous transmission follows retry or hold. No secret or peer text leaks into diagnostics. |
| ND07 | Reconnect a required live consumer before and after busy settlement. Repeat or omit the readiness signal. Also accept work offline. | Only the latest explicit refusal permits one paced early check. A pending signal can be retried after settlement. The fallback deadline survives. A receiver that accepted offline reports its actual handoff. |
| ND08 | Attempt takeover and mutation with a schema 3 build. Migrate a stopped, intact schema 3 source. | Older engines refuse before changing the database. Ordinary opens never convert data. Offline migration creates a separate schema 4 copy preserving the recovery generation and retained history, including holds. |

For an optional events integration, observe a matching event at the authorized client through both a registered handler and a separate HTTP receiver. Check invalid event data, omitted and present effect IDs, denied inspection, expired coverage, and quiet unread messages. A publisher's resolved promise alone cannot establish delivery. This check adds no event protocol requirement to the engine.
