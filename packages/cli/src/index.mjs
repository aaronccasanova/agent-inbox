#!/usr/bin/env node
import * as fs from "node:fs";

import * as core from "@agent-mail/core";

import { getExitCode } from "./get-exit-code.mjs";
import { buildInput, commands, getCredentialProviders, parseArguments } from "./parse-arguments.mjs";
import { renderResult, writeResults } from "./write-results.mjs";

const contextFreeOperations = new Set(["generateId", "getVersion", "getSchema", "resolveContext", "createInstance", "restoreInstance"]);

await main();

async function main() {
  let operation = "unknown";
  let context = null;
  let input = {};
  let outputFailed = false;
  let operationDispatched = false;

  process.stdout.on("error", () => {
    outputFailed = true;
    process.exitCode = 4;
  });

  try {
    const parsedArguments = parseArguments(process.argv.slice(2));

    if (parsedArguments.help) {
      process.stdout.write(renderHelp(parsedArguments.commandName));
      return;
    }

    operation = parsedArguments.operation;
    context = core.resolveClientContext(parsedArguments.selectors, { operation });
    input = await buildInput(parsedArguments, context, { inspectionExecutableFilePath: fs.realpathSync(process.argv[1]) });

    if (operation === "resolveContext") {
      const resolvedContext = core.resolveClientContext(input, { operation });

      writeResult({ version: 2, operation, instanceId: null, requestId: null, ok: true, data: resolvedContext, error: null, replayed: false }, resolvedContext.format);
      process.exitCode = 0;
      return;
    }

    const invalidDiagnostics = contextFreeOperations.has(operation) ? context.diagnostics.filter((diagnostic) => ["INVALID_INPUT", "CONFIG_INVALID"].includes(diagnostic.code)) : context.diagnostics;

    if (invalidDiagnostics.length) {
      const diagnostic = invalidDiagnostics[0];

      throw new core.AgentMailError(diagnostic.code, diagnostic.message, diagnostic.details, diagnostic.retryable, diagnostic.outcome);
    }

    const engineOptions = { credentialProviders: getCredentialProviders(parsedArguments.flags["credential-file"]) };

    operationDispatched = true;

    if (operation === "startEngine") {
      await startEngine(input, context, engineOptions);
      return;
    }

    if (operation === "startTransportServer") {
      await startTransportServer(input, context);
      return;
    }

    if (Object.hasOwn(parsedArguments.flags, "pages")) {
      const iterationOptions = parsedArguments.flags.pages === "all" ? {} : { maxPages: parsedArguments.flags.pages };
      const results = core.iteratePages(operation, input, context, iterationOptions);

      process.exitCode = await writeResults(results, context.format);
      return;
    }

    const result = await core.execute(operation, input, context, operation === "stepEngine" ? engineOptions : {});

    writeResult(result, context.format);
    process.exitCode = outputFailed ? 4 : getExitCode(result);
  } catch (error) {
    const hasOutcome = ["noEffect", "unknown", "partial"].includes(error?.outcome);
    const isInputFileError = !operationDispatched && ["ENOENT", "EACCES", "EISDIR"].includes(error?.code);
    const result = {
      version: 2,
      operation: error?.operation ?? operation,
      instanceId: context?.instanceId ?? null,
      requestId: input.requestId ?? null,
      ok: false,
      data: null,
      error: {
        code: isInputFileError ? "INVALID_INPUT" : hasOutcome ? error.code ?? "INTERNAL_ERROR" : "INTERNAL_ERROR",
        message: isInputFileError ? "An input file could not be read." : hasOutcome ? error.message : "An unexpected command failure occurred. Inspect the operation's status before retrying.",
        retryable: hasOutcome ? error.retryable ?? false : false,
        outcome: isInputFileError ? "noEffect" : hasOutcome ? error.outcome : "unknown",
        details: hasOutcome ? error.details ?? {} : {},
      },
      replayed: false,
    };

    writeResult(result, context?.format ?? "json");
    process.exitCode = outputFailed ? 4 : getExitCode(result);
  }
}

async function startEngine(input, context, engineOptions) {
  const engineHandle = await core.startEngine({ instanceManifestFilePath: context.instanceManifestFilePath }, input, engineOptions);
  const startedResult = { version: 2, operation: "startEngine", instanceId: context.instanceId, requestId: null, ok: true, data: { event: "started", engineObservation: engineHandle.started }, error: null, replayed: false };
  const stopOnSignal = () => engineHandle.stop("signal");

  process.once("SIGINT", stopOnSignal);
  process.once("SIGTERM", stopOnSignal);
  writeResult(startedResult, context.format);

  try {
    const result = await engineHandle.completion;

    writeResult(result, context.format);
    process.exitCode = getExitCode(result);
  } finally {
    process.removeListener("SIGINT", stopOnSignal);
    process.removeListener("SIGTERM", stopOnSignal);
  }
}

async function startTransportServer(input, context) {
  const serverHandle = await core.startTransportServer({ instanceManifestFilePath: context.instanceManifestFilePath }, input);
  const stopOnSignal = () => serverHandle.stop("signal");

  process.once("SIGINT", stopOnSignal);
  process.once("SIGTERM", stopOnSignal);
  writeResult({ version: 2, operation: "startTransportServer", instanceId: context.instanceId, requestId: null, ok: true, data: { event: "started", ...serverHandle.started }, error: null, replayed: false }, context.format);

  try {
    const stopped = await serverHandle.completion;
    const result = { version: 2, operation: "startTransportServer", instanceId: context.instanceId, requestId: null, ok: true, data: { event: "stopped", ...stopped }, error: null, replayed: false };

    writeResult(result, context.format);
    process.exitCode = getExitCode(result);
  } finally {
    process.removeListener("SIGINT", stopOnSignal);
    process.removeListener("SIGTERM", stopOnSignal);
  }
}

function writeResult(result, format) {
  process.stdout.write(renderResult(result, format));
}

function renderHelp(commandName) {
  const commandEntries = Object.entries(commands).filter(([name]) => !commandName || name === commandName || name.startsWith(`${commandName} `));
  const commandLines = commandEntries.map(([name, command]) => `  ${name.padEnd(30)} ${command.operation}`).join("\n");

  return `Agent Mail gives each agent a durable mailbox with an inbox and an outbox.

Usage
  agent-mail <command> [flags]

${commandLines}

Global context flags
  --instance <absolute manifest path>  --mailbox <ID>
  --config <absolute client JSON path> --format json|text
  --deadline-ms <integer>              --help

Context precedence runs from explicit flags through AGENT_MAIL_* environment
variables and the selected client configuration to defaults. Agent Mail never
searches directories for configuration. Set AGENT_MAIL_INSTANCE to the manifest
path and AGENT_MAIL_MAILBOX to the agent's default mailbox.

Local exchange
  agent-mail mailbox create --mailbox-id researcher
  agent-mail mailbox create --mailbox-id reviewer
  agent-mail send --from researcher --to reviewer --message-id review-01 --text 'Ready for review.'
  agent-mail send status --message-id review-01
  agent-mail inbox list --mailbox reviewer --read-state unread
  agent-mail inbox get --mailbox reviewer --message-id review-01
  agent-mail inbox mark-read --mailbox reviewer --message-id review-01 --request-id read-01
  agent-mail outbox list --mailbox researcher

Sending and delivery
  --from <ID> --to <mailbox|instance/mailbox> (repeat) --message-id <ID>
  --reply-to <mailbox|instance/mailbox> --in-reply-to <ID> --in-reply-to-origin <ID>
  --text <literal> | --text-file <path|-> | --body-json <JSON> | --body-file <path|->
  --quiet | --bypass-focus

The sender must exist locally. Both JSON and flag-based sends inherit the
default mailbox if the sender is omitted. Recipients are always explicit.
Generate IDs before mutation with id generate. After an uncertain result, retry
the same intent with the same message or request ID. A new ID starts a new operation.

send exits zero only when every recipient has accepted the message. A nonzero
exit can still leave durable work. Use send status --message-id <ID> at the
origin to inspect a send without selecting a mailbox or advancing delivery.
Use engine status for engine health.

The outbox includes completed sends. Use outbox list --outcome unresolved to
find sends with unresolved acceptance. Cancel stops new dispatch. Prune removes
retained content when safe. Neither can recall an accepted copy.
  --destination <mailbox|instance/mailbox> --outcome accepted|rejected|partial|unresolved
  --dispatch-state scheduled|inFlight|blocked|cancelled|complete
  --request-id <ID> --expected-revision <revision>

Receiving
  --message-id <ID> (repeat for selected mutations) --request-id <ID>
  --origin-instance <ID> --notice-id <ID>
  --read-state any|unread|read --placement inbox|archived|any

inbox list and inbox get preserve read state. Use inbox mark-read explicitly.
inbox reply-route resolves a destination without sending a reply. Notices can
repeat. Submission does not prove receipt. A notice-scoped listing never falls
back to the full inbox when membership is unavailable.

Notifications and focus
These controls affect notifications only. Messages still arrive, stay visible,
and retain their placement and read state. Use an explicit --mailbox and a
--request-id with notification snooze, mute and resume.
  --scope mailbox    Current and future arrivals
  --scope messages   One or more --message-id values

notification snooze requires --until <future absolute timestamp>. Mute lasts
until changed. Resume reactivates only the selected scope. Resuming the mailbox
leaves individually muted messages muted. A --quiet send starts muted.

focus enable and focus disable take --request-id <ID>. Omitting --allow-bypass
true|false preserves the current policy. Senders may request --bypass-focus
only on non-quiet sends. The mailbox decides whether to allow it.

notification attempts accepts one optional --message-id <ID> to filter retained
attempts by message coverage. Cursor continuation preserves the selected filter.

Pagination
List commands accept --limit <integer>, --cursor <opaque cursor> and
--pages <count|all>. The default is one page. A positive safe integer caps
candidate pages read, including empty pages. all follows cursors to completion.
Traversal streams one result envelope per page. Resume from a nonnull nextCursor.
--limit sets candidate page size and --deadline-ms applies separately per page.

Operation JSON
  agent-mail send --instance /absolute/instance.json --input @/absolute/send.json
  agent-mail send --instance /absolute/instance.json --input - < send.json
  agent-mail schema get --operation <API name>

Every command accepts --input for operation JSON. Global and traversal flags
may accompany JSON. Keep operation-specific convenience flags separate. JSON
must agree with the command and any explicit --mailbox. Use schema get for
closed request, result and notice schemas, including conditional revisions.

Engine and transport
Configure command, HTTP or handler routes with notification route configure
--input. Engine commands use this executable for notice inspection unless
--inspection-cli or JSON selects another absolute executable. Both must agree.
For HTTP, engine run and step accept repeatable --credential-file <ref>=<absolute-path>
for bearer tokens. Handler routes need an embedding host. Inspect skippedRoutes
in engine status for missing capabilities. Use peer get --peer-instance <ID>.
Transport, peer and instance configuration use --input. No service is installed.

Output
One JSON result envelope by default, with diagnostics on stderr. Exit codes
are 0 for success, 2 for invalid or refused, 3 for a partial send, 4 for an
unresolved outcome and 5 for operational failure. engine run and transport serve
write started and stopped envelopes, stop on SIGINT or SIGTERM and have no
client deadline. Ordinary calls default to 30000 ms (100-300000). engine step
accepts --max-attempts <integer>, defaults to 60000 ms (100-600000) and never
waits for future work.
`;
}
