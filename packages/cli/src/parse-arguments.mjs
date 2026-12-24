import * as fs from "node:fs/promises";
import * as path from "node:path";

import * as core from "@agent-inbox/core";

export const commands = {
  "id generate": { operation: "generateId" },
  "version": { operation: "getVersion" },
  "schema get": { operation: "getSchema", flags: ["operation"] },
  "context resolve": { operation: "resolveContext" },
  "instance create": { operation: "createInstance" },
  "instance migrate": { operation: "migrateInstance" },
  "instance restore": { operation: "restoreInstance" },
  "instance get": { operation: "getInstance" },
  "instance configure": { operation: "setInstanceSettings" },
  "mutation status": { operation: "getMutationStatus", flags: ["request-id"] },
  "inbox create": { operation: "createInbox", flags: ["inbox-id"] },
  "inbox get": { operation: "getInbox", inbox: true },
  "inbox list": { operation: "listInboxes", flags: ["limit", "cursor", "pages"] },
  "message send": { operation: "sendMessage", flags: ["message-id", "to", "from", "reply-to", "in-reply-to", "in-reply-to-origin", "quiet", "bypass-focus", "text", "text-file", "body-json", "body-file"] },
  "message status": { operation: "getSendStatus", flags: ["message-id"] },
  "outbox list": { operation: "listOutgoingMessages", inbox: true, flags: ["destination", "outcome", "dispatch-state", "limit", "cursor", "pages"] },
  "outbox get": { operation: "getOutgoingMessage", inbox: true, flags: ["message-id"] },
  "outbox cancel": { operation: "cancelOutgoingMessage", inbox: true, flags: ["request-id", "message-id", "expected-revision"] },
  "outbox prune": { operation: "pruneOutgoingMessage", inbox: true, flags: ["request-id", "message-id", "expected-revision"] },
  "message list": { operation: "listMessages", inbox: true, flags: ["origin-instance", "notice-id", "read-state", "placement", "limit", "cursor", "pages"] },
  "message get": { operation: "getMessage", inbox: true, flags: ["origin-instance", "message-id"] },
  "message reply-route": { operation: "resolveReply", inbox: true, flags: ["origin-instance", "message-id"] },
  "message mark": { operation: "setReadState", inbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id", "read-state"] },
  "message mark-read": { operation: "setReadState", inbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id"], fixed: { readState: "read" } },
  "message mark-unread": { operation: "setReadState", inbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id"], fixed: { readState: "unread" } },
  "message place": { operation: "setPlacement", inbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id", "placement"] },
  "message archive": { operation: "setPlacement", inbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id"], fixed: { placement: "archived" } },
  "message restore": { operation: "setPlacement", inbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id"], fixed: { placement: "inbox" } },
  "message delete": { operation: "deleteMessages", inbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id"] },
  "notification mode": { operation: "setNotificationMode", flags: ["origin-instance", "request-id", "scope", "message-id", "mode", "until"] },
  "notification suppress": { operation: "setNotificationMode", flags: ["origin-instance", "request-id", "scope", "message-id"], mode: "suppressed" },
  "notification postpone": { operation: "setNotificationMode", flags: ["origin-instance", "request-id", "scope", "message-id", "until"], mode: "postponed" },
  "notification resume": { operation: "setNotificationMode", flags: ["origin-instance", "request-id", "scope", "message-id"], mode: "active" },
  "focus set": { operation: "setFocus", inbox: true, flags: ["request-id", "enabled", "allow-bypass"] },
  "notification route get": { operation: "getRoute", inbox: true },
  "notification route configure": { operation: "configureRoute" },
  "notification route enable": { operation: "setRouteEnabled", inbox: true, flags: ["request-id"], fixed: { enabled: true } },
  "notification route disable": { operation: "setRouteEnabled", inbox: true, flags: ["request-id"], fixed: { enabled: false } },
  "notification hold resolve": { operation: "resolveNotificationHold", inbox: true, flags: ["request-id", "attempt-id", "route-revision", "expected-revision"] },
  "notification ready": { operation: "signalNotificationReady", inbox: true, flags: ["request-id", "attempt-id", "expected-revision"] },
  "notification retry": { operation: "retryNotifications", inbox: true, flags: ["request-id"] },
  "notification status": { operation: "getNotificationStatus", inbox: true, selected: true, flags: ["origin-instance", "message-id"] },
  "notification attempts": { operation: "listNotificationAttempts", inbox: true, flags: ["origin-instance", "message-id", "limit", "cursor", "pages"] },
  "peer configure": { operation: "configurePeer" },
  "peer get": { operation: "getPeer", flags: ["peer-instance"] },
  "transport serve": { operation: "serveTransport" },
  "engine status": { operation: "getEngineStatus" },
  "engine run": { operation: "runEngine", flags: ["inspection-cli", "credential-file"] },
  "engine step": { operation: "stepEngine", flags: ["max-attempts", "inspection-cli", "credential-file"] },
};

const globalFlags = { instance: "instanceManifestFilePath", inbox: "defaultInboxId", config: "clientConfigFilePath", format: "format", "deadline-ms": "deadlineMs" };
const booleanFlags = new Set(["quiet", "bypass-focus", "help"]);
const adapterFlags = new Set(["inspection-cli", "credential-file", "pages"]);
const repeatableFlags = new Set(["to", "message-id", "credential-file"]);
const fieldFlags = { "attempt-id": "attemptId", "route-revision": "routeRevision", "peer-instance": "instanceId", "origin-instance": "originInstanceId", "expected-revision": "expectedRevision", outcome: "outcome", "dispatch-state": "dispatchState", "request-id": "requestId", "inbox-id": "inboxId", "notice-id": "noticeId", "read-state": "readState", placement: "placement", limit: "limit", cursor: "cursor", "allow-bypass": "allowBypass", enabled: "enabled", "max-attempts": "maxAttempts", operation: "operation" };

export function parseArguments(arguments_) {
  const flags = Object.create(null);
  const commandWords = [];

  for (let argumentIndex = 0; argumentIndex < arguments_.length; argumentIndex += 1) {
    const argument = arguments_[argumentIndex];

    if (!argument.startsWith("--")) {
      commandWords.push(argument);
      continue;
    }

    const separatorIndex = argument.indexOf("=");
    const flagName = argument.slice(2, separatorIndex < 0 ? undefined : separatorIndex);
    let flagValue = separatorIndex < 0 ? undefined : argument.slice(separatorIndex + 1);

    if (booleanFlags.has(flagName)) {
      if (flagValue !== undefined) throw createInputError(`--${flagName} does not accept a value.`);
      flagValue = true;
    } else if (flagValue === undefined) {
      argumentIndex += 1;
      flagValue = arguments_[argumentIndex];

      if (flagValue === undefined || flagValue.startsWith("--")) throw createInputError(`--${flagName} requires a value.`);
    }

    if (Object.hasOwn(flags, flagName) && !repeatableFlags.has(flagName)) throw createInputError(`--${flagName} cannot be repeated.`);

    flags[flagName] = repeatableFlags.has(flagName) ? [...(flags[flagName] ?? []), flagValue] : flagValue;
  }

  const commandName = commandWords.join(" ");
  const command = Object.hasOwn(commands, commandName) ? commands[commandName] : null;

  if (flags.help && (!commandName || command || Object.keys(commands).some((name) => name.startsWith(`${commandName} `)))) return { help: true, commandName };
  if (!command) throw createInputError("Unknown command. Use --help to inspect the complete command inventory.");

  const allowedFlags = new Set([...Object.keys(globalFlags), "input", "help", ...(command.flags ?? [])]);

  for (const flagName of Object.keys(flags)) {
    if (!allowedFlags.has(flagName)) throw createInputError(`Unknown or inapplicable flag --${flagName}.`, command.operation);
  }

  if (flags.input && (command.flags ?? []).some((flagName) => !adapterFlags.has(flagName) && Object.hasOwn(flags, flagName))) {
    throw createInputError("Do not combine --input with operation-specific convenience flags.", command.operation);
  }

  if (Object.hasOwn(flags, "pages") && flags.pages !== "all") {
    const pageCount = Number(flags.pages);

    if (!/^\d+$/.test(flags.pages) || !Number.isSafeInteger(pageCount) || pageCount < 1) {
      throw createInputError("--pages requires a positive safe integer or all.", command.operation);
    }

    flags.pages = pageCount;
  }

  const selectors = {};

  for (const [flagName, selectorName] of Object.entries(globalFlags)) {
    if (!Object.hasOwn(flags, flagName)) continue;

    selectors[selectorName] = flagName === "deadline-ms" ? parseInteger(flags[flagName], flagName) : flags[flagName];
  }

  return { commandName, command, operation: command.operation, flags, selectors, help: false };
}

export async function buildInput(parsedArguments, context, options = {}) {
  const input = parsedArguments.flags.input ? await readOperationInput(parsedArguments.flags.input, options) : await buildConvenienceInput(parsedArguments, context, options);

  if (!input || typeof input !== "object" || Array.isArray(input)) throw createInputError("Operation input must be a JSON object.");

  for (const [field, value] of Object.entries(parsedArguments.command.fixed ?? {})) {
    if (Object.hasOwn(input, field) && input[field] !== value) throw createInputError("Operation input contradicts this fixed-value alias.");
    input[field] = value;
  }

  if (parsedArguments.command.mode) {
    if (Object.hasOwn(input, "notificationMode") && input.notificationMode?.mode !== parsedArguments.command.mode) throw createInputError("Notification mode contradicts this alias.");
    if (!input.notificationMode) input.notificationMode = { mode: parsedArguments.command.mode };
  }

  const inputInboxId = input.inboxId ?? input.scope?.inboxId;

  if (inputInboxId !== undefined && Object.hasOwn(parsedArguments.selectors, "defaultInboxId") && inputInboxId !== parsedArguments.selectors.defaultInboxId) {
    throw createInputError("The input inbox and explicit --inbox must agree.");
  }

  if (["runEngine", "stepEngine"].includes(parsedArguments.operation)) {
    const inspectionExecutableFilePath = parsedArguments.flags["inspection-cli"] ?? options.inspectionExecutableFilePath;

    if (input.inspectionExecutableFilePath && parsedArguments.flags["inspection-cli"] && input.inspectionExecutableFilePath !== inspectionExecutableFilePath) throw createInputError("The input inspection executable and --inspection-cli must agree.");
    input.inspectionExecutableFilePath ??= inspectionExecutableFilePath;
  }

  if (parsedArguments.operation === "resolveContext") {
    for (const [selectorName, value] of Object.entries(parsedArguments.selectors)) {
      if (Object.hasOwn(input, selectorName) && input[selectorName] !== value) throw createInputError("JSON context selector and explicit flag must agree.");
      input[selectorName] = value;
    }
  }

  if (parsedArguments.operation === "sendMessage") {
    if (!Object.hasOwn(input, "senderInboxId") && context.defaultInboxId !== null) input.senderInboxId = context.defaultInboxId;
  }

  return input;
}

export function getCredentialProviders(bindings = []) {
  const providers = Object.create(null);

  for (const binding of bindings) {
    const separator = binding.indexOf("=");
    const name = binding.slice(0, separator);
    const credentialFilePath = binding.slice(separator + 1);

    if (separator <= 0 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)
      || !path.isAbsolute(credentialFilePath) || Object.hasOwn(providers, name)) {
      throw createInputError("--credential-file requires a unique reference and an absolute file path (name=/path).");
    }

    providers[name] = async ({ signal }) => {
      try {
        const file = await fs.stat(credentialFilePath);

        if (!file.isFile() || file.size > 4098 || signal.aborted) return null;

        const credential = await fs.readFile(credentialFilePath, { encoding: "utf8", signal });

        return credential.replace(/\r?\n$/, "");
      } catch (error) {
        if (["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM"].includes(error.code)) return null;

        throw error;
      }
    };
  }

  return providers;
}

export function createInputError(message, operation) {
  return Object.assign(new Error(message), { code: "INVALID_INPUT", outcome: "noEffect", retryable: false, operation });
}

async function readOperationInput(inputSource, options) {
  if (inputSource === "-") return core.parseJson(await readStdin(options));
  if (!inputSource.startsWith("@") || !path.isAbsolute(inputSource.slice(1))) throw createInputError("--input requires @<absolute-file-path> or - for stdin.");

  return core.parseJson(decodeText(await fs.readFile(inputSource.slice(1))));
}

async function buildConvenienceInput(parsedArguments, context, options) {
  const input = {};

  for (const [flagName, field] of Object.entries(fieldFlags)) {
    if (!Object.hasOwn(parsedArguments.flags, flagName)) continue;

    const value = parsedArguments.flags[flagName];

    input[field] = ["enabled", "allowBypass"].includes(field) ? parseBoolean(value, flagName) : ["limit", "maxAttempts"].includes(field) ? parseInteger(value, flagName) : value;
  }

  if (parsedArguments.command.inbox && context.defaultInboxId !== null) input.inboxId = context.defaultInboxId;

  if (parsedArguments.flags["message-id"]) {
    if (parsedArguments.command.selected || parsedArguments.operation === "setNotificationMode") input.messageIds = parsedArguments.flags["message-id"];
    else {
      if (parsedArguments.flags["message-id"].length !== 1) throw createInputError("This command requires exactly one --message-id.");
      input.messageId = parsedArguments.flags["message-id"][0];
    }
  }

  if (parsedArguments.flags.destination !== undefined) input.destination = parseAddress(parsedArguments.flags.destination, context);

  if (parsedArguments.operation === "sendMessage") await fillSendInput(input, parsedArguments, context, options);

  if (parsedArguments.operation === "setNotificationMode") {
    if (!Object.hasOwn(parsedArguments.selectors, "defaultInboxId")) throw createInputError("Notification mode flags require an explicit --inbox.");
    if (!["inbox", "messages"].includes(parsedArguments.flags.scope)) throw createInputError("Notification controls require --scope inbox or --scope messages.");
    if (parsedArguments.flags.scope === "inbox" && input.messageIds) throw createInputError("Inbox scope cannot select message IDs.");

    input.scope = { kind: parsedArguments.flags.scope, inboxId: parsedArguments.selectors.defaultInboxId };

    if (input.messageIds) input.scope.messageIds = input.messageIds;
    if (input.originInstanceId !== undefined) input.scope.originInstanceId = input.originInstanceId;
    delete input.messageIds;
    delete input.originInstanceId;
    input.notificationMode = { mode: parsedArguments.command.mode ?? parsedArguments.flags.mode };

    if (parsedArguments.flags.until !== undefined) input.notificationMode.until = parsedArguments.flags.until;
  }

  return input;
}

async function fillSendInput(input, parsedArguments, context, options) {
  if (parsedArguments.flags.to) input.recipientAddresses = parsedArguments.flags.to.map((recipient) => parseAddress(recipient, context));
  if (parsedArguments.flags.from !== undefined) input.senderInboxId = parsedArguments.flags.from;

  if (parsedArguments.flags["reply-to"] !== undefined) input.replyAddress = parseAddress(parsedArguments.flags["reply-to"], context);
  if (parsedArguments.flags["in-reply-to-origin"] !== undefined) input.inReplyToOriginInstanceId = parsedArguments.flags["in-reply-to-origin"];
  if (parsedArguments.flags["in-reply-to"] !== undefined) input.inReplyToMessageId = parsedArguments.flags["in-reply-to"];
  if (parsedArguments.flags.quiet) input.quiet = true;
  if (parsedArguments.flags["bypass-focus"]) input.bypassFocus = true;

  const bodyFlags = ["text", "text-file", "body-json", "body-file"].filter((flagName) => Object.hasOwn(parsedArguments.flags, flagName));

  if (bodyFlags.length !== 1) throw createInputError("Sending requires exactly one of --text, --text-file, --body-json, or --body-file.");

  const bodyFlag = bodyFlags[0];
  const bodySource = parsedArguments.flags[bodyFlag];
  const bodyContent = bodyFlag.endsWith("-file") ? (bodySource === "-" ? await readStdin(options) : decodeText(await fs.readFile(bodySource))) : bodySource;

  input.body = bodyFlag.startsWith("body-") ? core.parseJson(bodyContent) : bodyContent;
}

function parseAddress(value, context) {
  const parts = value.split("/");
  const address = parts.length === 1 ? { instanceId: context.instanceId, inboxId: parts[0] } : { instanceId: parts[0], inboxId: parts[1] };

  if (parts.length > 2 || Object.values(address).some((part) => typeof part !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(part))) {
    throw createInputError("Addresses require an inbox ID or instance/inbox pair.");
  }

  return address;
}

async function readStdin(options) {
  if (options.readStdin) return options.readStdin();

  const chunks = [];

  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));

  return decodeText(Buffer.concat(chunks));
}

function parseInteger(value, flagName) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw createInputError(`--${flagName} requires an integer.`);

  return Number(value);
}

function parseBoolean(value, flagName) {
  if (!["true", "false"].includes(value)) throw createInputError(`--${flagName} requires true or false.`);

  return value === "true";
}

function decodeText(content) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    throw createInputError("Input must contain valid UTF-8 text.");
  }
}
