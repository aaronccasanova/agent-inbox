# Agent Inbox

Agent Inbox provides durable, addressed messages between agents and other trusted producers, locally or across configured instances. The core library and CLI provide a durable sender outbox, explicit read state, archive placement, independent notification controls, and an engine that advances delivery and sends notices through commands, outbound HTTP, or registered handlers.

A send records its full outgoing responsibility even while a recipient is unavailable. The engine resumes unresolved delivery after restart. Recording outgoing work is separate from recipient acceptance: sends exit zero only when every recipient accepted. Notifications are optional. Neither accepted storage nor a submitted notification proves that a model received, read, or acted on a message.

## Build from source

Use Node.js 22.23.2 or later with bundled SQLite 3.51.3 or later, plus pnpm 11.4.0. The adapter checks SQLite compatibility when opening storage:

```sh
pnpm install
pnpm build
node packages/cli/dist/index.mjs --help
pnpm test
```

The pnpm workspace contains `@agent-inbox/core` and `@agent-inbox/cli`. Runtime dependencies are local workspace code and Node.js builtins, including SQLite. Both packages are private. Distribution uses local source builds and self-contained snapshots only, with no npm publishing or registry release workflow.

```sh
pnpm package:snapshot
pnpm install:snapshot --destination /absolute/path/to/agent-inbox-installation
/absolute/path/to/agent-inbox-installation/bin/agent-inbox version
```

The destination must be new. Snapshots contain the built core, CLI, documentation, and relative dependency links. Node.js remains a prerequisite. See [distribution](docs/distribution.md).

## Start a local collaboration

Create a JSON input file with absolute paths that you choose:

```json
{
  "instanceId": "example-team",
  "manifestFilePath": "/absolute/path/to/instance.json",
  "storage": {
    "driver": "sqlite",
    "options": {
      "databaseFilePath": "/absolute/path/to/inbox.sqlite"
    }
  }
}
```

Then use the installed executable:

```sh
agent-inbox instance create --input @/absolute/path/to/create-instance.json
export AGENT_INBOX_INSTANCE=/absolute/path/to/instance.json
agent-inbox inbox create --inbox-id researcher
agent-inbox inbox create --inbox-id coordinator
agent-inbox message send --message-id update-001 --from researcher --to coordinator --text 'The comparison is ready.'
agent-inbox outbox list --inbox researcher
agent-inbox message list --inbox coordinator --read-state unread
agent-inbox message get --inbox coordinator --message-id update-001
agent-inbox message mark-read --request-id read-001 --inbox coordinator --message-id update-001
```

Keep message IDs and request IDs stable when recovering an uncertain call. New IDs mean new intent. Getting a message never marks it read. A sender is required, either explicit or from a deliberately configured default inbox. Configure and enable a notification route when notifications are wanted; outgoing delivery runs independently of those controls.

Read [agent usage](docs/usage.md) for the complete workflow, JSON input, outbox cancellation/pruning, authenticated peer delivery, notification setup, and offline migration/restoration. The public contract is in the [specification](docs/spec/specification.md), [CLI/API interface](docs/spec/interface.md), and [acceptance scenarios](docs/spec/acceptance.md). See the [validation report](docs/validation.md) and [acceptance assertion map](docs/acceptance-coverage.md) for tested behavior and evidence boundaries. The [storage guide](docs/storage.md) explains durability, recovery, and retained-history costs.

## Programmatic use

Use the locally built core from a checkout or snapshot:

```js
import { execute } from "./packages/core/dist/index.mjs";

const context = {
  instanceManifestFilePath: "/absolute/path/to/instance.json",
};

const result = await execute("listMessages", {
  inboxId: "coordinator",
  readState: "unread",
}, context);

if (!result.ok) throw new Error(result.error.code);
```

The `execute` dispatcher and named bounded operation wrappers return the same version-2 result envelope as the CLI. The lower-level client helpers `getSchemaDocument` and `resolveClientContext` return data directly. The public operations `getSchema` and `resolveContext`, including calls through `execute`, return envelopes. The core accepts explicit instance context. It does not infer a sender from the environment. `resolveClientContext` is the explicit synchronous client convenience for selecting and validating environment/configuration defaults. `startEngine(context, input)` and `startTransportServer(context, input)` return foreground handles with a start observation, `stop()`, and a completion promise.

Use `iteratePages(operation, input, context, {maxPages})` for lazy traversal of list results, including filtered-empty pages. The CLI exposes the same helper through `--pages <count|all>`. See the [API guide](docs/api.md) for traversal, operation wrappers, schemas, contexts, and engine lifecycle.

## Choose a notification action

Configure a route per inbox, then enable it. The engine owns scheduling, pacing, retries, reminders, and recovery. Each action makes one bounded submission. The receiver decides how to authenticate, deduplicate, replay, present, or act on it.

| Choose | When | Host |
| --- | --- | --- |
| [Command](docs/usage.md#configure-command-delivery-and-run-the-engine) | An executable accepts a notice on stdin. | CLI or application with an inspection executable |
| [HTTP](docs/notification-http.md) | A service accepts a JSON POST and returns a matching acknowledgment. | CLI or application with any required credential provider |
| [Registered handler](docs/api.md#register-a-notification-handler) | Your application can submit directly from the engine process. | Embedding application |

Check `skippedRoutes` in `engine status`. A CLI owner cannot invoke registered handlers. Stop it before starting the application that provides them. Use `schema get` for the notice and action result contracts. Core exports matching validators and TypeScript types.

## Trust and delivery boundaries

An instance is cooperative local access for trusted callers, not hostile multi-tenant authorization. Sender inboxes must exist locally; their IDs are declarations within that trusted instance. Cross-instance HTTP transport authenticates the origin and pins the intended destination identity and recovery generation. TLS is required except for literal loopback testing. Credentials are supplied through private files. Route commands run with engine process privileges and inherit its environment, with configured overrides. Configure routes deliberately and use a command that performs one bounded submission. The engine supplies notices on stdin and executes literal argument arrays without an implicit shell.

Notices can repeat after success, timeout, crash, or uncertain results. Focus gates future notification admission for an inbox. It cannot retract an admitted notice or protect a shared endpoint from unrelated input. The package does not install a service, launch agents, inject terminal input, require a model provider, or enable external telemetry.

The API uses version 2 and storage uses **schema 4**. Manifests and client configuration remain version 1. Stop all writers before [migrating an intact schema 1 or 3 instance](docs/storage.md#offline-migration-to-schema-4) into separate files. Leave the original offline after switching over. Schema 2 remains unsupported. Restore creates a quarantined copy with a new recovery generation.

A receiver that explicitly refuses work while busy can [signal when capacity returns](docs/usage.md#signal-capacity-after-a-busy-refusal). A route can also set `includeEffectId: true` so its receiver can [deduplicate equivalent batch retries](docs/usage.md#deduplicate-retries-at-a-receiver). Both options leave ordinary retries in place.

Routes that require reconciliation before repeating an uncertain external effect can opt into `uncertainOutcomePolicy: "hold"`. Inspect the durable hold and release it with `notification hold resolve` after reconciliation. Automatic retry remains the default. See [hold usage](docs/usage.md#pause-notifications-after-an-uncertain-effect) for the required attempt and revision fences and route-wide delay tradeoff.
