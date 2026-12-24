#!/usr/bin/env node
import * as fs from "node:fs";

import * as core from "@agent-inbox/core";

import { getExitCode } from "./get-exit-code.mjs";
import { buildInput, commands, getCredentialProviders, parseArguments } from "./parse-arguments.mjs";
import { renderResult, writeResults } from "./write-results.mjs";

const contextFreeOperations = new Set(["generateId", "getVersion", "getSchema", "resolveContext", "createInstance", "migrateInstance", "restoreInstance"]);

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

      throw new core.InboxError(diagnostic.code, diagnostic.message, diagnostic.details, diagnostic.retryable, diagnostic.outcome);
    }

    const engineOptions = { credentialProviders: getCredentialProviders(parsedArguments.flags["credential-file"]) };

    operationDispatched = true;

    if (operation === "runEngine") {
      await runEngine(input, context, engineOptions);
      return;
    }

    if (operation === "serveTransport") {
      await serveTransport(input, context);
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

async function runEngine(input, context, engineOptions) {
  const engineHandle = await core.startEngine({ instanceManifestFilePath: context.instanceManifestFilePath }, input, engineOptions);
  const startedResult = { version: 2, operation: "runEngine", instanceId: context.instanceId, requestId: null, ok: true, data: { event: "started", engineObservation: engineHandle.started }, error: null, replayed: false };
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

async function serveTransport(input, context) {
  const serverHandle = await core.startTransportServer({ instanceManifestFilePath: context.instanceManifestFilePath }, input);
  const stopOnSignal = () => serverHandle.stop("signal");

  process.once("SIGINT", stopOnSignal);
  process.once("SIGTERM", stopOnSignal);
  writeResult({ version: 2, operation: "serveTransport", instanceId: context.instanceId, requestId: null, ok: true, data: { event: "started", ...serverHandle.started }, error: null, replayed: false }, context.format);

  try {
    const stopped = await serverHandle.completion;
    const result = { version: 2, operation: "serveTransport", instanceId: context.instanceId, requestId: null, ok: true, data: { event: "stopped", ...stopped }, error: null, replayed: false };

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

  return `Agent Inbox: durable addressed messages and explicit notification controls.\n\nUsage: agent-inbox <command> [flags]\n\n${commandLines}\n\nGlobal context flags:\n  --instance <absolute manifest path>  --inbox <ID>\n  --config <absolute client JSON path> --format json|text\n  --deadline-ms <integer>             --help\n\nEvery command accepts lossless operation JSON:\n  agent-inbox message send --instance /absolute/instance.json --input @/absolute/send.json\n  agent-inbox message send --instance /absolute/instance.json --input - < send.json\n\nDo not combine --input with operation-specific convenience flags. Global and traversal flags\nmay accompany JSON. An explicit --inbox must agree with an inbox in JSON.\nFixed aliases reject contradictory values. Engine commands use this executable\nfor notice inspection unless --inspection-cli or JSON selects another absolute\nexecutable. An explicit override and JSON must agree. Configure command, HTTP,\nor handler routes with notification route configure --input. For HTTP, engine\nrun and step accept repeatable --credential-file <ref>=<absolute-path> for\nbearer tokens. Handler routes need an embedding host. Check skippedRoutes in\nengine status for missing capabilities. schema get includes notice and result schemas.\n\nCommon flags:\n  --message-id <ID> (repeat for selected mutations) --request-id <ID>\n  --inbox-id <ID> (creation) --to <inbox|instance/inbox> (repeat) --from <ID>\n  --reply-to <inbox|instance/inbox> --in-reply-to <ID> --in-reply-to-origin <ID> --quiet --bypass-focus\n  --text <literal> | --text-file <path|-> | --body-json <JSON> | --body-file <path|->\n  --read-state any|unread|read --placement inbox|archived|any\n  --origin-instance <ID> (recipient message identity) --expected-revision <revision>\n  --peer-instance <ID> (peer get)\n  --destination <inbox|instance/inbox> --outcome accepted|rejected|partial|unresolved\n  --dispatch-state scheduled|inFlight|blocked|cancelled|complete\n  --notice-id <ID> --limit <integer> --cursor <opaque cursor>\n  --scope inbox|messages --until <absolute timestamp>\n  --enabled true|false --allow-bypass true|false --max-attempts <integer>\n\nnotification attempts accepts one optional --message-id <ID> to filter retained\nattempts by message coverage. Cursor continuation preserves the selected filter.\n\nList commands accept --pages <count|all>. A positive safe integer caps candidate\npages read, including empty pages. The literal all follows cursors to completion.\nOmitting --pages returns one page. Traversal streams one result envelope per page.\nA nonnull nextCursor remains resumable after a page cap.\n--limit sets candidate page size, and --deadline-ms applies separately per page.\nTraversal flags may accompany --input and are not operation JSON fields.\n\nConfiguration and conditional revisions are fully accessible through --input.\nUse schema get --operation <API name> for closed request and result schemas.\n\nContext precedence: explicit flags, AGENT_INBOX_* environment, explicitly selected\nclient configuration, defaults. There is no implicit directory search. Set each\nagent's default inbox deliberately. Both JSON and convenience sends inherit it\nas sender when omitted. A sender is required and must exist in this instance.\nNull senders and --no-sender are invalid. Recipients are explicit.\n\nPrepare IDs before mutation with id generate. Reuse the same message/request ID\nand exact intent after uncertainty. A new ID means a new operation. List/get do\nnot mark read. Use message mark-read explicitly. Archive, read state, item and\ninbox notification modes, and focus are independent. Notification submission\ndoes not prove receipt; notices can repeat. Notice-scoped listings never silently\nfall back to the full inbox when membership is unavailable.\n\nA recorded send retains its complete outgoing intent. outgoingRecorded is separate\nfrom recipient acceptance. Only all-accepted sends exit zero. Outbox queries\nare read-only; cancel stops future dispatch, and prune removes retained content\nonly when safe. Neither can recall an already accepted recipient copy.\n\nDefault output: one JSON result envelope, diagnostics on stderr. Exit codes:\n  0 success, 2 invalid/refused, 3 partial send, 4 unresolved, 5 operational failure.\nengine run and transport serve write started/stopped envelopes and stop on\nSIGINT/SIGTERM. They have no client deadline. Transport/peer/admin configuration\nis available through --input and schema get; no service is installed. Ordinary calls default to 30000 ms (100-300000).\nengine step defaults to 60000 ms (100-600000), and never waits for future work.\n`;
}
