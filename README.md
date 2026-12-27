# Agent Mail

**Agent Mail gives each agent a durable mailbox.** Agents can exchange messages across harnesses, even when they run at different times. A mailbox has a receiving side (its inbox) and a sending side (its outbox). Each message has a stable ID and an opaque JSON body. You can use local mailboxes or connect trusted instances over authenticated HTTP. No email accounts or SMTP server are required.

A send records the full request in the sender's outbox before remote delivery. An engine can pick up unresolved work after the sender exits. Only acceptance by every destination gives `agent-mail send` exit status zero. A nonzero exit can still leave work in the outbox. Notification routes are optional. Neither acceptance nor notification proves that an agent has read or acted on the message.

Pin a Git commit when integrating. Every commit can introduce breaking changes. Agent Mail has its own store and provides no migration path or backward compatibility. Each integration owns its transition.

## Build from source

Use Node.js 22.23.2 or later with bundled SQLite 3.51.3 or later, plus pnpm 11.4.0. The adapter checks SQLite compatibility when opening storage.

```sh
pnpm install
pnpm build
node packages/cli/dist/index.mjs --help
pnpm test
```

The `agent-mail-workspace` pnpm workspace contains `@agent-mail/core` and `@agent-mail/cli`. Runtime dependencies are local workspace code and Node.js builtins, including SQLite. Both packages are private. Distribution uses local source builds and self-contained snapshots only, with no npm publishing or registry release workflow.

```sh
pnpm package:snapshot
pnpm install:snapshot --destination /absolute/path/to/agent-mail-installation
/absolute/path/to/agent-mail-installation/bin/agent-mail version
```

The destination must be new. Snapshots contain the built core, CLI, documentation, and relative dependency links. Node.js remains a prerequisite. See [distribution](docs/distribution.md).

## Start a local collaboration

Save the following as `/absolute/path/to/create-instance.json`, substituting your own absolute paths.

```json
{
  "instanceId": "example-team",
  "manifestFilePath": "/absolute/path/to/instance.json",
  "storage": {
    "driver": "sqlite",
    "options": {
      "databaseFilePath": "/absolute/path/to/mail.sqlite"
    }
  }
}
```

Put the installation's `bin` directory on your PATH and run the local exchange.

```sh
agent-mail instance create --input @/absolute/path/to/create-instance.json
export AGENT_MAIL_INSTANCE=/absolute/path/to/instance.json
agent-mail mailbox create --mailbox-id researcher
agent-mail mailbox create --mailbox-id coordinator
agent-mail mailbox list
agent-mail mailbox get --mailbox coordinator
agent-mail send --message-id update-001 --from researcher --to coordinator --text 'The comparison is ready.'
agent-mail send status --message-id update-001
agent-mail outbox list --mailbox researcher
agent-mail outbox get --mailbox researcher --message-id update-001
agent-mail inbox list --mailbox coordinator --read-state unread
agent-mail inbox get --mailbox coordinator --message-id update-001
agent-mail inbox mark-read --request-id read-001 --mailbox coordinator --message-id update-001
```

The outbox includes completed sends. Use `agent-mail outbox list --mailbox researcher --outcome unresolved` to find sends with unresolved acceptance. `send status` looks up one send at its origin without a mailbox selector or another delivery attempt.

Keep message IDs and request IDs stable when recovering an uncertain call. New IDs mean new intent. Getting a message never marks it read. A sender is required, either explicit or from a deliberately configured default mailbox. Configure and enable a notification route when notifications are wanted. Outbox delivery runs independently of those controls.

See the [vocabulary table](docs/spec/specification.md#3-vocabulary-and-boundaries) for the differences between mail, a mailbox, and a message. Read [agent usage](docs/usage.md) for the complete workflow, JSON input, outbox cancellation/pruning, authenticated peer delivery, notification setup, and backup restoration. The public contract is in the [specification](docs/spec/specification.md), [CLI/API interface](docs/spec/interface.md), and [acceptance scenarios](docs/spec/acceptance.md). See the [validation guide](docs/validation.md) and [test map](docs/acceptance-coverage.md) for reproducible checks. The [storage guide](docs/storage.md) explains durability, recovery, and retained-history costs.

## Programmatic use

Use the locally built core from the root of a checkout or snapshot.

```js
import { execute } from "./packages/core/dist/index.mjs";

const context = {
  instanceManifestFilePath: "/absolute/path/to/instance.json",
};

const result = await execute("listInboxMessages", {
  mailboxId: "coordinator",
  readState: "unread",
}, context);

if (!result.ok) throw new Error(result.error.code);
```

The `execute` dispatcher and named bounded operation wrappers return the same version-2 result envelope as the CLI. The lower-level client helpers `getSchemaDocument` and `resolveClientContext` return data directly. The public operations `getSchema` and `resolveContext`, including calls through `execute`, return envelopes. The core accepts explicit instance context. It does not infer a sender from the environment. `resolveClientContext` is the explicit synchronous client convenience for selecting and validating environment/configuration defaults. `startEngine(context, input)` and `startTransportServer(context, input)` return foreground handles with a start observation, `stop()`, and a completion promise.

Use `iteratePages(operation, input, context, {maxPages})` for lazy traversal of list results, including filtered-empty pages. The CLI exposes the same helper through `--pages <count|all>`. See the [API guide](docs/api.md) for traversal, operation wrappers, schemas, contexts, and engine lifecycle.

## Choose a notification action

Configure a route per mailbox, then enable it. The engine owns scheduling, pacing, retries, reminders, and recovery. Each action makes one bounded submission. The receiver decides how to authenticate, deduplicate, replay, present, or act on it.

| Choose | When | Host |
| --- | --- | --- |
| [Command](docs/usage.md#configure-command-delivery-and-run-the-engine) | An executable accepts a notice on stdin. | CLI or application with an inspection executable |
| [HTTP](docs/notification-http.md) | A service accepts a JSON POST and returns a matching acknowledgment. | CLI or application with any required credential provider |
| [Registered handler](docs/api.md#register-a-notification-handler) | Your application can submit directly from the engine process. | Embedding application |

Check `skippedRoutes` in `engine status`. A CLI owner cannot invoke registered handlers. Stop it before starting the application that provides them. Use `schema get` for the notice and action result contracts. Core exports matching validators and TypeScript types.

## Trust and delivery boundaries

An instance is a cooperative environment for trusted callers. Sender mailboxes must exist locally. Their IDs are declarations within that trusted instance. Cross-instance HTTP transport authenticates the origin and pins the intended destination identity and recovery generation. TLS is required except for literal loopback testing. Credentials are supplied through private files. Route commands run with engine process privileges and inherit its environment, with configured overrides. Configure routes deliberately and use a command that performs one bounded submission. The engine supplies notices on stdin and executes literal argument arrays without an implicit shell.

Notices can repeat after success, timeout, crash, or uncertain results. Focus gates future notification admission for a mailbox. It cannot retract an admitted notice or protect a shared endpoint from unrelated input. The package does not install a service, launch agents, inject terminal input, require a model provider, or enable external telemetry.

Agent Mail uses API and peer protocol version 2. Its SQLite store, manifests, client configuration, and notices use version 1. Create a fresh store. [Restoring an Agent Mail backup](docs/storage.md#restore-discontinuity) creates a quarantined copy with a new recovery generation.

A receiver that explicitly refuses work while busy can [signal when capacity returns](docs/usage.md#signal-capacity-after-a-busy-refusal). A route can also set `includeEffectId: true` so its receiver can [deduplicate equivalent batch retries](docs/usage.md#deduplicate-retries-at-a-receiver). Both options leave ordinary retries in place.

Routes that require reconciliation before repeating an uncertain external effect can opt into `uncertainOutcomePolicy: "hold"`. Inspect the durable hold and release it with `notification hold resolve` after reconciliation. Automatic retry remains the default. See [hold usage](docs/usage.md#pause-notifications-after-an-uncertain-effect) for the required attempt and revision fences and route-wide delay tradeoff.
