# Validation report

## Active notification cost

On December 24, 2026, the build and all 447 tests passed at `c82abcdd2fd1c1d1141f515b88bc0d5810391757` on Node 22.23.2 using the [commands below](#idle-reconciliation). All 30 idle engine and storage journal tests also passed on Node 26.15.0. Neither run had any skips or cancellations.

The [active notification benchmark](../scripts/measure-active-notifications.mjs) compares checkout roots in order. To measure one revision, omit both paths.

```sh
node scripts/measure-active-notifications.mjs 1500 /path/to/previous-checkout .
```

The benchmark starts both engines in fresh processes from the same seeded SQLite image with 1,500 archived, read messages. After a 2.5-second warmup, a separate process sends one message in each of four eight-second windows. The handler returns `submitted`. The benchmark checks that each attempt settled and covered exactly the new message. CPU time covers the foreground process, excluding startup, the sender, and shutdown.

| Source | Engine CPU per window (ms) | Median (ms) | Full snapshots per window |
| --- | --- | ---: | --- |
| `49f561e` | 230.835, 219.054, 288.084, 247.542 | 239.2 | 8, 8, 11, 8 |
| `c82abcd` | 37.076, 26.481, 33.735, 62.909 | 35.4 | 0, 0, 0, 0 |

The paired run used an Apple M1 Max on macOS arm64, Node 26.15.0, and SQLite 3.54.1. The revised engine still made eight calls per window that needed keyed records. Full snapshots here include the body-size index. The [engine tests](../tests/engine-idle.test.mjs) also check the actual SQL for record and body-size scans after warmup. The [journal tests](../packages/core/test/storage-journal.test.mjs) cover rollover, missing triggers, changed eligibility, and a completed send at the rotation cursor. A [journal rebuild](storage.md#active-notifications) can still scan all records. These samples do not measure the cost of sending or a large unread backlog.

With change hints disabled, a send committed after the settings read on an idle pass waited for another sweep on `49f561e`. The revised engine observes that write before returning to sleep. A commit after the last version check can still wait for reconciliation.

## Idle reconciliation

On December 24, 2026, the build and all 443 tests passed on macOS arm64 with Node.js 22.23.2 and SQLite 3.51.3. No failures, skips, or cancellations. The implementation and tests are in `92759673ebece7e1eb61f664c26bcc1dc7550dd5`.

```sh
node scripts/build.mjs
node --test --test-concurrency=4 packages/core/test/*.test.mjs packages/cli/test/*.test.mjs tests/*.test.mjs
```

The [idle tests](../tests/engine-idle.test.mjs) count full snapshots after startup. Three unchanged five-second sweeps loaded retained history 12 times on `44b62f0` and zero times on the revised engine. They also exercise missed signals, timer expiry, settings changes between pruning and evaluation, and recovery when the inspection executable becomes available.

For [#19](https://github.com/aaronccasanova/agent-inbox/issues/19), a separate process seeded 1,500 archived, read local messages with completed sends and retained acceptance records. Both engines measured the same idle instance in fresh processes with no configured routes, listeners, or status polling. These two consecutive 20-second samples followed a 2.5-second warmup on an Apple M1 Max with Node 26.15.0 and SQLite 3.54.1. CPU is process time as a percentage of one core.

| Source | CPU | Resident memory |
| --- | --- | --- |
| `44b62f0` | 1.898%, 2.334% | 165, 171 MiB |
| `9275967` | 0.043%, 0.191% | 132, 82 MiB |

The measurement excludes seeding and startup CPU. Resident memory still includes startup allocations and depends on garbage collection. These samples do not establish a memory bound or active delivery throughput. See [idle reconciliation](storage.md#idle-reconciliation).

## Revision 9 notification delivery

On December 23, 2026, the build and all 435 tests passed on macOS arm64 with Node.js 22.23.2 and SQLite 3.51.3. No tests failed, skipped, or were canceled. The implementation and test sources are in `0f39725b75fa2d62911f6384b50e662105e716a1`. The [assertion map](acceptance-coverage.md#notification-delivery-actions) distinguishes the main suite from separate probes.

```sh
node scripts/build.mjs
node --test --test-concurrency=4 packages/core/test/*.test.mjs packages/cli/test/*.test.mjs tests/*.test.mjs
tsc --noEmit --strict --target es2022 --module nodenext packages/core/test/notification-contracts.test.mts
```

The declaration check used an existing TypeScript 5.9.3 installation. In separate real-time checks, a handler stalled the event loop for 10.5 seconds under each policy. The old owner lost its lease. The next owner recorded `OWNER_ABANDONED`. Retry used a new notice ID and the original effect ID. Hold prevented a second invocation.

The HTTP tests deliberately race reuse of an idle socket against closure by the receiver. A fresh connection avoids that reuse race. A receiver can still commit and disconnect before acknowledging the POST. The tests verify both retry and hold in that case.

Run the following checks with a local source export of `2a06bd85ce80f471cef0b8b747aeed7b518edb58` and an existing project containing the MCP client and server SDKs, respectively.

```sh
node scripts/verify-schema-boundary.mjs /absolute/path/to/previous-source 2a06bd85ce80f471cef0b8b747aeed7b518edb58
node scripts/verify-notification-events.mjs /absolute/path/to/sdk-project
```

The previous engine refused step, startup, and ordinary mutations without changing the schema 4 database. Offline migration preserved the schema 3 source and copied its generation, command hold, effect ID, receipts, and messages.

The optional SDK 2.6.0 probe observed matching notices and reminders at two authorized push clients through the public handler API and a separate loopback HTTP receiver. An invalid event raised a publisher error even though `emit()` resolved. The probe also checked readiness, optional effect IDs, access denial, expired coverage, and quiet unread messages. It used isolated instances and no live model. It makes no claim about production deployment, replay across server restarts, or agent activation.

## Revision 8 engine startup

The build and all 394 tests passed with zero failures, cancellations, or skips on December 21, 2026, using Node.js 24.22.1 and SQLite 3.53.4 on macOS arm64. The tested engine and test sources are in `1ba6df7b025cd4ec9b40182610446e1912abb85e`.

```sh
node scripts/build.mjs
node --test packages/core/test/*.test.mjs packages/cli/test/*.test.mjs tests/*.test.mjs
```

For [#15](https://github.com/aaronccasanova/agent-inbox/issues/15), a separate CLI probe paused the first process for 14.1 seconds after SQLite committed its lease. One of two contenders took over after expiry. On `dccee58` the first process then reported the successor's ID and epoch in `started`. With the fix it reported its own ID and epoch. Both runs rejected further work by the original owner with `ownershipChanged` and left the successor in control. See the [regression coverage](acceptance-coverage.md#engine-startup-and-reconciliation).

A local timing probe used one open SQLite store containing 10,000 quiet sends with distinct 1 KiB bodies. It alternated the baseline and revised foreground engines, with one warmup and six measured starts each. Median time to return a handle fell from 263 ms to 163 ms. The median interval from successful `BEGIN IMMEDIATE` through acquisition `COMMIT` rose from about 80 ms to 84 ms. Building the observation now counts records while holding the write lock. These small, uncontended samples don't establish concurrent writer latency or a performance guarantee.

## Revision 7 notification retries

On December 16, 2026, implementation `1103048df3b2242dffbc803f0748d786c33ce51d` passed the local build and **389 tests with zero failures, cancellations, or skips** in 47.10 seconds on macOS arm64 with Node.js 24.22.1 and SQLite 3.53.4. The suite used disposable instances, local processes, and loopback transport.

```sh
node scripts/build.mjs
node --test packages/core/test/*.test.mjs packages/cli/test/*.test.mjs tests/*.test.mjs
```

For #12, the baseline at `fae716c` kept the failure delays of 5, 15, 30, 60, 120, and 300 seconds with deterministic jitter. Adding B before the last deadline still left A and B waiting until expiry. The [readiness cases](../packages/core/test/notification-readiness.test.mjs) preserve those delays without a signal. With a busy refusal and a 300-second backoff, a matching signal permitted one check at the five-second pacing boundary. A separate foreground test used an actual command and real time. These checks do not measure real queue latency.

For #13, the same baseline produced four unique notices and four writes for A after an acknowledgement loss, retry, reminder, and new unread generation. The [effect cases](../packages/core/test/notification-effect.test.mjs) use a command that creates an exclusive file for each key. The default still produces four writes. Opting in produces four notices and three writes. An engine killed after invocation also retries with the same key after takeover. A blocked retry followed by repair on the same command retains the key. Adding B changes the key so the previous batch cannot suppress B. The receiver still owns durable deduplication.

The [acceptance map](acceptance-coverage.md) distinguishes controlled outcomes from process tests. These changes retain API 2 and storage schema 3. Use one build for all writers and engines. No live receiver, host sleep, or power-loss behavior was tested here.

## Revision 6.1 hold behavior across route edits

The [PR #11 report](https://github.com/aaronccasanova/agent-inbox/pull/11#issuecomment-7788994308) reproduced at `94bd7a7`. A command flushed its notice ID, disabled its route, and returned `uncertain` with code `ACK_LOST`. Re-enabling the same command and advancing past pacing deadlines produced a second write for one accepted, unread message. With the correction, all three timings keep the route held until explicit resolution.

| Disable timing | First result stale | Writes at `94bd7a7` | Writes with fix |
| --- | --- | ---: | ---: |
| Before settlement | Yes | 2 | 1 |
| After settlement | No | 1 | 1 |
| Never | No | 1 | 1 |

In a separate crash test, the engine received SIGKILL after the command flushed a write and before the engine recorded the outcome. Pausing, toggling, or editing only timing before takeover each reproduced the second write at `94bd7a7`. Each now retains the original cause and produces one write. A replacement command remains free to run. Policy changes take effect on the next admission.

Of the 15 new [regression cases](../packages/core/test/notification-hold.test.mjs), eight failed on the prior head and seven controls passed. All 26 hold tests passed on the corrected build. The build and full suite below passed on Node.js 24.22.1 with **357 tests, zero failures, zero skips** in 41.53 seconds. These runs used fresh SQLite instances. The [storage notes](storage.md#hold-aware-storage-boundary) explain the limit for attempts already active on the earlier draft.

## Revision 6: uncertain notification holds

Issue #10 was reproduced against baseline `3112ec32952a523d296c3663c2c4b9e60093c0a8` on Node.js 24.22.1 with fresh SQLite instances, a virtual clock, and an actual command that flushed its append before reporting `uncertain`. Both cases produced two appends with distinct notice IDs: A then A, and A then A+B when B arrived before retry. Message acceptance occurred only once, and the first uncertain attempt left repeat stage zero.

The optional hold policy now stops further route admissions until an explicit resolution matches the causing attempt and original route revision plus the current route revision. Eleven [regressions](../packages/core/test/notification-hold.test.mjs) exercise default retry, actual command effects, later arrivals and direct retrieval, persisted holds, read/focus/suppression changes, preserved cooldowns, stale resolutions, route edits and policy changes, lost response recovery, historical receipt replay, retention limit one, CLI/JSON/API parity, and obsolete route results. A separate engine process is SIGKILLed after the flushed append and before settlement. Recovery records uncertain and performs no second append until resolution.

Build and the full suite passed **342 tests, zero failures, zero skips**, in 36.94 seconds on macOS arm64, Node.js 24.22.1, SQLite 3.53.4. The eleven hold regressions passed again after strengthening the explicit post-arrival timer and suppression assertions. Commands use only existing local code and builtins:

```sh
node scripts/build.mjs
node --test packages/core/test/*.test.mjs packages/cli/test/*.test.mjs tests/*.test.mjs
node --test packages/core/test/notification-hold.test.mjs
```

Storage now uses schema 3 while API/envelope version 2 remains unchanged. The [schema-boundary script](../scripts/verify-schema-boundary.mjs), run against an exported baseline `3112ec3` source, verifies that its actual `createInbox`, `sendMessage`, and `stepEngine` refuse schema 3 with `SCHEMA_UNSUPPORTED` and `noEffect`. Database hashes stay unchanged and retained content remains available. The same script creates a genuine schema-2 instance with the prior implementation, then verifies current-reader refusal and unchanged bytes. Existing explicit schema-1 import and current-schema quarantined restoration tests pass. This commit provides no schema-2 conversion, and no live instance was migrated or activated.

The hold does not establish external acceptance, completed agent work, exactly-once effects, power-loss durability, or a real agent integration. It delays notifications for the entire route, including newer messages. The prior revision's measurements and compatibility observations below remain historical evidence for their named source revisions.

## Revision 5: durable outgoing responsibility

The initial verified implementation and tests are commit `3b35094469ae22ed3ee94ce498f4c7a6bcce43a4`. A fresh local clone passed `pnpm install --frozen-lockfile`, `pnpm build`, and `pnpm test` on December 13, 2026 (December 14 UTC): **181 tests passed, zero failed, zero skipped**, in 23.27 seconds. Tests require local socket and filesystem-event access. A restricted run that denied loopback binding was not used as conformance evidence. The successful run used macOS arm64, local APFS, Node.js 22.23.2, SQLite 3.51.3, and pnpm 11.4.0.

### PR review corrections

The response-validation, restore-quarantine, and CLI-diagnostic corrections passed `pnpm build` and the complete `pnpm test` suite on December 13, 2026 (December 14 UTC): **208 tests passed, zero failed, zero skipped**, in 25.30 seconds on the same runtime profile. At that checkpoint, the [acceptance map](acceptance-coverage.md) retained 185 scenarios with 184 verified test-title anchors. All 612 local documentation links were checked.

Nineteen real loopback transport cases commit recipient acceptance before returning an unusable response, including JSON primitives, malformed envelopes/receipts, nonboolean success, inconsistent status, authentication rejection, and unverified identity/generation/protocol. Each case preserves uncertainty, allows another destination to complete, and recovers the original receipt after cancellation and body pruning without a second body transmission. Separate preflight and TLS assertions preserve known non-acceptance without erasing earlier uncertainty. The new malformed-response regression fails on the prior PR head with an uncaught null-property error.

Four restore regressions fail on the prior head and pass with the fix. Real backup/restoration and command-marker tests cover both engine modes with notification and outgoing work due, elapsed pacing, route re-enablement, explicit retry, and retained active-attempt history. A controlled admission-boundary injection verifies the invocation recheck. The CLI regression also fails on the prior head and passes with the fix: an unreadable temporary SQLite database yields the same normalized SDK and CLI failure envelope, including retryability and SQLite details. Selector validation and context-free commands retain their behavior.

These corrections do not change storage layout or the wire/API version. The retained-history measurements, runtime workload, snapshot check, and actual prior-writer check below remain evidence for the initial clean source revision. They were not rerun for this focused correction, and no new performance, platform, deployment, or live-integration claim is made.

### Worker progress and restored-history corrections

The storage and worker corrections passed `pnpm build` and the complete ordinary `pnpm test` suite on December 13, 2026 (December 14 UTC): **310 tests passed, zero failed, zero skipped**, in 32.50 seconds on the same runtime profile. The acceptance map retains 185 scenarios with 237 verified test-title anchors. All 745 local documentation links passed checks, including the final evidence reports. The concurrency test now holds its first callback until the second arrives, replacing a 15 ms overlap assumption with an explicit assertion of concurrent invocation.

The first scheduling correction at `757a1ab6e69fd8113e81645ccf64dd755ac2ab45` passed the 255-test suite but failed its [clean-source progress workload](worker-progress-before-storage-fix.json): all concurrent clients finished, while the worker acquired one lease and then failed with SQLite busy before committing a renewal or attempt. All 16 obligations remained unresolved. This exposed write-lock starvation that an earlier exploratory pass had missed. The test does not imply message loss.

The lazy-record correction at `47d2dc90bd5db3a3d2da300b110d3ee9f7210a4e` passed the 263-test suite and one clean worker run, but [a second clean run failed](worker-progress-before-snapshot-prefetch.json) before any renewal or settlement. Shorter record processing alone did not prevent starvation while full raw snapshots were still captured under the writer lock. The sequential verification stopped on that failure.

The snapshot-prefetch correction at `14b9205ffd14849159d27399872069d88b097dab` then passed [three consecutive clean-source default-worker runs](worker-progress-before-journal.json). Each settled all 16 obligations in 16 attempts under one owner epoch, with matching receipts/bodies and clean shutdown. Workload times were 29.60, 29.70, and 30.19 seconds, with 14, 6, and 15 heartbeat observations. However, the subsequent [retained-history benchmark failed](outbox-measurements-before-journal.json): 1,000-history send/read-state p95 reached 279.23/443.22 ms against 250 ms, and 10,000-history send/read-state/ownership p95 reached 1760.20/1215.93/1440.01 ms against 1,000 ms. Repeated full snapshot capture after optimistic conflicts amplified latency. These failures were not accepted as final performance evidence, and the gates were not relaxed.

The storage correction shortens write transactions by decoding captured records only when accessed, skipping untouched records during persistence, and preserving lazy descriptors in scoped mutation candidates. Body collection checks changed ownership against the complete post-patch state in the same transaction. Eight new regressions cover detached snapshots, clone independence, prototype-like identifiers, rollback, replacements/deletions, shared bodies, and ownership transfers. A focused instrumentation test fails on the earlier storage implementation and verifies that point reads, sends, and read-state updates avoid decoding or serializing unrelated retained records and avoid a body-owner scan. Raw row/key and body-size enumeration remains.

Snapshot preparation now runs in a read transaction before writer acquisition. A same-connection change token captured before the snapshot is compared after acquiring the writer lock. Stale snapshots release the lock and retry before invoking the callback. Engine calls allow one snapshot attempt, then yield and check renewal before trying again. Direct preparation has one absolute budget. Deterministic two-connection tests cover commits during capture and immediately before writer acquisition, body pruning between phases, callback-once behavior, deadline exhaustion, and ambiguous write commits. Structural assertions keep full-record, body-size, and journal reads outside the writer lock. Unknown commits and lookalike errors are not retried.

The bounded record journal reduces retry cost without keeping a cache between operations. Deterministic regressions compare repeatedly refreshed state with a fresh authoritative snapshot, including changed metadata, new/deleted records, key moves, replacement, independent lazy values, and prototype-like identifiers. They cover exact 1,024-event continuity, overflow of that retained window, a missing event, absent/modified/recreated schema, sequence values beyond JavaScript safe integers, SQLite read failures, callback rollback, and an uncertain writer commit after a successful journal refresh. Missing clocks and sequence overflow reject writes atomically. Lifecycle tests verify fresh creation and adopted targets receive optional structures while older schema 2 instances remain usable without hidden DDL. Source database and manifest bytes stay unchanged during migration and restore.

The second integration review exposed a foreground-worker progress failure under retained-history load, cursor continuity across restored copies, and historical notification changes after a quarantined inspector crashed. The fixes keep the existing lease and outcome guarantees: the engine yields between storage operations, bounds admission batches, renews only a still-valid owner through the small metadata row, and retries only SQLite busy/locked failures or explicit pre-callback snapshot conflicts known to have no effect. Unknown commit outcomes and expired or changed owners remain failures.

New real-SQLite regressions verify metadata-only renewal preserves records and bodies, short engine lock waits do not leak into ordinary calls, base and extended lock errors retry safely, ambiguous commits never repeat, and persistent contention respects the step budget. Shutdown during admission or idle evaluation cannot start work or leave the engine sleeping. Delayed local acceptance is suppressed after its invocation timer aborts. Both worker lanes also compare elapsed monotonic time directly, so synchronous storage cannot bypass an overdue timer. Invocation, receipt lookup, and remote dispatch consume the time remaining since admission and the step budget instead of receiving a fresh full timeout. Focused regressions fail before the fixes and cover expiration during admission commit and state loading, shortened timers, preserved public deadlines, and unchanged expired-owner fencing. Earlier acceptance uncertainty stays unknown after a proven pre-invocation timeout.

All four list cursors survive ordinary reopen but fail with `CURSOR_INVALID` across older, equal-position, source, and sibling restored generations. Real backup/restoration exercises public API, SDK traversal, and CLI `--pages all` behavior. A separate inspector process receives SIGKILL, then replacement ownership after lease expiry preserves historical attempts, route pacing, retained message progress, and exact notice membership even with a lowered retention limit. The prior PR head fails both restoration regressions. Opening copies restored before this fix does not retroactively rotate their secrets.

A deterministic scheduling test makes individually bounded storage work span more than one lease and requires all eight outgoing commitments to settle under the same renewed owner. The dedicated [default-worker workload](../packages/core/test/workloads/worker-progress.test.mjs) separately uses real clocks, 10,000 distinct 1 KiB retained histories, 16 durable commitments from an exited sender, and three concurrent client processes making 60 sends, 60 read-state updates, and 60 page reads. It requires matching recipient receipts and bodies, no active claims, lease renewal under one owner epoch, and clean shutdown without caller resubmission or worker restart. This workload fails on the prior PR head with `ownLeaseExpired` and incomplete settlement. It is run separately from the ordinary suite to avoid competing test load.

These corrections preserve the logical schema and wire/API versions. New SQLite instances include an optional body-size index and a bounded transactional record-change journal. Existing schema 2 stores use full capture without hidden DDL. Earlier operation-cost, notification workload, snapshot, and prior-writer measurements remain evidence for their named revisions. The full-worker workload adds progress evidence for this finite local load, not a maximum-capacity, other-platform, or live-integration claim.

### Verified worker progress and retained-history measurements

The clean implementation at `57f99f7039fc88bfcb48f5943ec4e42778bdaaec` passed three consecutive [default-worker workloads](worker-progress-review-corrections.json), then the complete [retained-history benchmark](outbox-measurements-review-corrections.json). Source digests remained unchanged throughout, with clean working trees. Workloads ran sequentially without another test workload. Ordinary host activity was not controlled.

Each worker run used 10,000 distinct 1 KiB histories, 16 pending commitments from an exited sender, and three clients completing 60 operations each. All original sends settled in exactly 16 attempts with matching recipient receipts and bodies. The default worker renewed one owner epoch, retained no active claims, and stopped cleanly without restart or caller resubmission. Completion times below exclude seeding and include all clients and original settlements within the 60-second work budget.

| Run | Work completed | Heartbeat observations | Settled / attempts |
| --- | --- | --- | --- |
| 1 | 21.10 s | 11 | 16 / 16 |
| 2 | 21.10 s | 6 | 16 / 16 |
| 3 | 21.10 s | 10 | 16 / 16 |

The four-client benchmark retained its original forty measured samples per operation, two warmups per client, and predeclared p95 gates. The reporter now also preserves all forty-eight durations, per-client tails, warmup-inclusive statistics, and final source/harness provenance. Both the original measured gates and the supplementary warmup-inclusive checks passed at every size.

| Retained history | Body size | Send p95 | Read-state p95 | Ownership write p95 | Page p95 | Gate |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | 16 KiB | 23.35 ms | 8.36 ms | 7.18 ms | 4.73 ms | 250 ms |
| 1,000 | 16 KiB | 155.15 ms | 82.36 ms | 45.04 ms | 30.70 ms | 250 ms |
| 10,000 | 1 KiB | 659.11 ms | 548.19 ms | 491.07 ms | 226.64 ms | 1,000 ms |

These measurements use newly initialized SQLite instances with the optional covering index and record-change journal. Existing schema 2 instances without those structures retain full snapshot capture and are covered by compatibility tests, not by these latency results. The benchmark measures finite local operation costs. It does not establish a latency bound for every call, maximum configured capacity, or a general scheduling-fairness guarantee. Ownership samples still update engine metadata and an outgoing record. They are not metadata-only heartbeats.

### Initial correctness and process evidence

The initial acceptance map covered 185 scenarios with 176 exact test-title anchors. Scenario and test counts differ as tests cover multiple related assertions and process templates expand into several executions. The public schema now contains 39 operations. API major version, result envelope version, and persistent schema are 2. Manifest, client configuration, command notification payloads, and HTTP transport have separate version markers.

Real SQLite and separate processes verify caller-independent recovery with mixed and initially unaccepted recipients, deleted recipient copies, disabled notifications, stopped-worker status polling, worker restart, and SIGKILL after durable admission. Authenticated HTTP and HTTPS tests exercise trust failure, wrong credentials, dropped acceptance responses, cancellation/pruning races, exact receipt reconciliation, origin-qualified identity, bounded receiver overload, and restored receiver generations. Deterministic tests cover fair progress, capped retry pacing and both jitter endpoints, stale owner fencing, storage-error diagnostics, and local acceptance failures without losing unrelated work.

Offline adoption tests cover preserved legacy facts, unavailable historical sender content, explicit senderless legacy reply failure, body-reference independence, capacity refusal, source/target artifact collisions through symlinks, bounded lock waits, and interrupted target creation. A sender snapshot taken before later cancellation is restored through the public operation. A subsequent engine step admits no outgoing work, while surviving accepted receipts remain historical evidence with their original generation. Receiver restoration from before a lost acceptance blocks uncertain replay.

The [actual prior-writer check](adoption-verification.json), reproduced by [verify-schema-boundary.mjs](../scripts/verify-schema-boundary.mjs), runs the schema-1 implementation at `b22e168f129d0de718f3e14795c4353728a4be9b` against a new schema-2 target. Both inbox creation and sending return `SCHEMA_UNSUPPORTED` with `noEffect`. Database bytes and retained content remain unchanged, and neither proposed new effect appears. No live consumer data was migrated.

### Initial retained-history measurements

The initial clean source at `3b35094469ae22ed3ee94ce498f4c7a6bcce43a4` passed all [predeclared p95 gates](spec/outbox.md#measurable-implementation-acceptance) using four independent client processes. Each operation has 40 measured samples after two warmup operations per process. History and measured sends use distinct bodies of the stated canonical JSON size. The [complete report](outbox-measurements.json) records source digest, clean-tree provenance, environment, sample counts, p50/p95/max, seed duration, retained bytes, and database/WAL sizes.

| Retained history | Body size | Send p95 | Read-state p95 | Ownership write p95 | Page p95 | Gate |
| --- | --- | --- | --- | --- | --- | --- |
| 100 | 16 KiB | 10.28 ms | 10.32 ms | 9.44 ms | 6.91 ms | 250 ms |
| 1,000 | 16 KiB | 34.44 ms | 33.94 ms | 32.51 ms | 43.28 ms | 250 ms |
| 10,000 | 1 KiB | 262.42 ms | 264.13 ms | 258.59 ms | 259.27 ms | 1,000 ms |

The machine was an Apple M1 Max with 10 CPU cores and 64 GiB RAM. The 100-message case is a small baseline. The 1,000-message gate is 250 ms, and the 10,000-message gate is 1,000 ms for each operation. No other test workload ran concurrently with the final benchmark, though ordinary host activity was not controlled.

Ownership measurements are representative committed storage transactions updating engine epoch/heartbeat and outgoing-record revision. They isolate ownership/scheduling persistence cost rather than measuring a whole engine lifecycle or external delivery latency. Page measurements return 100 metadata candidates. Capacity refusal and preservation of prior obligations are separate correctness tests. Earlier exploratory runs exposed excessive mutation cloning and led to scoped candidate copies before this verified run. The gate values were not relaxed.

### Notification workload and snapshot

The existing 100-inbox/eight-route [runtime workload](../scripts/measure-runtime.mjs) was rerun against the same clean source. The [complete schema-2 report](runtime-measurements-v2.json) records its accelerated timing overrides, CPU/RSS scope, retained metadata/body bytes, growth, and actual results. In 12.76 seconds it observed:

- Zero attempts during 2.03 seconds idle, with 58.73 ms process CPU.
- One message reaching admission in 41 ms and child invocation in 82 ms.
- 100 local sends accepted in 718.81 ms, with eight notices covering all 100 messages.
- An unavailable action receiving no immediate retry, then retrying after cooldown while the message stayed unread.
- Two separate-process steps preserving due time and repeat stage, with one attempt followed by zero.
- 200 retained mutations adding 121,968 logical metadata bytes and 143,360 data-file bytes.

Final storage contained 103 retained messages, 103 sender records, 227 mutation receipts, and 12 detailed attempts. Sampled process peak RSS was 129,171,456 bytes. The repeated burst bodies physically deduplicate, so this workload supplements the distinct-body retained-history benchmark rather than replacing it. Throughput, latency, RSS, and accelerated growth are workload observations, not universal capacity or soak guarantees.

`pnpm package:snapshot` succeeded from the clean verified revision. Its `snapshot.json` identifies `3b35094469ae22ed3ee94ce498f4c7a6bcce43a4` and `sourceDirty:false`. Absolute executable invocation reports API 2 and schema 2 and exposes the new send schema. The passing automated suite separately copies a snapshot into a temporary isolated installation, removes the original, and uses the installed executable. No permanent installation, service, consumer migration, or publication was performed.

### Reproduce revision 5

Use the runtime and pnpm version above, a clean checkout, and permission to bind ephemeral local listeners and observe local filesystem events:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
AGENT_INBOX_PROGRESS_REPORT=/absolute/path/to/worker-progress-verification.json node --test packages/core/test/workloads/worker-progress.test.mjs
node scripts/benchmark-outbox.mjs /absolute/path/to/outbox-measurements.json 100,1000,10000
node scripts/measure-runtime.mjs /absolute/path/to/runtime-measurements-v2.json
node scripts/verify-schema-boundary.mjs /absolute/path/to/schema-1-checkout
pnpm package:snapshot --output /absolute/path/to/temporary-snapshots
```

Use `b22e168f129d0de718f3e14795c4353728a4be9b` for the separate schema-1 checkout. Run performance workloads sequentially without another test workload. Evidence documents added after the verified commit change no runtime or tests. Source links refer to the checkout, as snapshots contain built runtime and documentation rather than source/tests.

### Supported profile and boundaries

The validated host profile is macOS arm64 with local APFS and cooperative filesystem access. HTTPS is exercised through a test authority with normal Node trust and hostname validation. This does not validate a public hosted deployment, credential rotation, proxies, hostile multi-tenant isolation, remote filesystems, physical power loss, Linux, Windows, or a live agent harness.

Immutable bodies are stored separately from keyed metadata rows. Ordinary metadata reads/writes avoid loading all retained bodies and rewriting unchanged records. The adapter still scans raw metadata rows, record keys, and body-size indexes. Accessed records are decoded and compared on writes, and non-expiring identity and mutation facts continue to grow. Workload measurements are finite local evidence, not a constant-cost storage claim, a days-long soak, or a guarantee at maximum configurable limits. Monitor metadata, disk, and WAL growth.

Source builds and commit-pinned snapshots remain the distribution model. Schema-1 data requires explicit offline migration to a separate target. Restoration rotates recovery generation and quarantines the copy. There is no automatic unblock or safe inference from an undeclared rollback under the same generation. Exit zero from sending still requires acceptance by every recipient. Outgoing commitment, transport submission, notification submission, reading, and application completion remain distinct facts.

## Historical validation

The following reports preserve evidence for earlier revisions. Their storage designs, operation counts, and boundaries describe those tested revisions, not the current implementation.

The initial Agent Inbox 0.1.0 validation covered the version 1.0 draft revision 2 contract. Its verified implementation and test revision is `42237cbad2da272bcad360b931f778968c4bfd0c`. The initial follow-up commits added only documentation and evidence. Revision 3 and revision 4 validation are recorded separately below. This report records the tested local profile and its limits. Relative script/source/test links refer to the source checkout. Standalone snapshots include built runtime and documentation, so use a checkout of the verified revision to follow those links or reproduce tests.

### Revision 4: lazy page traversal

The initial [issue #4](https://github.com/aaronccasanova/agent-inbox/issues/4) change passed `pnpm build` and the full `pnpm test` suite on December 9, 2026 (December 10 UTC): **142 tests passed, zero failed, zero skipped**, in 17.38 seconds. The runtime remains macOS arm64, Node.js 22.23.2, SQLite 3.51.3, and pnpm 11.4.0. The final addition was a test for changing retention metadata; no production code changed after the successful build.

Twelve new [core traversal tests](../packages/core/test/pagination.test.mjs) exercise the public helper against real SQLite. They cover the reported filtered-empty first page, lazy reads and early break, fixed upper bounds with live filters, page caps and resumption, input/context/options capture, and consumer mutation of yielded results. All three list operations retain their page contracts. Pruning between attempt pages changes the retention boundary on a terminal empty page while preserving the original upper position. Unsupported operations and invalid helper options fail before storage access. First-page errors, invalidated cursors, injected retryable storage failure, and lost notice membership remain explicit and terminate without retry or broader selection.

Seven new [CLI traversal tests](../packages/cli/test/pagination.test.mjs) cover convenience and JSON input, all three list surfaces, single-page compatibility, caps/resumption, empty terminal pages, text output, validation, and error exit codes. Spawned CLI processes verify downstream pipe closure and standard SIGTERM termination. Separate controlled Node Writable streams verify that slow writes prevent further page pulls and that output failure closes iteration. These controlled stream tests establish backpressure behavior, not a universal pipe-buffer or process-timing guarantee.

Independent implementation and documentation review found no remaining issues. The assertion map adds L22-L26, bringing the contract to 160 scenarios. All local Markdown targets and 137 catalog test-title links were checked. The helper is an SDK export, so the existing 30-operation schema inventory, default one-page calls, result envelopes, and persisted data remain compatible. This change adds traversal ergonomics and streamed output. It does not change full-state storage loading, introduce a total traversal deadline, or claim new latency or memory measurements. Live consumer adoption remains separate from these tests.

#### CLI review refinement

The [CLI review](https://github.com/aaronccasanova/agent-inbox/pull/5#issuecomment-7598918437) simplified traversal selection to `--pages <count|all>`. Omission still returns one page, a positive safe integer caps traversal, and `all` follows the captured cursor bound. The SDK helper and numeric `maxPages` option are unchanged. Help, examples, and the draft interface contract now use this single option.

The refinement passed `pnpm build`, 24 focused CLI tests, and the full suite on December 10, 2026: **142 tests passed, zero failed, zero skipped**, in 17.13 seconds on the same runtime profile. Existing traversal tests now also verify counts one and three, the maximum safe integer, `--pages=all`, resumable capped scans, missing/malformed/duplicate values, rejection of the replaced flags, operation-JSON separation, and updated help. Independent review found no functional issues. All 137 catalog test links and local Markdown targets were rechecked.

### Revision 3: message-filtered attempt history

The initial [issue #2](https://github.com/aaronccasanova/agent-inbox/issues/2) change set passed `pnpm build` and the full `pnpm test` suite on December 7, 2026 (December 8 UTC): **121 tests passed, zero failed, zero skipped**, in 14.41 seconds. The environment remains macOS arm64, Node.js 22.23.2, SQLite 3.51.3, and pnpm 11.4.0. The final test-only output-shape assertions then passed the six-test history suite separately. No production code changed after that run before the initial PR submission.

Six new [history tests](../packages/core/test/notification-history.test.mjs) use real SQLite, public mutations, and engine admissions with injected clocks and delivery outcomes. They cover exact multi-message membership, active and settled attempts, failure evidence followed by success, read/archive/suppression changes, later generations, route replacement, deletion/reopen, empty unknown/inbox queries, cursor inheritance/conflicts, legacy-compatible unfiltered cursors, bounded new arrivals, and inbox-wide pruning metadata. Filtered rows match their unfiltered counterparts and expose neither bodies nor private coverage.

Two added [CLI tests](../packages/cli/test/cli.test.mjs) verify convenience/JSON/API parity with real retained attempts and preserve repeated-ID selection on existing commands. Existing CLI validation tests now check the optional identifier schema, help, malformed/null/array inputs, repeated selectors, and mixed input rejection. The assertion map adds scenarios L17-L21. Public output shapes and API major version remain unchanged, and existing persisted coverage supports the feature without a storage migration. This validation does not claim live harness receipt or new performance measurements.

#### PR review follow-up

The [PR review](https://github.com/aaronccasanova/agent-inbox/pull/3#issuecomment-7510593773) identified eager membership checks outside the current page and changed missing-inbox error precedence. Both regressions were reproduced against `711c7e8` before verification of the fixes. Filtering now runs only on the paginator's selected candidates, and a missing inbox without a cursor again returns `INBOX_NOT_FOUND` before page-size validation. Cursor validation retains its existing precedence.

The revised change passed `pnpm build` and the full suite on December 8, 2026: **123 tests passed, zero failed, zero skipped**, in 14.87 seconds, on the same runtime profile. Two added history tests count coverage accesses for first, continuation, and terminal pages, including later admissions outside the original bound and zero accesses on unfiltered scans. They also verify missing/existing inboxes, invalid limits, and malformed or mismatched cursors. The coverage-count evidence does not measure latency or bound total storage work: full-state loading, attempt ordering, and public-row projection remain unchanged.

### Initial revision 2 execution evidence

A fresh local clone of that revision passed `pnpm install --frozen-lockfile`, `pnpm build`, and `pnpm test` on November 30, 2026 (December 1 UTC). The test run completed in 12.56 seconds: **113 tests passed, zero failed, zero skipped**. The implementation checkout had also passed the same 113 tests in 12.64 seconds before the commit.

The environment was macOS arm64, Darwin 25.6.0, local APFS, Node.js 22.23.2 with SQLite 3.51.3, and pnpm 11.4.0. The build syntax-checks and copies local ESM source. Dependencies resolve from the workspace. No registry packages or external services are needed at runtime.

The [acceptance assertion map](acceptance-coverage.md) maps the original 150 scenarios, five revision 3 additions, and five revision 4 additions to exact test titles, source locations, assertions, and evidence boundaries. Scenario counts differ from test counts: some tests cover several related scenarios, some scenarios use several tests, and several tests iterate through a matrix. The map is an assertion inventory, while the recorded test runs establish execution evidence for their respective revisions.

The published schema inventory covers all 30 operation names. Bounded operations have API/CLI parity checks. The foreground engine lifecycle is exercised separately through its handle and CLI signals. The CLI tests include complete JSON input, real files/stdin, convenience input, selector precedence, aliases, schemas, output classification, and an isolated snapshot installation that remains usable after the original package snapshot is removed.

### Persistence and recovery evidence

Tests use real SQLite databases, independent Node processes, and actual SIGKILL at initialization, acceptance, control, admission, invocation, and result boundaries. Concurrent tests cover duplicate and conflicting sends, simultaneous inbox creation, independent fields, same-field revision ordering, and competing engine owners. A real SQLite page cap provokes `SQLITE_FULL` without filling the host disk. Previously accepted data remains available.

Tests also verify receipt replay after later mutations, deletion without body recovery, exact notice membership, retained-history pruning, backup rollback, malformed UTF-8, reserved storage paths, unsupported schemas, and elapsed budgets through fresh and reused adapter handles. Failed admission never invokes a command. Failed result persistence leaves recoverable uncertainty.

The process-crash tests advance the replacement owner's wall clock to exercise lease expiry without waiting through every real-time lease. The killed process and external side-effect marker are real. Storage unavailability at selected boundaries, unresolved recipient states, and late stale-owner results use explicit injected faults. The unresolved CLI exit-code branch is tested through its result-classification helper. These are bounded fault models, not claims of remote storage support or physical power-loss testing. See [storage and recovery](storage.md) for commit, flush, lease, backup, and schema assumptions.

### Scheduling and control evidence

The engine suite checks all 576 combinations of read state, placement, item mode, inbox mode, focus, bypass intent, and route enablement. Deterministic clocks and jitter verify the shipped schedules:

| Behavior | Verified result |
| --- | --- |
| Submitted repeats | Nominal 30, 60, 120, 120 seconds, continuing at the final stage |
| Route failure backoff | Nominal 5, 15, 30, 60, 120, 300, 300 seconds |
| Default jitter | Chosen within 0.8-1.0 of the nominal delay and persisted |
| Pacing and fairness | One active attempt per route, bounded instance concurrency, rotating eligible routes, and progress through bounded coverage |
| Controls and new traffic | Failure cooldown and existing progress survive focus/control/event changes |
| Current state fencing | Stale generations, control revisions, route revisions, and owner epochs cannot advance current work |
| Event loss | Periodic reconciliation discovers sends, restored/unread items, resumed controls, and expired postponements |
| Restart | Due times and jitter survive, overdue work coalesces, and the recovery floor applies once |
| Bounded steps | Insufficient budget admits no action, while the maximum valid budget can admit the maximum configured action deadline |

Real child-command tests cover literal arguments and stdin, missing executables, structured outcome precedence, nonzero exits, output bounds and redaction, deadline termination, and a side effect followed by timeout. Submission is never treated as model receipt or reading. Already-admitted notices can arrive after a later control change.

### Runtime measurements

The reproducible [measurement script](../scripts/measure-runtime.mjs) ran against a clean clone of the verified revision. Its complete [machine-readable report](measurements.json) records timestamps, settings, counts, storage, and provenance (`sourceDirty:false`). The run lasted 15.57 seconds and used 100 registered inboxes, eight configured/enabled routes, and a concurrency limit of eight.

This measurement uses explicit accelerated timings: 50 ms event target, 500 ms reconciliation, 100 ms minimum interval, 1,000 ms action deadline, a 60,000 ms repeat delay, failure delays of 200/400/800 ms, and jitter ratio 1. These differ from the defaults verified above.

| Workload | Observation |
| --- | --- |
| Idle for 2.06 seconds | Zero attempts, 91.1 ms process CPU, logical state 47,936 -> 48,110 bytes |
| Single message | Acceptance to admission 43 ms, acceptance to child invocation 97 ms |
| Burst of 100 messages | One recipient per message, 128-character bodies, 1.11 seconds of sending, 90.05 accepted messages/second |
| Burst delivery | Eight notices covered all 100 messages; acceptance-to-admission minimum/median/maximum 57/671/1,240 ms |
| Unavailable recipient | First attempt failed, immediate step admitted zero, later step retried after cooldown; message stayed unread |
| Separate-process restart | Two clean steps took 361.86 ms total; one attempt followed by zero, preserving due time and repeat stage |
| Retained receipt growth | 200 additional mutations in 7.21 seconds; logical state grew 113,768 bytes and data files grew 225,280 bytes |
| Final retained state | 103 messages, 103 send intents, 227 mutation receipts, 12 detailed attempts |
| Final storage and memory | 308,036 logical-state bytes, 655,881 data-file bytes, sampled process peak RSS 131,268,608 bytes |

Idle file growth includes SQLite WAL and observation writes. Data-file measurements include the database and its sidecars plus the manifest. RSS and CPU exclude child processes. Background host activity was not controlled. The burst uses sequential synchronous sends in one process, so its scheduling delays also reflect that workload.

The retained-history sample is a bounded accelerated growth measurement, not a days-long soak. Identity and receipt records deliberately do not expire. The shipped adapter reads, clones, and rewrites the full serialized instance state for each mutation, so growing history increases storage and transaction costs. These observations are not a production capacity guarantee. Benchmark the intended workload before adopting large archives.

### Supported profile and limits

The validated profile is trusted, same-host access on macOS arm64 with local APFS. Linux/POSIX is intended but untested in this release. Windows snapshot installation, network filesystems, remote backends, hostile multi-tenant isolation, physical power loss, and live harness integrations have no validation claim.

Node.js 22.23.2 or later with bundled SQLite 3.51.3 or later is required. SQLite is an experimental Node API in the tested runtime, which may print an experimental warning on stderr. Runtime version checks protect the supported SQLite baseline. Snapshots preserve relative symlinks and executable bits and require Node separately.

The command action executes an absolute executable with a literal argument array, explicit working directory, and inherited environment plus configured overrides. It does not insert a shell. Commands run with the engine user's privileges. The public route/status views redact configured environment values and bounded diagnostics. This is cooperative local access, not an authorization boundary.

Defaults include a 1 MiB body limit, 1,000 recipients per send, 1,000 selected items per mutation, 100 items per page, a 1,000-item page maximum, eight parallel attempts, and 1,000 members per notice. Notices are bounded at 16 KiB, and each action output stream at 8 KiB. The latest 100 settled attempts per inbox retain exact membership across route revisions, alongside active recovery records. Latest block evidence, send identities, and mutation receipts survive detailed-history pruning. The [interface](spec/interface.md#7-configuration-fields-and-validation) lists all configurable ranges. Range maxima are not measured capacity guarantees.

### Reproduce and integrate

From a clean checkout with the required runtime:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
node scripts/measure-runtime.mjs /absolute/path/to/measurements.json
pnpm package:snapshot
```

Use the [agent usage guide](usage.md), [API guide](api.md), and [snapshot distribution guide](distribution.md) for consumer integration. The generic core, CLI, SQLite adapter, and notification engine are ready for that integration testing. Harness-specific endpoint behavior, busy input, actual model receipt, service installation, and deployment require their own authorized tests.
