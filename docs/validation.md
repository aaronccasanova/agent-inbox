# Validation report

The initial Agent Inbox 0.1.0 validation covered the version 1.0 draft revision 2 contract. Its verified implementation and test revision is `42237cbad2da272bcad360b931f778968c4bfd0c`. The initial follow-up commits added only documentation and evidence. Revision 3 and revision 4 validation are recorded separately below. This report records the tested local profile and its limits. Relative script/source/test links refer to the source checkout. Standalone snapshots include built runtime and documentation, so use a checkout of the verified revision to follow those links or reproduce tests.

## Revision 4: lazy page traversal

The initial [issue #4](https://github.com/aaronccasanova/agent-inbox/issues/4) change passed `pnpm build` and the full `pnpm test` suite on December 9, 2026 (December 10 UTC): **142 tests passed, zero failed, zero skipped**, in 17.38 seconds. The runtime remains macOS arm64, Node.js 22.23.2, SQLite 3.51.3, and pnpm 11.4.0. The final addition was a test for changing retention metadata; no production code changed after the successful build.

Twelve new [core traversal tests](../packages/core/test/pagination.test.mjs) exercise the public helper against real SQLite. They cover the reported filtered-empty first page, lazy reads and early break, fixed upper bounds with live filters, page caps and resumption, input/context/options capture, and consumer mutation of yielded results. All three list operations retain their page contracts. Pruning between attempt pages changes the retention boundary on a terminal empty page while preserving the original upper position. Unsupported operations and invalid helper options fail before storage access. First-page errors, invalidated cursors, injected retryable storage failure, and lost notice membership remain explicit and terminate without retry or broader selection.

Seven new [CLI traversal tests](../packages/cli/test/pagination.test.mjs) cover convenience and JSON input, all three list surfaces, single-page compatibility, caps/resumption, empty terminal pages, text output, validation, and error exit codes. Spawned CLI processes verify downstream pipe closure and standard SIGTERM termination. Separate controlled Node Writable streams verify that slow writes prevent further page pulls and that output failure closes iteration. These controlled stream tests establish backpressure behavior, not a universal pipe-buffer or process-timing guarantee.

Independent implementation and documentation review found no remaining issues. The assertion map adds L22-L26, bringing the contract to 160 scenarios. All local Markdown targets and 137 catalog test-title links were checked. The helper is an SDK export, so the existing 30-operation schema inventory, default one-page calls, result envelopes, and persisted data remain compatible. This change adds traversal ergonomics and streamed output. It does not change full-state storage loading, introduce a total traversal deadline, or claim new latency or memory measurements. Live consumer adoption remains separate from these tests.

### CLI review refinement

The [CLI review](https://github.com/aaronccasanova/agent-inbox/pull/5#issuecomment-7598918437) simplified traversal selection to `--pages <count|all>`. Omission still returns one page, a positive safe integer caps traversal, and `all` follows the captured cursor bound. The SDK helper and numeric `maxPages` option are unchanged. Help, examples, and the draft interface contract now use this single option.

The refinement passed `pnpm build`, 24 focused CLI tests, and the full suite on December 10, 2026: **142 tests passed, zero failed, zero skipped**, in 17.13 seconds on the same runtime profile. Existing traversal tests now also verify counts one and three, the maximum safe integer, `--pages=all`, resumable capped scans, missing/malformed/duplicate values, rejection of the replaced flags, operation-JSON separation, and updated help. Independent review found no functional issues. All 137 catalog test links and local Markdown targets were rechecked.

## Revision 3: message-filtered attempt history

The initial [issue #2](https://github.com/aaronccasanova/agent-inbox/issues/2) change set passed `pnpm build` and the full `pnpm test` suite on December 7, 2026 (December 8 UTC): **121 tests passed, zero failed, zero skipped**, in 14.41 seconds. The environment remains macOS arm64, Node.js 22.23.2, SQLite 3.51.3, and pnpm 11.4.0. The final test-only output-shape assertions then passed the six-test history suite separately. No production code changed after that run before the initial PR submission.

Six new [history tests](../packages/core/test/notification-history.test.mjs) use real SQLite, public mutations, and engine admissions with injected clocks and delivery outcomes. They cover exact multi-message membership, active and settled attempts, failure evidence followed by success, read/archive/suppression changes, later generations, route replacement, deletion/reopen, empty unknown/inbox queries, cursor inheritance/conflicts, legacy-compatible unfiltered cursors, bounded new arrivals, and inbox-wide pruning metadata. Filtered rows match their unfiltered counterparts and expose neither bodies nor private coverage.

Two added [CLI tests](../packages/cli/test/cli.test.mjs) verify convenience/JSON/API parity with real retained attempts and preserve repeated-ID selection on existing commands. Existing CLI validation tests now check the optional identifier schema, help, malformed/null/array inputs, repeated selectors, and mixed input rejection. The assertion map adds scenarios L17-L21. Public output shapes and API major version remain unchanged, and existing persisted coverage supports the feature without a storage migration. This validation does not claim live harness receipt or new performance measurements.

### PR review follow-up

The [PR review](https://github.com/aaronccasanova/agent-inbox/pull/3#issuecomment-7510593773) identified eager membership checks outside the current page and changed missing-inbox error precedence. Both regressions were reproduced against `711c7e8` before verification of the fixes. Filtering now runs only on the paginator's selected candidates, and a missing inbox without a cursor again returns `INBOX_NOT_FOUND` before page-size validation. Cursor validation retains its existing precedence.

The revised change passed `pnpm build` and the full suite on December 8, 2026: **123 tests passed, zero failed, zero skipped**, in 14.87 seconds, on the same runtime profile. Two added history tests count coverage accesses for first, continuation, and terminal pages, including later admissions outside the original bound and zero accesses on unfiltered scans. They also verify missing/existing inboxes, invalid limits, and malformed or mismatched cursors. The coverage-count evidence does not measure latency or bound total storage work: full-state loading, attempt ordering, and public-row projection remain unchanged.

## Initial revision 2 execution evidence

A fresh local clone of that revision passed `pnpm install --frozen-lockfile`, `pnpm build`, and `pnpm test` on November 30, 2026 (December 1 UTC). The test run completed in 12.56 seconds: **113 tests passed, zero failed, zero skipped**. The implementation checkout had also passed the same 113 tests in 12.64 seconds before the commit.

The environment was macOS arm64, Darwin 25.6.0, local APFS, Node.js 22.23.2 with SQLite 3.51.3, and pnpm 11.4.0. The build syntax-checks and copies local ESM source. Dependencies resolve from the workspace. No registry packages or external services are needed at runtime.

The [acceptance assertion map](acceptance-coverage.md) maps the original 150 scenarios, five revision 3 additions, and five revision 4 additions to exact test titles, source locations, assertions, and evidence boundaries. Scenario counts differ from test counts: some tests cover several related scenarios, some scenarios use several tests, and several tests iterate through a matrix. The map is an assertion inventory, while the recorded test runs establish execution evidence for their respective revisions.

The published schema inventory covers all 30 operation names. Bounded operations have API/CLI parity checks. The foreground engine lifecycle is exercised separately through its handle and CLI signals. The CLI tests include complete JSON input, real files/stdin, convenience input, selector precedence, aliases, schemas, output classification, and an isolated snapshot installation that remains usable after the original package snapshot is removed.

## Persistence and recovery evidence

Tests use real SQLite databases, independent Node processes, and actual SIGKILL at initialization, acceptance, control, admission, invocation, and result boundaries. Concurrent tests cover duplicate and conflicting sends, simultaneous inbox creation, independent fields, same-field revision ordering, and competing engine owners. A real SQLite page cap provokes `SQLITE_FULL` without filling the host disk. Previously accepted data remains available.

Tests also verify receipt replay after later mutations, deletion without body recovery, exact notice membership, retained-history pruning, backup rollback, malformed UTF-8, reserved storage paths, unsupported schemas, and elapsed budgets through fresh and reused adapter handles. Failed admission never invokes a command. Failed result persistence leaves recoverable uncertainty.

The process-crash tests advance the replacement owner's wall clock to exercise lease expiry without waiting through every real-time lease. The killed process and external side-effect marker are real. Storage unavailability at selected boundaries, unresolved recipient states, and late stale-owner results use explicit injected faults. The unresolved CLI exit-code branch is tested through its result-classification helper. These are bounded fault models, not claims of remote storage support or physical power-loss testing. See [storage and recovery](storage.md) for commit, flush, lease, backup, and schema assumptions.

## Scheduling and control evidence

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

## Runtime measurements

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

## Supported profile and limits

The validated profile is trusted, same-host access on macOS arm64 with local APFS. Linux/POSIX is intended but untested in this release. Windows snapshot installation, network filesystems, remote backends, hostile multi-tenant isolation, physical power loss, and live harness integrations have no validation claim.

Node.js 22.23.2 or later with bundled SQLite 3.51.3 or later is required. SQLite is an experimental Node API in the tested runtime, which may print an experimental warning on stderr. Runtime version checks protect the supported SQLite baseline. Snapshots preserve relative symlinks and executable bits and require Node separately.

The command action executes an absolute executable with a literal argument array, explicit working directory, and inherited environment plus configured overrides. It does not insert a shell. Commands run with the engine user's privileges. The public route/status views redact configured environment values and bounded diagnostics. This is cooperative local access, not an authorization boundary.

Defaults include a 1 MiB body limit, 1,000 recipients per send, 1,000 selected items per mutation, 100 items per page, a 1,000-item page maximum, eight parallel attempts, and 1,000 members per notice. Notices are bounded at 16 KiB, and each action output stream at 8 KiB. The latest 100 settled attempts per inbox retain exact membership across route revisions, alongside active recovery records. Latest block evidence, send identities, and mutation receipts survive detailed-history pruning. The [interface](spec/interface.md#7-configuration-fields-and-validation) lists all configurable ranges. Range maxima are not measured capacity guarantees.

## Reproduce and integrate

From a clean checkout with the required runtime:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
node scripts/measure-runtime.mjs /absolute/path/to/measurements.json
pnpm package:snapshot
```

Use the [agent usage guide](usage.md), [API guide](api.md), and [snapshot distribution guide](distribution.md) for consumer integration. The generic core, CLI, SQLite adapter, and notification engine are ready for that integration testing. Harness-specific endpoint behavior, busy input, actual model receipt, service installation, and deployment require their own authorized tests.
