# Agent Inbox

Agent Inbox provides durable, addressed messages between local agents and other trusted producers. The core library and CLI support explicit read state, archive placement, independent notification controls, and a notification engine with command delivery.

Messages work while the engine and recipients are stopped. Notifications are optional to enable. An accepted message is durable storage, and a submitted notification is evidence of a command submission. Neither proves that a model received, read, or acted on it.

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
agent-inbox message list --inbox coordinator --read-state unread
agent-inbox message get --inbox coordinator --message-id update-001
agent-inbox message mark-read --request-id read-001 --inbox coordinator --message-id update-001
```

Keep message IDs and request IDs stable when recovering an uncertain call. New IDs mean new intent. Getting a message never marks it read. Configure a route and enable it explicitly before running the engine.

Read [agent usage](docs/usage.md) for the complete workflow, JSON input, notification setup, focus, and error recovery. The public contract is in the [specification](docs/spec/specification.md), [CLI/API interface](docs/spec/interface.md), and [acceptance scenarios](docs/spec/acceptance.md). See the [validation report](docs/validation.md) and [acceptance assertion map](docs/acceptance-coverage.md) for tested behavior and evidence boundaries. The [storage guide](docs/storage.md) explains durability, recovery, and retained-history costs.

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

The `execute` dispatcher and named bounded operation wrappers return the same versioned result envelope as the CLI. The lower-level client helpers `getSchemaDocument` and `resolveClientContext` return data directly. The public operations `getSchema` and `resolveContext`, including calls through `execute`, return envelopes. The core accepts explicit instance context. It does not infer a sender from the environment. `resolveClientContext` is the explicit synchronous client convenience for selecting and validating environment/configuration defaults. `startEngine(context, input)` returns a foreground handle with a start observation, `stop()`, and a completion promise.

Use `iteratePages(operation, input, context, {maxPages})` for lazy traversal of list results, including filtered-empty pages. The CLI exposes the same helper through `--all-pages` and optional `--max-pages`. See the [API guide](docs/api.md) for traversal, operation wrappers, schemas, contexts, and engine lifecycle.

## Trust and delivery boundaries

An instance is cooperative local access for trusted callers, not hostile multi-tenant authorization. Sender IDs are declarations. Route commands run with engine process privileges and inherit its environment, with configured overrides. Configure routes deliberately and use a command that performs one bounded submission. The engine supplies notices on stdin and executes literal argument arrays without an implicit shell.

Notices can repeat after success, timeout, crash, or uncertain results. Focus gates future notification admission for an inbox. It cannot retract an admitted notice or protect a shared endpoint from unrelated input. The package does not install a service, launch agents, inject terminal input, require a model provider, or enable external telemetry.
