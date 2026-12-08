import * as crypto from "node:crypto";

import { validateCommandAction } from "./delivery.mjs";
import { InboxError } from "./errors.mjs";
import { canonicalize, fingerprint } from "./json.mjs";
import { getEffectiveSchedule, mergeSettings, validateSettings } from "./settings.mjs";

const mutationOperations = new Set([
  "setInstanceSettings", "setReadState", "setPlacement", "deleteMessages",
  "setNotificationMode", "setFocus", "configureRoute", "setRouteEnabled",
  "retryNotifications",
]);

export function executeOperation(state, operation, input, context) {
  switch (operation) {
    case "getInstance": return structuredClone(state.instance);
    case "setInstanceSettings": return setInstanceSettings(state, input, context);
    case "getMutationStatus": return getMutationStatus(state, input);
    case "createInbox": return createInbox(state, input, context);
    case "getInbox": return getInboxObservation(state, input, context);
    case "listInboxes": return listInboxes(state, input, context);
    case "sendMessage": return sendMessage(state, input, context);
    case "getSendStatus": return getSendStatus(state, input);
    case "listMessages": return listMessages(state, input, context);
    case "getMessage": return getMessage(state, input);
    case "resolveReply": return resolveReply(state, input);
    case "setReadState":
    case "setPlacement":
    case "deleteMessages": return mutateMessages(state, operation, input, context);
    case "setNotificationMode": return setNotificationMode(state, input, context);
    case "setFocus": return setFocus(state, input, context);
    case "getRoute": return getRoute(state, input, context);
    case "configureRoute": return configureRoute(state, input, context);
    case "setRouteEnabled": return setRouteEnabled(state, input, context);
    case "retryNotifications": return retryNotifications(state, input, context);
    default: throw new InboxError("INVALID_INPUT", "Unknown operation.", { operation });
  }
}

export function isMutationOperation(operation) {
  return mutationOperations.has(operation);
}

export function getEffectiveMode(notificationMode, now) {
  if (notificationMode.mode === "postponed" && notificationMode.until <= now) {
    return { mode: "active" };
  }

  return structuredClone(notificationMode);
}

export function getPublicRoute(state, route, now) {
  if (!route) return null;

  const routePublic = {
    inboxId: route.inboxId,
    enabled: route.enabled,
    revision: route.revision,
    action: redactAction(route.action),
    scheduleOverrides: structuredClone(route.scheduleOverrides),
    effectiveSchedule: structuredClone(getEffectiveSchedule(state, route)),
    blocked: structuredClone(route.blocked),
    lastBlockEvidence: structuredClone(route.lastBlockEvidence ?? null),
    progress: structuredClone(route.progress),
  };

  const inbox = getOwn(state.inboxes, route.inboxId);

  const dueTimes = Object.values(getOwn(state.messages, route.inboxId) ?? {})
    .filter((item) => isBaseAvailable(item)
      && getEffectiveMode(item.metadata.notificationMode, now).mode === "active"
      && getEffectiveMode(inbox.notificationMode, now).mode === "active"
      && (!inbox.focus.enabled || (inbox.focus.allowBypass && item.metadata.bypassFocus)))
    .map((item) => item.dueAt)
    .sort();

  routePublic.progress.nextDueAt = dueTimes[0] ?? null;

  return routePublic;
}

export function getInbox(state, inboxId) {
  const inbox = getOwn(state.inboxes, inboxId);

  if (!inbox) {
    throw new InboxError("INBOX_NOT_FOUND", "Inbox does not exist.", { inboxId });
  }

  return inbox;
}

export function getItem(state, inboxId, messageId, allowDeleted = false) {
  getInbox(state, inboxId);

  const item = getOwn(getOwn(state.messages, inboxId), messageId);

  if (!item || (item.deleted && !allowDeleted)) {
    throw new InboxError("MESSAGE_NOT_FOUND", "Message is not retained in this inbox.", {
      inboxId,
      messageId,
    });
  }

  return item;
}

export function pageRows(state, input, options) {
  const pageContext = options.pageContext ?? resolvePageContext(state, input, options);

  const rows = options.rows
    .filter((row) => BigInt(row.position) > BigInt(pageContext.lastPosition)
      && BigInt(row.position) <= BigInt(pageContext.upperPosition))
    .sort((first, second) => comparePositions(first.position, second.position))
    .slice(0, pageContext.limit);

  const lastPosition = rows.at(-1)?.position ?? pageContext.upperPosition;

  const nextCursor = BigInt(lastPosition) < BigInt(pageContext.upperPosition)
    ? encodeCursor(state, { ...pageContext, lastPosition })
    : null;

  return {
    items: rows.filter((row) => row.matches !== false).map((row) => structuredClone(row.value)),
    nextCursor,
    upperPosition: pageContext.upperPosition,
    evaluatedAt: options.now,
  };
}

function setInstanceSettings(state, input, context) {
  checkRevision(state.instance.revision, input.expectedRevision, "instance", state.instance.instanceId);

  const settings = mergeSettings(state.instance.settings, input.settings);

  validateSettings(settings);

  const changed = canonicalize(settings) !== canonicalize(state.instance.settings);

  if (changed) {
    state.instance.settings = settings;
    state.instance.revision = incrementPosition(state.instance.revision);
  }

  return buildReceipt(input, "setInstanceSettings", context, [
    buildResource("instance", state.instance.instanceId, null, state.instance.revision,
      changed ? { settings: structuredClone(settings) } : {}),
  ]);
}

function getMutationStatus(state, input) {
  const mutation = getOwn(state.mutations, input.requestId);

  if (!mutation) return { found: false, receipt: null, error: null };

  return {
    found: true,
    receipt: mutation.result.ok ? structuredClone(mutation.result.data) : null,
    error: mutation.result.ok ? null : structuredClone(mutation.result.error),
  };
}

function createInbox(state, input, context) {
  const inboxExisting = getOwn(state.inboxes, input.inboxId);

  if (inboxExisting) return { inbox: getPublicInbox(inboxExisting), created: false };

  state.inboxPosition = incrementPosition(state.inboxPosition);

  const inbox = {
    inboxId: input.inboxId,
    createdAt: context.now,
    registrationPosition: state.inboxPosition,
    revision: "0",
    notificationMode: { mode: "active" },
    focus: { enabled: false, allowBypass: false },
    controlRevision: "0",
    messagePosition: "0",
    attemptPosition: "0",
  };

  state.inboxes[input.inboxId] = inbox;
  state.messages[input.inboxId] = Object.create(null);

  return { inbox: getPublicInbox(inbox), created: true };
}

function getInboxObservation(state, input, context) {
  const inbox = getInbox(state, input.inboxId);

  return {
    ...getPublicInbox(inbox),
    effectiveNotificationMode: getEffectiveMode(inbox.notificationMode, context.now),
    evaluatedAt: context.now,
  };
}

function listInboxes(state, input, context) {
  return pageRows(state, input, {
    kind: "inboxes",
    inboxId: null,
    rows: Object.values(state.inboxes).map((inbox) => ({
      position: inbox.registrationPosition,
      value: getPublicInbox(inbox),
    })),
    upperPosition: state.inboxPosition,
    filters: {},
    now: context.now,
  });
}

function sendMessage(state, input, context) {
  const intent = normalizeSendIntent(input);

  const digest = fingerprint(intent);

  const sendExisting = getOwn(state.sends, input.messageId);

  if (sendExisting && sendExisting.digest !== digest) {
    throw new InboxError("INTENT_CONFLICT", "Message ID is already bound to another intent.", {
      messageId: input.messageId,
    });
  }

  if (sendExisting && !sendExisting.result.recipients.some((recipient) => recipient.status === "unresolved")) {
    return structuredClone(sendExisting.result);
  }

  const bodyBytes = Buffer.byteLength(canonicalize(intent.body), "utf8");

  const limitsExceeded = bodyBytes > state.instance.settings.limits.bodyBytes
    || intent.recipientInboxIds.length > state.instance.settings.limits.recipientCount;

  if (!sendExisting && limitsExceeded) {
    throw new InboxError("LIMIT_EXCEEDED", "Send exceeds current body or recipient limits.", {
      bodyBytes,
      bodyBytesMax: state.instance.settings.limits.bodyBytes,
      recipientCount: intent.recipientInboxIds.length,
      recipientCountMax: state.instance.settings.limits.recipientCount,
    });
  }

  const recipients = intent.recipientInboxIds.map((inboxId) => {
    const recipientExisting = sendExisting?.result.recipients.find((recipient) => recipient.inboxId === inboxId);

    if (recipientExisting && recipientExisting.status !== "unresolved") return structuredClone(recipientExisting);

    if (limitsExceeded) return buildUnresolvedRecipient(inboxId, "LIMIT_EXCEEDED", "notAccepted");

    const inbox = getOwn(state.inboxes, inboxId);

    if (!inbox) {
      return {
        inboxId,
        status: "rejected",
        code: "INBOX_NOT_FOUND",
        evidence: "terminal",
        acceptedAt: null,
        position: null,
      };
    }

    const recipientAvailability = context.recipientAvailability?.(inboxId);

    if (recipientAvailability) {
      return buildUnresolvedRecipient(inboxId, recipientAvailability.code ?? "STORAGE_UNAVAILABLE",
        recipientAvailability.evidence ?? "notAccepted");
    }

    inbox.messagePosition = incrementPosition(inbox.messagePosition);

    const metadata = {
      messageId: intent.messageId,
      inboxId,
      senderInboxId: intent.senderInboxId,
      replyInboxId: intent.replyInboxId,
      inReplyToMessageId: intent.inReplyToMessageId,
      recipientCount: intent.recipientInboxIds.length,
      bypassFocus: intent.bypassFocus,
      quiet: intent.quiet,
      acceptedAt: context.now,
      position: inbox.messagePosition,
      bodyBytes,
      readState: "unread",
      placement: "inbox",
      notificationMode: { mode: intent.quiet ? "suppressed" : "active" },
      revision: "0",
      updatedAt: context.now,
    };

    state.messages[inboxId][intent.messageId] = {
      metadata,
      recipientInboxIds: structuredClone(intent.recipientInboxIds),
      body: structuredClone(intent.body),
      generation: "1",
      controlRevision: "0",
      dueAt: context.now,
      repeatStage: 0,
      deleted: false,
    };

    return {
      inboxId,
      status: "accepted",
      code: null,
      evidence: "terminal",
      acceptedAt: context.now,
      position: inbox.messagePosition,
    };
  });

  const sendResult = {
    messageId: intent.messageId,
    intentRegistered: true,
    overall: getSendOverall(recipients),
    recipients,
    recordedAt: context.now,
  };

  state.sends[intent.messageId] = { digest, result: structuredClone(sendResult) };

  return sendResult;
}

function getSendStatus(state, input) {
  const send = getOwn(state.sends, input.messageId);

  return { found: Boolean(send), sendResult: send ? structuredClone(send.result) : null };
}

function listMessages(state, input, context) {
  const inbox = getOwn(state.inboxes, input.inboxId);

  const pageOptions = {
    kind: "messages",
    inboxId: input.inboxId,
    filters: { readState: input.readState, placement: input.placement, noticeId: input.noticeId },
    upperPosition: inbox?.messagePosition ?? "0",
    now: context.now,
  };

  const pageContext = resolvePageContext(state, input, pageOptions);

  getInbox(state, input.inboxId);

  let members = null;

  if (pageContext.filters.noticeId !== null) {
    const attempt = getOwn(state.attempts, pageContext.filters.noticeId);

    if (!attempt || attempt.inboxId !== input.inboxId || !Array.isArray(attempt.coverage)) {
      throw new InboxError("NOTICE_UNAVAILABLE",
        "Exact notice membership is unavailable. Start a separate scan without noticeId or cursor to inspect the general inbox.",
        { inboxId: input.inboxId, noticeId: pageContext.filters.noticeId });
    }

    members = attempt.coverage;

    const upperPosition = members.reduce((maximum, member) =>
      BigInt(member.position) > BigInt(maximum) ? member.position : maximum, "0");

    if (input.cursor && upperPosition !== pageContext.upperPosition) {
      throw new InboxError("NOTICE_UNAVAILABLE", "Exact notice membership is unavailable.", {
        inboxId: input.inboxId,
        noticeId: pageContext.filters.noticeId,
      });
    }

    pageContext.upperPosition = upperPosition;
  }

  const items = members
    ? members.map((member) => ({ position: member.position, item: getOwn(state.messages[input.inboxId], member.messageId) }))
    : Object.values(state.messages[input.inboxId]).map((item) => ({ position: item.metadata.position, item }));

  const rows = items.map(({ position, item }) => ({
    position,
    value: item?.metadata ?? null,
    matches: Boolean(item && !item.deleted
      && (pageContext.filters.readState === "any" || item.metadata.readState === pageContext.filters.readState)
      && (pageContext.filters.placement === "any" || item.metadata.placement === pageContext.filters.placement)),
  }));

  return pageRows(state, input, { ...pageOptions, pageContext, rows });
}

function getMessage(state, input) {
  const item = getItem(state, input.inboxId, input.messageId);

  return {
    metadata: structuredClone(item.metadata),
    recipientInboxIds: structuredClone(item.recipientInboxIds),
    body: structuredClone(item.body),
  };
}

function resolveReply(state, input) {
  const item = getItem(state, input.inboxId, input.messageId);

  const replyInboxId = item.metadata.replyInboxId ?? item.metadata.senderInboxId;

  if (!replyInboxId) {
    throw new InboxError("NO_REPLY_DESTINATION", "Message has no declared reply destination.", {
      inboxId: input.inboxId,
      messageId: input.messageId,
    });
  }

  return { recipientInboxIds: [replyInboxId], inReplyToMessageId: input.messageId };
}

function mutateMessages(state, operation, input, context) {
  const selection = getSelection(state, input, operation === "deleteMessages");

  const resources = selection.map((item) => {
    if (operation === "deleteMessages") return deleteItem(state, item);

    const field = operation === "setReadState" ? "readState" : "placement";

    if (item.metadata[field] === input[field]) {
      return buildResource("message", item.metadata.messageId, input.inboxId, item.metadata.revision, {});
    }

    const wasAvailable = isBaseAvailable(item);

    item.metadata[field] = input[field];
    item.metadata.revision = incrementPosition(item.metadata.revision);
    item.metadata.updatedAt = context.now;

    if (!wasAvailable && isBaseAvailable(item)) {
      item.generation = incrementPosition(item.generation);
      item.dueAt = context.now;
      item.repeatStage = 0;
    }

    return buildResource("message", item.metadata.messageId, input.inboxId, item.metadata.revision, {
      [field]: input[field],
      updatedAt: context.now,
    });
  });

  return buildReceipt(input, operation, context, resources);
}

function setNotificationMode(state, input, context) {
  if (input.notificationMode.mode === "postponed" && input.notificationMode.until <= context.now) {
    throw new InboxError("INVALID_INPUT", "A new postponement must end in the future.");
  }

  if (input.scope.kind === "inbox") {
    const inbox = getInbox(state, input.scope.inboxId);

    checkRevision(inbox.revision, input.expectedRevision, "inbox", inbox.inboxId);

    const changed = canonicalize(inbox.notificationMode) !== canonicalize(input.notificationMode);

    if (changed) {
      inbox.notificationMode = structuredClone(input.notificationMode);
      inbox.controlRevision = incrementPosition(inbox.controlRevision);
      inbox.revision = incrementPosition(inbox.revision);
    }

    return buildReceipt(input, "setNotificationMode", context, [
      buildResource("inbox", inbox.inboxId, inbox.inboxId, inbox.revision,
        changed ? { notificationMode: structuredClone(inbox.notificationMode) } : {}),
    ]);
  }

  const selection = getSelection(state, {
    inboxId: input.scope.inboxId,
    messageIds: input.scope.messageIds,
    expectedRevisions: input.expectedRevisions,
  });

  const resources = selection.map((item) => {
    const changed = canonicalize(item.metadata.notificationMode) !== canonicalize(input.notificationMode);

    if (changed) {
      item.metadata.notificationMode = structuredClone(input.notificationMode);
      item.metadata.revision = incrementPosition(item.metadata.revision);
      item.metadata.updatedAt = context.now;
      item.controlRevision = incrementPosition(item.controlRevision);
    }

    return buildResource("message", item.metadata.messageId, input.scope.inboxId, item.metadata.revision,
      changed ? { notificationMode: structuredClone(item.metadata.notificationMode), updatedAt: context.now } : {});
  });

  return buildReceipt(input, "setNotificationMode", context, resources);
}

function setFocus(state, input, context) {
  const inbox = getInbox(state, input.inboxId);

  checkRevision(inbox.revision, input.expectedRevision, "inbox", inbox.inboxId);

  const focus = { enabled: input.enabled, allowBypass: input.allowBypass ?? inbox.focus.allowBypass };

  const changed = canonicalize(focus) !== canonicalize(inbox.focus);

  if (changed) {
    inbox.focus = focus;
    inbox.revision = incrementPosition(inbox.revision);
    inbox.controlRevision = incrementPosition(inbox.controlRevision);
  }

  return buildReceipt(input, "setFocus", context, [
    buildResource("inbox", inbox.inboxId, inbox.inboxId, inbox.revision, changed ? { focus } : {}),
  ]);
}

function getRoute(state, input, context) {
  getInbox(state, input.inboxId);

  const route = getOwn(state.routes, input.inboxId);

  return { configured: Boolean(route), route: getPublicRoute(state, route, context.now) };
}

function configureRoute(state, input, context) {
  getInbox(state, input.inboxId);

  const routeExisting = getOwn(state.routes, input.inboxId);

  checkRevision(routeExisting?.revision ?? "0", input.expectedRevision, "route", input.inboxId);

  validateCommandAction(input.action);

  const scheduleOverrides = structuredClone(input.scheduleOverrides ?? {});

  validateSettings(mergeSettings(state.instance.settings, { schedule: scheduleOverrides }));

  const action = structuredClone(input.action);

  action.environment ??= {};

  const changedFields = {};

  if (!routeExisting || canonicalize(routeExisting.action) !== canonicalize(action)) {
    changedFields.action = redactAction(action);
  }

  if (!routeExisting || canonicalize(routeExisting.scheduleOverrides) !== canonicalize(scheduleOverrides)) {
    changedFields.scheduleOverrides = scheduleOverrides;
  }

  if (routeExisting?.blocked) changedFields.blocked = null;

  const changed = !routeExisting || Object.keys(changedFields).length > 0;

  const route = routeExisting ?? {
    inboxId: input.inboxId,
    enabled: false,
    revision: "0",
    blocked: null,
    recoveryNotBefore: null,
    progress: {
      lastAdmissionAt: null,
      retryNotBefore: null,
      consecutiveFailures: 0,
      activeAttemptId: null,
      nextDueAt: null,
    },
  };

  if (changed) {
    route.action = action;
    route.scheduleOverrides = scheduleOverrides;
    route.blocked = null;
    route.revision = incrementPosition(route.revision);
    state.routes[input.inboxId] = route;
  }

  if (!routeExisting) changedFields.enabled = false;

  return buildReceipt(input, "configureRoute", context, [
    buildResource("route", input.inboxId, input.inboxId, route.revision, changedFields),
  ]);
}

function setRouteEnabled(state, input, context) {
  const route = getConfiguredRoute(state, input.inboxId);

  checkRevision(route.revision, input.expectedRevision, "route", input.inboxId);

  const changed = route.enabled !== input.enabled;

  if (changed) {
    route.enabled = input.enabled;
    route.revision = incrementPosition(route.revision);
  }

  return buildReceipt(input, "setRouteEnabled", context, [
    buildResource("route", input.inboxId, input.inboxId, route.revision,
      changed ? { enabled: route.enabled } : {}),
  ]);
}

function retryNotifications(state, input, context) {
  const route = getConfiguredRoute(state, input.inboxId);

  checkRevision(route.revision, input.expectedRevision, "route", input.inboxId);

  validateCommandAction(route.action);

  const changed = route.blocked !== null;

  if (changed) {
    route.blocked = null;
    route.revision = incrementPosition(route.revision);
  }

  return buildReceipt(input, "retryNotifications", context, [
    buildResource("route", input.inboxId, input.inboxId, route.revision, changed ? { blocked: null } : {}),
  ]);
}

function getConfiguredRoute(state, inboxId) {
  getInbox(state, inboxId);

  const route = getOwn(state.routes, inboxId);

  if (!route) {
    throw new InboxError("ROUTE_NOT_CONFIGURED", "Inbox has no notification route.", { inboxId });
  }

  return route;
}

export function resolvePageContext(state, input, options) {
  const pageContextExisting = input.cursor ? decodeCursor(state, input.cursor) : null;

  if (pageContextExisting && (pageContextExisting.kind !== options.kind
    || pageContextExisting.inboxId !== options.inboxId
    || pageContextExisting.instanceId !== state.instance.instanceId)) {
    throw new InboxError("CURSOR_INVALID", "Cursor belongs to another operation, inbox, or instance.");
  }

  const filterDefaults = options.kind === "messages"
    ? { readState: "any", placement: "inbox", noticeId: null }
    : {};

  const filters = { ...filterDefaults, ...pageContextExisting?.filters };

  for (const [name, value] of Object.entries(options.filters ?? {})) {
    if (value === undefined) continue;

    if (pageContextExisting && (!Object.hasOwn(pageContextExisting.filters, name)
      || canonicalize(value) !== canonicalize(pageContextExisting.filters[name]))) {
      throw new InboxError("CURSOR_INVALID", "Explicit filters must match the cursor.", { field: name });
    }

    filters[name] = value;
  }

  const limit = input.limit ?? pageContextExisting?.limit ?? state.instance.settings.limits.pageSize;

  if (pageContextExisting && input.limit !== undefined && input.limit !== pageContextExisting.limit) {
    throw new InboxError("CURSOR_INVALID", "Explicit page size must match the cursor.");
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > state.instance.settings.limits.pageSizeMax) {
    throw new InboxError(pageContextExisting ? "CURSOR_INVALID" : "LIMIT_EXCEEDED",
      "Page size is outside the current configured range.", { maximum: state.instance.settings.limits.pageSizeMax });
  }

  return {
    version: 1,
    instanceId: state.instance.instanceId,
    kind: options.kind,
    inboxId: options.inboxId,
    filters,
    limit,
    upperPosition: pageContextExisting?.upperPosition ?? options.upperPosition,
    lastPosition: pageContextExisting?.lastPosition ?? "0",
  };
}

function encodeCursor(state, pageContext) {
  const payload = Buffer.from(canonicalize(pageContext)).toString("base64url");

  const signature = crypto.createHmac("sha256", state.cursorSecret).update(payload).digest("base64url");

  return `${payload}.${signature}`;
}

function decodeCursor(state, cursor) {
  try {
    if (typeof cursor !== "string" || cursor.length > 16384) throw new Error("Invalid cursor length.");

    const parts = cursor.split(".");

    if (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))) {
      throw new Error("Invalid cursor encoding.");
    }

    const signature = crypto.createHmac("sha256", state.cursorSecret).update(parts[0]).digest();

    const signatureSupplied = Buffer.from(parts[1], "base64url");

    if (signature.length !== signatureSupplied.length || !crypto.timingSafeEqual(signature, signatureSupplied)) {
      throw new Error("Invalid cursor signature.");
    }

    const pageContext = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));

    if (pageContext.version !== 1 || typeof pageContext.filters !== "object"
      || pageContext.filters === null || !/^(0|[1-9][0-9]*)$/.test(pageContext.upperPosition)
      || !/^(0|[1-9][0-9]*)$/.test(pageContext.lastPosition)
      || BigInt(pageContext.lastPosition) > BigInt(pageContext.upperPosition)) {
      throw new Error("Invalid cursor contents.");
    }

    return pageContext;
  } catch {
    throw new InboxError("CURSOR_INVALID", "Cursor is invalid for this instance.");
  }
}

function getSelection(state, input, allowDeleted = false) {
  getInbox(state, input.inboxId);

  const messageIds = [...new Set(input.messageIds)].sort();

  if (messageIds.length > state.instance.settings.limits.selectionCount) {
    throw new InboxError("LIMIT_EXCEEDED", "Selection exceeds the configured limit.", {
      maximum: state.instance.settings.limits.selectionCount,
    });
  }

  const selection = messageIds.map((messageId) => getItem(state, input.inboxId, messageId, allowDeleted));

  for (const item of selection) {
    const expectedRevision = input.expectedRevisions
      ? getOwn(input.expectedRevisions, item.metadata.messageId)
      : undefined;

    checkRevision(item.metadata.revision, expectedRevision, "message", item.metadata.messageId);
  }

  return selection;
}

function deleteItem(state, item) {
  if (item.deleted) {
    return buildResource("message", item.metadata.messageId, item.metadata.inboxId,
      item.metadata.revision, {}, true, false);
  }

  const metadata = {
    messageId: item.metadata.messageId,
    inboxId: item.metadata.inboxId,
    revision: incrementPosition(item.metadata.revision),
    position: item.metadata.position,
  };

  state.messages[metadata.inboxId][metadata.messageId] = { metadata, deleted: true };

  return buildResource("message", metadata.messageId, metadata.inboxId, metadata.revision, {}, true, true);
}

function buildReceipt(input, operation, context, resources) {
  const changed = resources.some((resource) => resource.resourceChanged);

  return {
    requestId: input.requestId,
    operation,
    recordedAt: context.now,
    changed,
    resources: resources.map(({ resourceChanged, ...resource }) => resource),
  };
}

function buildResource(kind, id, inboxId, revision, changedFields, deleted = false,
  resourceChanged = Object.keys(changedFields).length > 0) {
  return { kind, id, inboxId, revision, changedFields, deleted, resourceChanged };
}

function checkRevision(revision, expectedRevision, kind, id) {
  if (expectedRevision === undefined || expectedRevision === revision) return;

  throw new InboxError("REVISION_CONFLICT", "Resource revision no longer matches the expected revision.", {
    kind,
    id,
    expectedRevision,
    actualRevision: revision,
  });
}

function getPublicInbox(inbox) {
  return {
    inboxId: inbox.inboxId,
    createdAt: inbox.createdAt,
    registrationPosition: inbox.registrationPosition,
    revision: inbox.revision,
    notificationMode: structuredClone(inbox.notificationMode),
    focus: structuredClone(inbox.focus),
  };
}

function normalizeSendIntent(input) {
  return {
    messageId: input.messageId,
    recipientInboxIds: [...new Set(input.recipientInboxIds)].sort(),
    body: input.body,
    senderInboxId: input.senderInboxId ?? null,
    replyInboxId: input.replyInboxId ?? null,
    inReplyToMessageId: input.inReplyToMessageId ?? null,
    quiet: input.quiet ?? false,
    bypassFocus: input.bypassFocus ?? false,
  };
}

function buildUnresolvedRecipient(inboxId, code, evidence) {
  return { inboxId, status: "unresolved", code, evidence, acceptedAt: null, position: null };
}

function getSendOverall(recipients) {
  if (recipients.some((recipient) => recipient.status === "unresolved")) return "unresolved";
  if (recipients.every((recipient) => recipient.status === "accepted")) return "accepted";
  if (recipients.every((recipient) => recipient.status === "rejected")) return "rejected";

  return "partial";
}

function redactAction(action) {
  return {
    ...structuredClone(action),
    environment: Object.fromEntries(Object.keys(action.environment ?? {}).map((name) => [name, "[REDACTED]"])),
  };
}

function isBaseAvailable(item) {
  return !item.deleted && item.metadata.readState === "unread" && item.metadata.placement === "inbox";
}

function incrementPosition(position) {
  return (BigInt(position) + 1n).toString();
}

function comparePositions(first, second) {
  if (BigInt(first) < BigInt(second)) return -1;
  if (BigInt(first) > BigInt(second)) return 1;

  return 0;
}

function getOwn(collection, key) {
  return collection && Object.hasOwn(collection, key) ? collection[key] : undefined;
}
