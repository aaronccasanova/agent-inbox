# Storage, concurrency, and recovery

The shipped `sqlite` adapter uses Node's bundled SQLite on a local filesystem. Its closed options shape is `{ "databaseFilePath": "/absolute/path/state.sqlite" }`. Use Node 22.23.2 or newer with SQLite 3.51.3 or newer. The adapter checks that profile before opening application state. Earlier SQLite versions are refused to avoid the documented concurrent [WAL-reset defect](https://www.sqlite.org/wal.html#walreset).

## Transaction boundary and retained history

Schema 2 separates immutable body content from mutable metadata. A small instance row stores instance settings, ownership, and counters. Individual inboxes, outgoing records, recipient items, acceptance facts, routes, attempts, peers, and mutation receipts occupy separate keyed records. Immutable content occupies a body table keyed by its SHA-256 canonical JSON fingerprint.

A mutation captures a consistent metadata snapshot in a read transaction before acquiring `BEGIN IMMEDIATE`. It compares a `PRAGMA data_version` value taken before that snapshot with the value on the same connection after acquiring the writer lock. A mismatch releases the lock and retries snapshot preparation before the callback runs. A matching snapshot is current under the acquired writer lock. Only then does the callback apply the operation, persist changed records and referenced bodies, and commit. Preparation retries never replay the callback, and full snapshot capture never falls back to holding the writer lock. Content and metadata commit together. A normal local send commits the full outgoing request and immediate recipient outcomes in that transaction. Remote effects occur only after a durable outgoing claim commits. Read callbacks also use a transaction so a concurrent prune cannot invalidate a content reference observed by that read.

Bodies load only when explicitly fetched or needed for delivery. Ordinary operations capture the retained metadata rows and body-size index, but decode each record only when accessed. These values belong to the captured snapshot, so reading them later does not query a newer database state. Writes skip untouched records and compare materialized or replaced records. Scoped mutation candidates preserve that lazy access while independently cloning the selected records for rollback. Engine lease renewal uses a transaction over only the small instance metadata row, leaving keyed records and bodies untouched. Bounded candidate pagination is a semantic scan bound, not a promise of constant physical I/O or memory. Metadata and receipt growth remain scaling limits. The reproducible [benchmark](../scripts/benchmark-outbox.mjs) measures these costs against the [declared workload gates](spec/outbox.md#measurable-implementation-acceptance). Consult [validation](validation.md) for actual evidence, not the maximum configurable limits.

New instances also initialize two optional physical accelerators: a covering index on `bodies(body_ref, byte_count)` and a record-change journal bounded to 1,024 events. Transactional insert/update/delete triggers record affected keys, including both keys for a move. During one preparation, an ordinary writer captures the full raw records once. After a conflict, it can refresh only changed keys in the next read snapshot, then construct fresh state and lazy descriptors. Instance metadata and body sizes are read again on every attempt. The ordinary writer drops its raw image after that preparation. The final writer lock and change-token check still apply.

Incremental refresh requires known table/trigger definitions, an unchanged SQLite schema version, and complete sequence coverage. Missing or unrecognized optional structures, a schema change, or an incomplete retained interval selects full capture. Actual SQLite errors remain errors. Schema 4 stores work without these accelerators. Ordinary opens, read-only access, and repeated identical creation don't install them. New offline migration and restore targets receive them. These optional accelerators do not change logical state or the API version. Every writer must support storage schema 4, including the action kinds and uncertainty policies it persists. The triggers maintain the journal even for writers that do not consume it.

Only live recipient items and retained outgoing records own content references. Unrelated fields, such as a command environment variable named `bodyRef`, cannot retain message content. Sender pruning and recipient deletion are independent. Changed or deleted owners nominate content for collection. After applying the record changes, the same transaction checks those candidates against all persisted sender and live-recipient references before deleting bodies. Shared content and transfers between owners within one transaction remain intact. The final reference removes the logical body record. SHA-256 collision resistance is assumed. Fingerprints are not encryption or anonymization.

SQLite uses WAL journaling, `synchronous=FULL`, `fullfsync=ON`, and `checkpoint_fullfsync=ON`. The latter two request stronger flushing where supported by the platform VFS. Acknowledged commits survive process termination under SQLite's transaction guarantees. Machine-restart durability depends on filesystem/hardware flush behavior. See [FULL/WAL durability](https://www.sqlite.org/pragma.html#pragma_synchronous) and [WAL's same-host storage requirements](https://www.sqlite.org/wal.html). Process-kill tests do not establish power-loss durability. Shared network filesystems and remote hosted database drivers are not supported by this adapter.

The SQLite busy timeout follows the selected call budget and resets for each operation. Engine storage configures a busy timeout of at most 100 ms per storage attempt, yields through the event loop, and retries only normalized SQLite busy/locked errors or a pre-callback snapshot conflict, each with a known `noEffect` outcome. Those retries remain bounded by the operation budget and remaining lease time. Bounded operations check the remaining monotonic budget before commit. Synchronous JSON work, filesystem calls, and a flush cannot be preempted, so this is not a hard real-time deadline. A failed commit with uncertain outcome remains `unknown`. Failure before a commit attempt is `noEffect`. Neither result establishes whether a different in-flight caller can commit. Preserve the original message/request identity.

## Idle reconciliation

The foreground engine still checks for changes on every wake and records periodic reconciliation under its ownership fence. After a full evaluation, it can reuse the next notification and outgoing deadlines while both lanes are idle. An unchanged sweep reads settings and updates the reconciliation timestamp and epoch without rebuilding keyed records or body sizes.

The SQLite adapter samples `PRAGMA data_version` before reading the evaluated snapshot. That value detects commits from other connections. The adapter also invalidates the observation before its own commits, except for heartbeat and idle reconciliation bookkeeping. Change signals interrupt sleep. A missed signal leaves the next durable check in place. Stores without change tracking use full evaluations.

Startup, changed work, elapsed deadlines, and changes to inspection executable availability all require fresh evaluation. A settings revision that hasn't been reconciled also requires a fresh sweep so attempt pruning follows the current limit. After recording an idle sweep, the engine rechecks the work version before sleeping. An unsignaled commit after that check still relies on the next wake.

## Active notifications

The foreground SQLite engine keeps raw records for inboxes, routes, peers, attempts, unread inbox messages, and sends with unresolved recipients or active claims. Outgoing admission also needs the send at the rotation cursor, which can already be complete. The adapter looks it up by key when it falls outside this set.

The first capture scans the records once. Later calls read the metadata row and refresh changed keys from the journal in the same read transaction. A read or archive removes a message from the set. Restoring unread inbox placement adds it again. A journal gap or schema change requires a fresh capture. If the optional journal is unavailable, the adapter uses ordinary full snapshots.

Each call gets fresh descriptors. Admission and settlement still check ownership and current state under the same writer fence. Writes compare only the records included in the snapshot, preserving omitted history. These calls skip the body-size index and can load an outgoing body by reference. Startup, shutdown, bounded steps, outgoing invocation and settlement, ordinary sends, and explicit status queries can still load retained history. The cost of notification evaluation also grows with the number of unread inbox messages and retained attempts.

## Initialization and file protection

Creation publishes a private initialization identity, commits storage, then atomically links a fully written and synced manifest. It never replaces existing unrelated files. Exact creation can finish a matching interrupted initialization. A different identity, schema, or intent fails explicitly.

New directories use `0700`. New manifests, databases, initialization records, and signals use `0600`. Existing parent permissions remain unchanged. SQLite manages WAL/shared-memory permissions through its VFS. Protect the entire instance and backups. Credentials referenced by peer configuration belong in private files. Command environments are stored privately and redacted in public observations. Storage is not encrypted at rest.

The database reserves `.init`, `.signal`, `-wal`, `-shm`, and `-journal` artifact paths. Offline adoption checks both target files and their artifacts against the source manifest, database, and reserved artifacts, including canonical paths through symlinks. It refuses existing target artifacts. Use a separate target directory.

## Engine ownership and outgoing effects

One owner/epoch lease coordinates both outgoing dispatch and recipient notifications. Default lease duration is 10 seconds, with a 2-second heartbeat. Admission and settlement require current ownership and the expected claim. The engine yields between storage operations and bounds each admission batch so ready results and heartbeat timers can run. It renews a due lease before further storage work and rechecks stop state inside admission. A renewal uses the existing owner/epoch fence and never revives an expired lease. Both worker lanes count storage wait and admission-commit time against the attempt deadline. Monotonic checks before effects supplement abort timers, which synchronous storage can delay. Losing ownership preserves uncertain external effects. It does not prove that a process died or retract requests already sent.

Structured diagnostics distinguish an observed active competitor, expired own lease, changed owner/epoch, and missing lease. Mismatch takes precedence over expiry. Storage errors stay storage errors when an observation cannot be obtained. Supervisors should retry uncertain status inspection and reacquire through ordinary engine startup. There is no force-acquire mode.

Outgoing timers, claims, cancellations, and per-destination outcomes persist independently of notifications. The engine recovers without the original caller and without recipient bodies as a source. Notifications may remain disabled. An unavailable worker does not lose committed work, but persistence alone does not progress it.

## Capacity, pruning, and backup

Default capacity is 256 MiB of unique retained body bytes and 100,000 qualified message identities. Configurable maxima are validation bounds, not measured deployment capacity. New commitments fail explicitly when limits or disk space prevent recording. Already committed work is not evicted. An unresolved destination can remain uncertain indefinitely. Identity/deduplication and mutation-receipt metadata do not expire automatically, so monitor disk and backup growth.

Completed outgoing bodies stay until explicit pruning. Active unresolved requests retain full recovery content. After cancellation, content may be pruned when remaining reconciliation uses only metadata. Pruning does not reset outcomes or restart dispatch. Recipient deletion removes only that copy. SQLite free pages, WAL, backups, other copies, and previously fetched data may retain bytes. Neither operation promises secure erasure.

For an intact backup, stop engines, transport listeners, and all writers. Close connections, then use SQLite's backup API or successfully run `PRAGMA wal_checkpoint(TRUNCATE)` before copying the closed database, initialization identity, and manifest. Do not delete a live WAL or copy only the database during writes. Keep source files until independent verification completes.

## Offline migration to schema 4

Use one source revision across clients, engines, and storage handles. Schema 4 stores command, HTTP, and registered handler descriptions in the existing route records. The SQLite layout hasn't changed, but schema 3 engines can mistake a new action kind for an unusable command and persist a block. Both SQLite `user_version` and the instance's schema marker are now 4. Older engines reject the database before lease acquisition. This build rejects ordinary opens of schema 1, 2, and 3 with `SCHEMA_UNSUPPORTED`. Never edit either marker or pass an open handle between builds.

Use migration for an intact, stopped schema 1 or 3 source. Keep schema 2 data with its matching executable. There is no schema 2 conversion. Use [restore](#restore-discontinuity) for backups or quarantined history.

Stop all source clients, engines, transport listeners, and writers. If an owner or an unsettled claim remains, migration returns `ENGINE_BUSY`. Use the matching source build to recover and stop cleanly before trying again. Recovery may perform eligible work. A quarantined source returns `RECOVERY_BLOCKED`.

Run `instance migrate --input @/absolute/path/migration.json` with a file like this one.

```json
{
  "sourceManifestFilePath": "/srv/inbox-old/instance.json",
  "targetManifestFilePath": "/srv/inbox-new/instance.json",
  "targetDatabaseFilePath": "/srv/inbox-new/state.sqlite"
}
```

The core equivalent is `migrateInstance(input)`. The operation reads a consistent source snapshot, checks referenced content, and creates separate schema 4 files. Complete adopted state commits before the target manifest is published. It preserves recipient content, read/placement/notification controls, known send outcomes, deletion facts, and mutation receipts. Source files are never upgraded in place. A failed adoption may leave private partial target artifacts. Inspect them and choose a fresh target instead of overwriting or interpreting failure as success.

A schema 3 migration preserves the instance ID, recovery generation, and peer bindings. This lets queued sends match the recipient generation they already expect. The new copy retains routes, command environments, pacing, attempts, effect IDs, holds, and unresolved outgoing work. The owner epoch and instance revision advance, and previous list cursors expire. Verify these facts and the copied message bodies before switching every process to the new manifest. Keep the old copy stopped. Running both copies can duplicate effects. Once either copy advances, switching to the other can lose history and requires reconciliation.

Schema 1 send fingerprints don't reveal missing bodies or undeclared senders. Known-ID `message status` reports preserved outcomes with `outgoingRecorded:false` and `historicalContentUnavailable:true`. They are not fabricated into owned outboxes. Reusing a legacy message ID to send returns `HISTORY_UNAVAILABLE`. No new acceptance or history is created. New sends require an existing sender identity. Automatic recovery starts with complete requests committed under the current schema.

Verify the target's instance identity, recipient samples, statuses, controls, and schema before switching consumers. This procedure assumes the operator stopped every writer. A database snapshot cannot prove that an external process will never write afterward. No task or library call migrates consumers' live data automatically.

## Restore discontinuity

Restarting with intact history is ordinary recovery. Restoring an older backup can erase acceptance, deduplication, or cancellation. An unchanged instance address cannot prove continuity, and a generation counter restored from that same snapshot cannot detect the rollback itself.

`instance restore` (core `restoreInstance`) takes the same three path fields as migration, using a schema 3 or 4 backup. It creates a new quarantined schema 4 copy, rotates `recoveryGeneration`, and sets `recoveryBlocked:true`. Read-only status/history and historical receipts remain available. New commitments and automatic dispatch are blocked, including all notification actions and outgoing transport from both engine step and engine run. Notification status reports `recoveryBlocked` with no due-work wakeup time, while historical attempts and message progress remain inspectable. An inspector crash and lease reacquisition do not settle pre-restore attempts, alter route pacing, or prune history, even if the configured retention limit is lowered. Elapsed cooldowns, route re-enablement, and explicit notification retry do not lift quarantine. Identical retries may report retained blocked status without advancing it. There is no automatic unblock or uncertain retry that adopts a replacement generation.

Offline adoption clears host-specific observations of skipped routes and the inspection executable, and rotates the cursor signing secret. All four list operations reject cursors from the source or another restored generation with `CURSOR_INVALID`. Ordinary process restart preserves the secret and continuation. Existing restored copies are not retroactively modified by opening them.

A receiver checks the pinned generation before new acceptance. A sender retains it before dispatch. Changed generation identifies discontinuity but does not reconstruct missing facts. A restored sender is likewise blocked so lost cancellation cannot silently resume dispatch. Reconcile from surviving trustworthy evidence. If continuity cannot be established, retain the quarantine for inspection and create a deliberately new instance identity for new communication. Remote peers must be explicitly configured for that new identity. Undeclared rollback under an unchanged address/generation is unsupported.

## Adapter interface and roadmap

A verified handle supplies synchronous `read(callback, options)`, atomic serialized `transact(callback, options)`, `context.instanceManifestFilePath`, and `close()`. It may expose its verified immutable `instanceId` to avoid redundant identity reads. Callbacks must not await or perform external effects. Internal engine calls pass `busyTimeoutMs` to bound each synchronous lock wait and use `metadataOnly:true` for settings reads and ownership renewal. Metadata-only callbacks see the small instance row without keyed collections or body access, and their writes must preserve those omitted records. The optional `engineWork: true` hint selects the [active notification records](#active-notifications) for foreground engine operations. An adapter can ignore it and supply complete state. Ordinary direct transactions retry snapshot preparation within one bounded preparation budget. Engine calls pass `maxSnapshotAttempts:1`, so a stale snapshot returns `STORAGE_UNAVAILABLE` with `noEffect` and `storageCode:SNAPSHOT_CHANGED`, without inventing a SQLite error code. The engine then yields and checks lease renewal before retrying. Supplied overall deadlines still apply, and preparation limits do not impose a new callback or commit deadline on an otherwise unbudgeted direct transaction. The engine wraps synchronous calls in asynchronous, budgeted retries. The logical state includes staged bodies and a lazy `loadBody` accessor. Transaction commits retain content atomically with references. Optional `signalChanges()` and `changeSignalFilePath` are wake-up hints, never the only recovery record.

Custom drivers must satisfy the same persistence, content, capacity, concurrency, restore, and fencing contracts and run the relevant suite. An in-memory fixture is not a durable backend. The test-only SQLite page cap provokes real `SQLITE_FULL` without filling the host disk. Hosted PostgreSQL/MySQL storage and additional transports remain roadmap work. Authenticated HTTP between independent SQLite instances is a separate shipped boundary, not a shared-remote-storage guarantee.

Transport resources are independently bounded: eight active request bodies, 32 connections, a 30-second request timeout, a 10-second header timeout, a 5-second keep-alive timeout, and a 64 KiB response maximum. Excess active requests receive `503 TRANSPORT_BUSY` and the sender retries with normal pacing. Request bodies are bounded using the configured body/recipient limits with JSON escaping overhead.

Offline copy operations honor the selected call deadline, including source lock waits and target creation. An interruption can leave target initialization artifacts. If the result reports an unknown outcome, inspect the target and preserve it for recovery, then select fresh unused target paths for another copy. Do not substitute ordinary `createInstance` input to resume an adoption, and do not assume the source was modified.

## Hold-aware storage boundary

Storage schema 3 introduced mandatory uncertain-outcome holds. Schema 4 retains those guarantees for every notification action. API and envelope versions remain 2. The [offline migration](#offline-migration-to-schema-4) preserves existing holds.

Revision 6.1 introduced a private field recording the active attempt's eligibility for a hold at admission. The earlier schema-3 draft at `94bd7a7` lacks this evidence for attempts already in flight. Stop it with no active attempts before switching builds. Use the same build for all writers and engines. Protection across edits applies to newly admitted attempts and cannot reconstruct earlier external effects.
