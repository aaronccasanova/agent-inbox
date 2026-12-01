# Storage, concurrency, and recovery

The shipped `sqlite` adapter uses Node's bundled SQLite on a local filesystem. Its closed options shape is `{ "databaseFilePath": "/absolute/path/state.sqlite" }`. Use Node 22.23.2 or newer with SQLite 3.51.3 or newer. The adapter checks the SQLite version before opening application state. Earlier versions are refused to avoid the documented concurrent [WAL-reset defect](https://www.sqlite.org/wal.html#walreset).

This release has been exercised on macOS arm64 with local APFS storage. Linux/POSIX is an intended portability target, but no Linux execution evidence accompanies this release. Windows, network filesystems, shared storage across hosts, remote access, hostile tenants, and power-loss testing are outside the validated profile. There is no listener or external telemetry.

## Transaction boundary

One SQLite row holds the complete logical instance document. A mutation uses `BEGIN IMMEDIATE`, reads the current document, applies the operation, updates that row, and commits. This deliberately simple first backend serializes writers and gives consistent reads. The cost of reading, cloning, and rewriting grows with total retained instance state. It is appropriate to measure actual workloads before adopting it for large archives. The public adapter boundary permits a more granular backend later without changing message semantics.

Acceptance commits the recipient item, immutable intent fingerprint, recipient outcome, and ordering position together. Selected mutations commit all selected changes and their receipt together. Independent updates read the latest committed state under the same transaction. SHA-256 fingerprints compare normalized RFC 8785 intent after deleting content. This relies on SHA-256 collision resistance. Fingerprints are neither anonymization nor body recovery.

SQLite uses WAL journaling, `synchronous=FULL`, `fullfsync=ON`, and `checkpoint_fullfsync=ON`. The latter two request stronger flushing where supported by SQLite's platform VFS. Acknowledged commits survive process termination under SQLite's transaction guarantees. Machine-restart durability depends on the local filesystem and hardware honoring flush requests. [SQLite documents the FULL/WAL durability assumptions](https://www.sqlite.org/pragma.html#pragma_synchronous), and [WAL requires same-host local storage](https://www.sqlite.org/wal.html). Killing a process does not establish power-loss durability.

The default busy timeout follows the selected call budget. Reads check the remaining monotonic budget, and mutations check it before commit, including calls through verified open handles. Synchronous JSON parsing, filesystem calls, and an in-progress SQLite flush cannot be preempted, so the budget is not a hard real-time return deadline. A commit already established as durable remains accepted even if a slow flush crosses the budget. Temporary lock or I/O failures preserve caller identity. Failure before a commit attempt is `noEffect`. A failed commit whose result cannot be established is `unknown`. An uncertain send/control result includes a body-free status query cue. Retry the original input and ID. Never turn uncertainty into a new logical send.

## Initialization and permissions

Creation atomically publishes a private `.init` identity record, initializes the SQLite state transaction, then atomically links a fully written and synced manifest into place. It never replaces an existing manifest. Exact creation can complete a matching interrupted initialization. A different intent, stored identity, schema, or manifest fails explicitly. A crash that corrupts the initialization record requires operator inspection rather than speculative overwrite.

New directories use mode `0700`. New manifests, databases, initialization records, and signal files use `0600`. Existing parent directories retain their permissions. SQLite creates its WAL/shared-memory files according to its database/VFS rules. Protect the whole directory, including backups. Explicit sharing is the operator's responsibility. Route environment values are stored in the private database and redacted from public observations and receipts. They are not encrypted at rest.

The `.signal` file is a best-effort change hint. A missing or unwritable signal cannot retract acceptance. The engine also reconciles authoritative state periodically.

## Engine ownership and external effects

One instance-wide lease has a random owner ID and monotonically increasing epoch. The engine refreshes it every two seconds. A lease older than ten seconds is reported as an unknown observation. A replacement can acquire expired ownership and increments the epoch. Every admission and live result checks the owner, epoch, and unexpired lease inside its transaction. A resumed old owner cannot change current stored progress.

Admission records exact covered message IDs, positions, generations, control revisions, route revision, and deadline before invoking an action. The external command is outside the database transaction. An abandoned invocation is recovered as uncertain, including a crash before invocation when non-invocation cannot be proved. The replacement applies the ordinary failure schedule and persists one recovery admission floor per route. Clean steps and clean stops create no recovery floor.

Repeated step processes therefore progress after the persisted floor passes. Existing due times, sampled jitter, modes, focus, and failure counts survive. A stale item result cannot advance a rearmed generation or a generation whose controls changed. A stale route result cannot block its replacement.

External notices can duplicate after timeout or interruption. Terminating a child does not guarantee that descendants, queued input, or remote effects stop. Submitted means the command completed its submission step. It never means the agent read or understood a message.

## Retention and backup

Bodies remain until explicit recipient deletion. Delete removes that recipient's content from public retrieval and stored logical state. SQLite free pages, WAL, backups, other recipients, and previously fetched content may still contain old bytes. This is not secure erasure.

Send fingerprints/outcomes, deletion facts, and minimal mutation receipts never expire automatically. Their growth is intentional. Detailed attempts and exact notice membership retain the configured latest settled count per inbox, across route revisions, plus active recovery records. Latest block evidence survives history pruning. A pruned notice returns `NOTICE_UNAVAILABLE` even if the current inbox looks similar.

For a backup, stop all engines and writers, close connections, then use SQLite's backup API or open the database and run a successful `PRAGMA wal_checkpoint(TRUNCATE)` before copying the closed database, `.init` record, and manifest. Do not remove a live WAL file or copy only the database while writes continue. Keep exact storage paths in the manifest unless deliberately relocating and independently verifying the matching instance.

Restoring an older backup is a rollback. Messages, deduplication history, and receipts committed later are lost. Reusing those lost identities can produce a new acceptance or effect. Restart recovery cannot reconstruct that history. Keep later data separately for deliberate reconciliation.

Schema version 1 is the only supported schema. Newer or mismatched data fails before application writes. There is no migration from a prior product schema in this first release. A future migration must run with engines/writers stopped, preserve all identities and progress, and retain a verified backup. Never edit the schema version to bypass this check.

## Adapter interface

An already-verified adapter handle can be passed as the explicit API context instead of a manifest context. It supplies synchronous `read(callback, options)`, atomic serialized `transact(callback, options)`, `context.instanceManifestFilePath`, and `close()`. Dispatch supplies an absolute monotonic `options.deadlineAtMonotonic` for bounded operations. Adapters must check the remaining budget and report uncertainty honestly if a commit outcome cannot be established. Optional `signalChanges()` and `changeSignalFilePath` provide hints. Transaction callbacks must not await, invoke external actions, or leak mutable state. The shipped implementation is in `packages/core/src/storage.mjs`.

Custom adapters must preserve all normative persistence and fencing guarantees and run the same contract suite before claiming conformance. An in-memory test fixture is not a durable adapter. The test-only SQLite connection page cap is used to provoke real `SQLITE_FULL` without filling the host disk and is not a manifest setting.
