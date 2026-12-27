import * as fs from "node:fs/promises";
import * as path from "node:path";

import * as core from "@agent-mail/core";

export const commands = {
  "id generate": { operation: "generateId" },
  "version": { operation: "getVersion" },
  "schema get": { operation: "getSchema", flags: ["operation"] },
  "context resolve": { operation: "resolveContext" },
  "instance create": { operation: "createInstance" },
  "instance restore": { operation: "restoreInstance" },
  "instance get": { operation: "getInstance" },
  "instance configure": { operation: "setInstanceSettings" },
  "mutation status": { operation: "getMutationStatus", flags: ["request-id"] },
  "mailbox create": { operation: "createMailbox", flags: ["mailbox-id"] },
  "mailbox get": { operation: "getMailbox", mailbox: true },
  "mailbox list": { operation: "listMailboxes", flags: ["limit", "cursor", "pages"] },
  "send": { operation: "sendMessage", flags: ["message-id", "to", "from", "reply-to", "in-reply-to", "in-reply-to-origin", "quiet", "bypass-focus", "text", "text-file", "body-json", "body-file"] },
  "send status": { operation: "getSendStatus", flags: ["message-id"] },
  "outbox list": { operation: "listOutboxMessages", mailbox: true, flags: ["destination", "outcome", "dispatch-state", "limit", "cursor", "pages"] },
  "outbox get": { operation: "getOutboxMessage", mailbox: true, flags: ["message-id"] },
  "outbox cancel": { operation: "cancelOutboxMessage", mailbox: true, flags: ["request-id", "message-id", "expected-revision"] },
  "outbox prune": { operation: "pruneOutboxMessage", mailbox: true, flags: ["request-id", "message-id", "expected-revision"] },
  "inbox list": { operation: "listInboxMessages", mailbox: true, flags: ["origin-instance", "notice-id", "read-state", "placement", "limit", "cursor", "pages"] },
  "inbox get": { operation: "getInboxMessage", mailbox: true, flags: ["origin-instance", "message-id"] },
  "inbox reply-route": { operation: "resolveReply", mailbox: true, flags: ["origin-instance", "message-id"] },
  "inbox mark-read": { operation: "setReadState", mailbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id"], fixed: { readState: "read" } },
  "inbox mark-unread": { operation: "setReadState", mailbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id"], fixed: { readState: "unread" } },
  "inbox archive": { operation: "setPlacement", mailbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id"], fixed: { placement: "archived" } },
  "inbox restore": { operation: "setPlacement", mailbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id"], fixed: { placement: "inbox" } },
  "inbox delete": { operation: "deleteInboxMessages", mailbox: true, selected: true, flags: ["origin-instance", "request-id", "message-id"] },
  "notification mute": { operation: "setNotificationMode", flags: ["origin-instance", "request-id", "scope", "message-id"], mode: "muted" },
  "notification snooze": { operation: "setNotificationMode", flags: ["origin-instance", "request-id", "scope", "message-id", "until"], mode: "snoozed" },
  "notification resume": { operation: "setNotificationMode", flags: ["origin-instance", "request-id", "scope", "message-id"], mode: "active" },
  "focus enable": { operation: "setFocus", mailbox: true, flags: ["request-id", "allow-bypass"], fixed: { enabled: true } },
  "focus disable": { operation: "setFocus", mailbox: true, flags: ["request-id", "allow-bypass"], fixed: { enabled: false } },
  "notification route get": { operation: "getRoute", mailbox: true },
  "notification route configure": { operation: "configureRoute" },
  "notification route enable": { operation: "setRouteEnabled", mailbox: true, flags: ["request-id"], fixed: { enabled: true } },
  "notification route disable": { operation: "setRouteEnabled", mailbox: true, flags: ["request-id"], fixed: { enabled: false } },
  "notification hold resolve": { operation: "resolveNotificationHold", mailbox: true, flags: ["request-id", "attempt-id", "route-revision", "expected-revision"] },
  "notification ready": { operation: "signalNotificationReady", mailbox: true, flags: ["request-id", "attempt-id", "expected-revision"] },
  "notification retry": { operation: "retryNotifications", mailbox: true, flags: ["request-id"] },
  "notification status": { operation: "getNotificationStatus", mailbox: true, selected: true, flags: ["origin-instance", "message-id"] },
  "notification attempts": { operation: "listNotificationAttempts", mailbox: true, flags: ["origin-instance", "message-id", "limit", "cursor", "pages"] },
  "peer configure": { operation: "configurePeer" },
  "peer get": { operation: "getPeer", flags: ["peer-instance"] },
  "transport serve": { operation: "startTransportServer" },
  "engine status": { operation: "getEngineStatus" },
  "engine run": { operation: "startEngine", flags: ["inspection-cli", "credential-file"] },
  "engine step": { operation: "stepEngine", flags: ["max-attempts", "inspection-cli", "credential-file"] },
};

const globalFlags = { instance: "instanceManifestFilePath", mailbox: "defaultMailboxId", config: "clientConfigFilePath", format: "format", "deadline-ms": "deadlineMs" };
const booleanFlags = new Set(["quiet", "bypass-focus", "help"]);
const adapterFlags = new Set(["inspection-cli", "credential-file", "pages"]);
const repeatableFlags = new Set(["to", "message-id", "credential-file"]);
const fieldFlags = { "attempt-id": "attemptId", "route-revision": "routeRevision", "peer-instance": "instanceId", "origin-instance": "originInstanceId", "expected-revision": "expectedRevision", outcome: "outcome", "dispatch-state": "dispatchState", "request-id": "requestId", "mailbox-id": "mailboxId", "notice-id": "noticeId", "read-state": "readState", placement: "placement", limit: "limit", cursor: "cursor", "allow-bypass": "allowBypass", "max-attempts": "maxAttempts", operation: "operation" };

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
    if (Object.hasOwn(input, field) && input[field] !== value) throw createInputError("Operation input contradicts the selected command.");
    input[field] = value;
  }

  if (parsedArguments.command.mode) {
    if (!Object.hasOwn(input, "notificationMode")) input.notificationMode = {};

    const notificationMode = input.notificationMode;

    if (!notificationMode || typeof notificationMode !== "object" || Array.isArray(notificationMode)) throw createInputError("notificationMode must be a JSON object.");
    if (Object.hasOwn(notificationMode, "mode") && notificationMode.mode !== parsedArguments.command.mode) throw createInputError("Notification mode contradicts the selected command.");

    notificationMode.mode = parsedArguments.command.mode;
  }

  const inputMailboxId = input.mailboxId ?? input.scope?.mailboxId;

  if (inputMailboxId !== undefined && Object.hasOwn(parsedArguments.selectors, "defaultMailboxId") && inputMailboxId !== parsedArguments.selectors.defaultMailboxId) {
    throw createInputError("The input mailbox and explicit --mailbox must agree.");
  }

  if (["startEngine", "stepEngine"].includes(parsedArguments.operation)) {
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
    if (!Object.hasOwn(input, "senderMailboxId") && context.defaultMailboxId !== null) input.senderMailboxId = context.defaultMailboxId;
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

    input[field] = field === "allowBypass" ? parseBoolean(value, flagName) : ["limit", "maxAttempts"].includes(field) ? parseInteger(value, flagName) : value;
  }

  if (parsedArguments.command.mailbox && context.defaultMailboxId !== null) input.mailboxId = context.defaultMailboxId;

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
    if (!Object.hasOwn(parsedArguments.selectors, "defaultMailboxId")) throw createInputError("Notification mode flags require an explicit --mailbox.");
    if (!["mailbox", "messages"].includes(parsedArguments.flags.scope)) throw createInputError("Notification controls require --scope mailbox or --scope messages.");
    if (parsedArguments.flags.scope === "mailbox" && input.messageIds) throw createInputError("Mailbox scope cannot select message IDs.");
    if (parsedArguments.flags.scope === "messages" && !input.messageIds) throw createInputError("Messages scope requires at least one --message-id.");

    input.scope = { kind: parsedArguments.flags.scope, mailboxId: parsedArguments.selectors.defaultMailboxId };

    if (input.messageIds) input.scope.messageIds = input.messageIds;
    if (input.originInstanceId !== undefined) input.scope.originInstanceId = input.originInstanceId;
    delete input.messageIds;
    delete input.originInstanceId;

    if (parsedArguments.flags.until !== undefined) input.notificationMode = { until: parsedArguments.flags.until };
  }

  return input;
}

async function fillSendInput(input, parsedArguments, context, options) {
  if (parsedArguments.flags.to) input.recipientAddresses = parsedArguments.flags.to.map((recipient) => parseAddress(recipient, context));
  if (parsedArguments.flags.from !== undefined) input.senderMailboxId = parsedArguments.flags.from;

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

  if (parts.length > 2 || parts.some((part) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(part))) {
    throw createInputError("Addresses require a mailbox ID or instance/mailbox pair.");
  }

  // Context diagnostics explain a missing local instance before dispatch.
  return parts.length === 1 ? { instanceId: context.instanceId, mailboxId: parts[0] } : { instanceId: parts[0], mailboxId: parts[1] };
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
