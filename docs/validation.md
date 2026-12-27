# Validate an Agent Mail build

Run checks from the [source checkout](distribution.md#build-a-clean-checkout) using the Node.js and pnpm versions listed in the [README](../README.md#build-from-source). Snapshots include the guides and runtime. The tests and measurement scripts live in the checkout.

## Contract and integration checks

```sh
git rev-parse HEAD
git status --short
node --version
node -p "process.versions.sqlite"
pnpm build
pnpm test
```

Record the commit, any local changes, platform, filesystem, tool versions, commands, exit codes, and test counts. Report failures and retries alongside passing checks. The [test map](acceptance-coverage.md) connects the [acceptance scenarios](spec/acceptance.md) to assertions. These checks use disposable instances, subprocesses, controlled failures, test credentials, and loopback HTTP and HTTPS.

| Boundary | What to verify |
| --- | --- |
| [Installed snapshot](../packages/cli/test/snapshot.test.mjs) | Install into a new directory, remove the packaging source, and run `bin/agent-mail`. Send between local mailboxes, capture a command notice, add a later arrival, then run the generated inspection command. Only the covered message appears. |
| [CLI](../packages/cli/test/cli.test.mjs) and [schemas](../tests/json-schema.test.mjs) | Match command mappings, `execute` operations, public schemas, envelopes, notification scopes, read state, placement, and fixed command values. Check `send status` separately from `engine status`. |
| [Pages](../packages/core/test/pagination.test.mjs) and [CLI traversal](../packages/cli/test/pagination.test.mjs) | Continue past empty filtered pages. Preserve the upper bound, selected mailbox, notice filters, and failure envelope. |
| [Outbox and transport](../packages/core/test/outbox-worker.test.mjs) | Confirm that lost replies and worker restarts preserve acceptance evidence. Retry the same intent after recipient deletion and check for duplicate delivery, restored content or new notification work. Verify that a changed intent with the same ID fails. |
| [Store identity and restore](../tests/storage-restore.test.mjs) | Reject a foreign SQLite database before checking its schema number. Restore only an Agent Mail backup into unused targets. Check the new generation and quarantine. |
| [Notification actions](../packages/core/test/notification-actions.test.mjs) and [notice contracts](../packages/core/test/notification-contracts.test.mjs) | Exercise command, HTTP, and registered handler delivery. Verify mailbox and message controls, exact notice membership, and `NOTICE_UNAVAILABLE` without fallback. |

With an existing TypeScript compiler, run `tsc --noEmit --strict --target es2022 --module nodenext packages/core/test/*.test.mts` to check the mail and notification declarations.

For manual checks, run the [local exchange](../README.md#start-a-local-collaboration) against a new instance. Use the same message ID and exact body to retry a send. Check the inbox, outbox, and read state independently. Follow the [peer setup](usage.md#run-cross-instance-delivery) only with a second test instance and its own pinned generation.

## Retained history and timing

Run the worker workload separately from the default suite. For measurements, supply writable absolute output paths outside the checkout. Run each check in isolation.

```sh
node --test packages/core/test/workloads/worker-progress.test.mjs
node scripts/benchmark-outbox.mjs /absolute/results/outbox.json
node scripts/measure-runtime.mjs /absolute/results/runtime.json
node scripts/measure-active-notifications.mjs 1500
```

The [outbox workload](spec/outbox.md#measurable-implementation-acceptance) checks sender recovery under retained history. The separate benchmark compares sends, explicit read-state changes, ownership transactions, and metadata pages with four clients. Record sample counts, p50, p95, maximum, and database and WAL sizes for each workload. The runtime and active notification scripts describe only the machine and workload measured.

Keep results with the exact revision and environment that produced them. Process-crash tests exercise local SQLite recovery. They cannot establish power-loss durability for arbitrary hardware. Successful submission establishes only the receiver's documented handoff. Any claims about live harness activation, draft safety, or human interruption need [integration-specific evidence](spec/acceptance.md#11-consumer-integration-experiments).
