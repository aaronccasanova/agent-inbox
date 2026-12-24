# Durable outgoing communication

This is the normative revision 9 extension to the [behavioral specification](specification.md). It defines API major 2 and persistent schema 4. All compatible engines understand the notification action kinds and enforce uncertain-outcome holds. Distribution remains source builds and snapshots pinned to Git commits. These technical markers protect interpretation and data integrity. They do not establish a package-release or compatibility-tier policy.

## One send path and responsibility

Every ordinary send MUST commit a complete outgoing request before any independently committed recipient effect. The request belongs to an existing local sender inbox. `senderInboxId` is explicit or resolves from explicit client context. Null and an absent unresolved sender are invalid. Creating an inbox also makes its empty outbox available.

The outgoing record retains the body, fixed qualified destinations, sender and reply addresses, correlation, notification intent, canonicalization version, identity, and creation position/time. Same origin and message ID with the same immutable intent identifies the same send. Different intent conflicts. Physical endpoint URLs, credentials, current controls, and delivery scheduling are excluded from intent.

The normal local path MAY atomically commit the outgoing record and recipient acceptances in one transaction. Remote acceptance requires durable sender state before transport invocation. Neither path delegates retained request recovery to the original process, a transcript, a body file, or surviving recipient copies.

`outgoingRecorded` reports complete outgoing commitment. `overall` and per-recipient outcomes report acceptance separately. Exit zero from `message send` means EVERY intended recipient accepted. Rejection, partial acceptance, and unresolved acceptance remain distinct nonzero results. A nonzero exit does not cancel committed work or authorize a new-ID resend. Queries succeed independently of the state they report and MUST NOT advance delivery.

Before commitment there may be no recoverable request. A lost response or caller exit does not establish that an in-flight commit failed. Recover with the original identity or discover retained history. A native messaging outbox does not atomically commit an application's separate database mutation. Applications still own that link and any application-level outbox needed before submission.

## Qualified identities

An address is `{instanceId, inboxId}`. Recipient local shorthand resolves before commitment. Sender and reply addresses carry the same qualification. A message reference is `{originInstanceId, messageId}`. Receiver items, selection, replies/correlation, and captured notification membership MUST distinguish two origins using the same message ID.

A configured route binds an intended instance and recovery generation to an endpoint and credential-file reference. Moving an endpoint does not change the intended identity. Remote credentials authenticate originating instances, not the truth of an inbox's organizational role or human authorship. Local access remains cooperative trusted access.

## Outcomes and dispatch

Accepted and rejected recipient outcomes are terminal historical facts. Acceptance and receiver duplicate-prevention records MUST commit atomically. Deleting a recipient copy does not erase that acceptance and MUST NOT make replay recreate the item or notification work.

Dispatch is separately `scheduled`, `inFlight`, `blocked`, `cancelled`, or `complete`. An unresolved outcome remains unresolved when dispatch is stopped. Temporary failures use paced retries. Unknown effects are reconciled by read-only receipt lookup and identical-intent replay. A missing receipt is not proof an earlier admitted request cannot still commit. A definitive rejection MUST NOT contradict a possible earlier in-flight acceptance.

The single engine lease governs notification and outgoing admission. Claims persist attempt identity, owner identity/epoch, deadline, and destination generation before external I/O. Settlement checks the current unexpired owner and exact claim. Stale results cannot overwrite newer outcomes or immutable intent. Local fencing does not revoke an external request already sent.

Outgoing work has independent limits and timing:

| Setting | Default |
| --- | --- |
| Concurrent outgoing attempts | 8 |
| Attempt deadline | 30,000 ms |
| Initial retry delay | 1,000 ms |
| Exponential multiplier | 2 |
| Maximum retry delay | 300,000 ms |
| Jitter | Uniform factor from 0.8 through 1.0 |
| Blocked-condition recheck | 60,000 ms |

The capped exponential base is multiplied by jitter. Durable timers and restart scans recover work. Event signals only shorten observation latency. Restart reevaluates due work with bounded concurrency instead of replaying every missed timer. Terminal rejection stops retry. There is no default age-based discard. One unavailable destination MUST NOT block other destinations or messages. There is no global FIFO or group-atomic acceptance promise.

Notifications are optional for consumers and independent of outgoing recovery. Read state, placement, focus, bypass, suppression, and postponement govern recipient notifications, not inbox acceptance. A running worker or explicit engine step is required for deferred work. The library does not install or start a background service.

## History, cancellation, pruning, and capacity

Outbox list returns body-free metadata, oldest first, with bounded candidate pagination, a fixed upper position, live filters, and inherited cursor selection. Filters include destination, acceptance outcome, and dispatch state. Outbox get returns retained original content and known outcomes without contacting recipients. Completed records stay in the same collection by default.

Cancellation is irreversible for that outgoing record. It stops new dispatch but cannot retract accepted or in-flight work. An admitted request can still accept afterward. Paced read-only reconciliation may establish later acceptance without resuming dispatch. Previously unattempted destinations retain known non-acceptance evidence. Repeating send does not undo cancellation.

Pruning explicitly removes sender content only when no active dispatch needs it. Active unresolved work retains full intent. Cancelled work may be pruned when settlement and receipt reconciliation require only retained metadata. Unknown outcomes remain unknown. Fingerprints, identity, cancellation, final outcomes, and deletion facts do not expire. Repeating the original send does not restore pruned history. Recipient deletion and sender pruning are independent. Neither is secure erasure of WAL, free pages, backups, or fetched copies.

Default capacity limits are 256 MiB of physically retained unique body content and 100,000 distinct qualified message identities. Content deduplication is a physical storage optimization, not shared deletion authority. A body is retained while any live sender or recipient reference requires it. New commitments MUST fail clearly when capacity is insufficient. Existing obligations are never silently evicted. Lowering a capacity setting does not delete history. Correctness metadata and mutation receipts also consume disk and require operational monitoring.

## Concrete independent-instance transport

The first transport is versioned authenticated HTTP with HTTPS required outside literal loopback test/local endpoints. Each origin has a configured bearer credential read from a private file. The receiving server authenticates the origin, validates payload/canonicalization, checks its destination instance and pinned recovery generation, then commits acceptance and deduplication together. Replies include verified instance/generation and stable outcomes. Credentials and response bodies containing secrets MUST NOT enter diagnostics.

Read-only receipt lookup uses qualified identity, destination, and immutable digest. A timeout, dropped reply, malformed response, or unverified response leaves acceptance uncertain. Response envelopes MUST be validated inside the transport error boundary. A blocked dispatch diagnosis after transmission MUST NOT restore known non-acceptance. Only a proven no-effect invocation may preserve the prior evidence, including any earlier uncertainty. A null receipt is valid only for read-only lookup and does not prove non-acceptance. Cancellation and sender pruning MUST preserve receipt-only reconciliation of uncertain work without retransmitting the body. Transport success or relay acknowledgment alone is not recipient acceptance. The server permits at most eight active request bodies and 32 connections, returning `503 TRANSPORT_BUSY` before buffering an excess request. Request, header, and idle keep-alive timeouts are 30, 10, and 5 seconds. Responses are limited to 64 KiB. Request size is bounded from the configured body and recipient limits, allowing JSON escaping overhead. These fixed transport bounds are separate from outgoing engine concurrency. Remote support is established by actual two-instance tests, not an interface or simulated transport.

Hosted shared storage is a different deployment model. The shipped storage driver remains local SQLite. PostgreSQL, MySQL, broker transports, relay federation, and public internet service deployment are roadmap items, not current guarantees.

## Migration and restoration

Earlier writers MUST reject schema 4 data before acquiring an engine lease or mutating records. Ordinary opens MUST reject schema 1, 2, and 3 unchanged. Explicit offline migration supports schema 1 or 3 to a separate schema 4 copy. There's no schema 2 conversion. Migration requires intact history and all source writers stopped. It MUST refuse a recorded owner, outstanding claims, or quarantined history. A schema 3 migration preserves the recovery generation, notification attempts, holds, and pending delivery. Only the new copy may continue the original history.

Migration creates a new target copy. It preserves recipient content, known outcomes, deduplication, controls, and mutation receipts. Old fingerprints cannot reconstruct missing sender content or undeclared ownership. Such history is explicitly unavailable and MUST NOT be invented or automatically resent.

An ordinary restart assumes intact durable history. A backup restore that loses acceptance, cancellation, or deduplication evidence is a discontinuity. The supported restore operation takes a schema 3 or 4 backup, creates a quarantined schema 4 copy, rotates the recovery generation, and blocks new commitments and automatic dispatch. Quarantine applies to both outgoing transport and notification actions in engine step and engine run, including after ordinary cooldowns expire. Inspection preserves item eligibility, progress, and historical attempts without scheduling overdue notification wakeups. Reacquiring an expired inspection lease MUST NOT settle pre-restore attempts, change their route pacing, or prune retained notification evidence. Existing historical receipts remain inspectable. There is no automatic unblock or generation adoption. Reconciliation requires surviving durable evidence. Without it, use a deliberately new instance identity for new work and retain the quarantined copy for inspection.

Every paginated list cursor belongs to its recovery history. Ordinary restarts preserve cursor continuity. Offline migration and restoration invalidate earlier cursors with `CURSOR_INVALID`, including when the copied rows happen to match. A continuation MUST NOT silently restart or report exhaustion across this boundary.

A sender MUST retain the expected receiver generation before dispatch. A receiver checks it before acceptance. A changed generation blocks uncertain replay. An older snapshot of a generation cannot detect its own undeclared rollback. Undeclared rollback under unchanged identity is unsupported and cannot reliably be detected from that store alone. Rotation identifies discontinuity but does not reconstruct forgotten facts. Apply the same boundary to sender restoration, which can erase cancellation or outcomes.

## Ownership diagnostics

`ENGINE_BUSY` preserves fencing and reports observed conditions using stable reasons: active competing owner, expired own lease, changed owner/epoch, and missing valid lease. Include phase, observation time, expected/observed identities and epochs, and known lease expiry. Mismatch takes precedence over expiry while preserving the lease facts. A missing owner is not an active competitor. Attempt-state conflicts are not mislabeled as owner replacement.

Worker scheduling MUST allow lease renewal and ready results to progress between admissions. Renewal extends only a matching, still-valid owner and epoch. Retry of a rolled-back storage lock conflict does not authorize repeating an uncertain commit or bypassing an expired lease.

The termination wrapper preserves these details. If storage cannot be read, preserve the actual storage/unavailable error and absence of an observation. Supervisors may retry an uncertain observation, respect an active owner, and restart through ordinary acquisition. No force-acquire or second ownership system is introduced.

## Measurable implementation acceptance

Before acceptance, run the same benchmark on a small baseline and these retained-history workloads. Generate distinct body content so deduplication cannot conceal load. Use durable SQLite, four concurrent client processes, and at least 40 measured operations of each kind after warmup.

| Workload | Required p95 per operation |
| --- | --- |
| 1,000 retained outgoing messages with 16 KiB bodies | At most 250 ms |
| 10,000 retained outgoing messages with 1 KiB bodies | At most 1,000 ms |

Measure sends, explicit read-state mutations, ownership/scheduling transactions, and metadata pages of 100 candidate entries. Include actual commit cost. Record machine, OS, Node, SQLite, concurrency, sample counts, p50/p95/max, disk/WAL sizes, and exact source revision. These are workload-specific gates, not hard real-time guarantees or evidence for maximum configured capacity. Test quota rejection and continued recovery independently. If the design misses a gate, improve storage or report the unmet requirement rather than quietly weakening it.

The required caller-exit test uses durable storage and separate processes. Commit a send with accepted, rejected, and temporarily unavailable recipients, disable notifications, terminate the caller, remove accepted recipient bodies, restore availability, and prove status polling alone does not advance acceptance. A fresh worker must recover solely from the outbox, preserve terminal outcomes, and leave deleted copies deleted. Also cover no initial acceptance, worker restart, dropped acceptance response, cancellation races, pruning uncertainty, and sender/receiver restoration discontinuities.

Separately exercise the full default foreground worker at 10,000 retained 1 KiB sends with 16 pending local commitments from an exited caller and three independent send/read-state/page clients. Require all original commitments to settle under one continuously renewed owner without caller resubmission or worker restart. Per-operation latency measurements alone do not establish this lifecycle guarantee.
