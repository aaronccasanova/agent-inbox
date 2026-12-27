import * as crypto from "node:crypto";

import { validateDeliveryAction } from "./delivery.mjs";
import { AgentMailError } from "./errors.mjs";
import { canonicalize } from "./json.mjs";
import { getBody, getMessageKey, getOutboxMetadata, getSendResult, recordOutboxMessage } from "./outbox.mjs";
import { validatePeerEndpoint } from "./transport.mjs";
import { getEffectiveSchedule, mergeSettings, validateSettings } from "./settings.mjs";

const mutationOperations = new Set([
  "setInstanceSettings", "setReadState", "setPlacement", "deleteInboxMessages",
  "setNotificationMode", "setFocus", "configureRoute", "setRouteEnabled",
  "retryNotifications", "signalNotificationReady", "resolveNotificationHold", "cancelOutboxMessage", "pruneOutboxMessage", "configurePeer",
]);

export function executeOperation(state, operation, input, context) {
  switch (operation) {
    case "getInstance": return structuredClone(state.instance);
    case "setInstanceSettings": return setInstanceSettings(state, input, context);
    case "getMutationStatus": return getMutationStatus(state, input);
    case "createMailbox": return createMailbox(state, input, context);
    case "getMailbox": return getMailboxObservation(state, input, context);
    case "listMailboxes": return listMailboxes(state, input, context);
    case "sendMessage": return recordOutboxMessage(state, input, context);
    case "listOutboxMessages": return listOutboxMessages(state, input, context);
    case "getOutboxMessage": return getOutboxMessage(state, input);
    case "cancelOutboxMessage":
    case "pruneOutboxMessage": return mutateOutboxMessage(state, operation, input, context);
    case "configurePeer": return configurePeer(state, input, context);
    case "getPeer": return { configured: Boolean(getOwn(state.peers, input.instanceId)), peer: structuredClone(getOwn(state.peers, input.instanceId) ?? null) };
    case "getSendStatus": return getSendStatus(state, input);
    case "listInboxMessages": return listInboxMessages(state, input, context);
    case "getInboxMessage": return getInboxMessage(state, input);
    case "resolveReply": return resolveReply(state, input);
    case "setReadState":
    case "setPlacement":
    case "deleteInboxMessages": return mutateMessages(state, operation, input, context);
    case "setNotificationMode": return setNotificationMode(state, input, context);
    case "setFocus": return setFocus(state, input, context);
    case "getRoute": return getRoute(state, input, context);
    case "configureRoute": return configureRoute(state, input, context);
    case "setRouteEnabled": return setRouteEnabled(state, input, context);
    case "retryNotifications": return retryNotifications(state, input, context);
    case "signalNotificationReady": return signalNotificationReady(state, input, context);
    case "resolveNotificationHold": return resolveNotificationHold(state, input, context);
    default: throw new AgentMailError("INVALID_INPUT", "Unknown operation.", { operation });
  }
}

export function isMutationOperation(operation) {
  return mutationOperations.has(operation);
}

export function getEffectiveMode(notificationMode, now) {
  if (notificationMode.mode === "snoozed" && notificationMode.until <= now) {
    return { mode: "active" };
  }

  return structuredClone(notificationMode);
}

export function getPublicRoute(state, route, now) {
  if (!route) return null;

  const routePublic = {
    mailboxId: route.mailboxId,
    enabled: route.enabled,
    revision: route.revision,
    action: redactAction(route.action),
    scheduleOverrides: structuredClone(route.scheduleOverrides),
    effectiveSchedule: structuredClone(getEffectiveSchedule(state, route)),
    blocked: structuredClone(route.blocked),
    includeEffectId: route.includeEffectId,
    uncertainOutcomePolicy: route.uncertainOutcomePolicy,
    uncertainHold: structuredClone(route.uncertainHold),
    readiness: structuredClone(getNotificationReadiness(state, route, now)),
    lastBlockEvidence: structuredClone(route.lastBlockEvidence ?? null),
    progress: structuredClone(route.progress),
  };

  const mailbox = getOwn(state.mailboxes, route.mailboxId);

  const dueTimes = Object.values(getOwn(state.messages, route.mailboxId) ?? {})
    .filter((item) => isBaseAvailable(item)
      && getEffectiveMode(item.metadata.notificationMode, now).mode === "active"
      && getEffectiveMode(mailbox.notificationMode, now).mode === "active"
      && (!mailbox.focus.enabled || (mailbox.focus.allowBypass && item.metadata.bypassFocus)))
    .map((item) => item.dueAt)
    .sort();

  routePublic.progress.nextDueAt = dueTimes[0] ?? null;

  return routePublic;
}

export function getMailbox(state, mailboxId) {
  const mailbox = getOwn(state.mailboxes, mailboxId);

  if (!mailbox) {
    throw new AgentMailError("MAILBOX_NOT_FOUND", "Mailbox does not exist.", { mailboxId });
  }

  return mailbox;
}

export function getItem(state, mailboxId, messageId, allowDeleted = false, originInstanceId = state.instance.instanceId) {
  getMailbox(state, mailboxId);

  const item = getOwn(getOwn(state.messages, mailboxId), getMessageKey(state, originInstanceId, messageId));

  if (!item || (item.deleted && !allowDeleted)) {
    throw new AgentMailError("MESSAGE_NOT_FOUND", "Message is not retained in this inbox.", {
      mailboxId,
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

function createMailbox(state, input, context) {
  const mailboxExisting = getOwn(state.mailboxes, input.mailboxId);

  if (mailboxExisting) return { mailbox: getPublicMailbox(mailboxExisting), created: false };

  state.mailboxPosition = incrementPosition(state.mailboxPosition);

  const mailbox = {
    mailboxId: input.mailboxId,
    createdAt: context.now,
    registrationPosition: state.mailboxPosition,
    revision: "0",
    notificationMode: { mode: "active" },
    focus: { enabled: false, allowBypass: false },
    controlRevision: "0",
    messagePosition: "0",
    attemptPosition: "0",
    outboxPosition: "0",
  };

  state.mailboxes[input.mailboxId] = mailbox;
  state.messages[input.mailboxId] = Object.create(null);

  return { mailbox: getPublicMailbox(mailbox), created: true };
}

function getMailboxObservation(state, input, context) {
  const mailbox = getMailbox(state, input.mailboxId);

  return {
    ...getPublicMailbox(mailbox),
    effectiveNotificationMode: getEffectiveMode(mailbox.notificationMode, context.now),
    evaluatedAt: context.now,
  };
}

function listMailboxes(state, input, context) {
  return pageRows(state, input, {
    kind: "mailboxes",
    mailboxId: null,
    rows: Object.values(state.mailboxes).map((mailbox) => ({
      position: mailbox.registrationPosition,
      value: getPublicMailbox(mailbox),
    })),
    upperPosition: state.mailboxPosition,
    filters: {},
    now: context.now,
  });
}

function listOutboxMessages(state, input, context) {
  const mailbox = getOwn(state.mailboxes, input.mailboxId);
  const options = {
    kind: "outbox", mailboxId: input.mailboxId, upperPosition: mailbox?.outboxPosition ?? "0", now: context.now,
    filters: { destination: input.destination, outcome: input.outcome, dispatchState: input.dispatchState },
  };

  if (!mailbox) {
    if (input.cursor) resolvePageContext(state, input, options);

    throw new AgentMailError("MAILBOX_NOT_FOUND", "Mailbox does not exist.", { mailboxId: input.mailboxId });
  }

  const pageContext = resolvePageContext(state, input, options);
  const rows = Object.values(state.sends).filter((record) => record.senderMailboxId === input.mailboxId).map((record) => {
    const metadata = getOutboxMetadata(record);
    const filters = pageContext.filters;

    return {
      position: record.position, value: metadata,
      matches: (!filters.outcome || metadata.overall === filters.outcome)
        && (!filters.dispatchState || metadata.dispatchState === filters.dispatchState)
        && (!filters.destination || metadata.recipientAddresses.some((address) => address.instanceId === filters.destination.instanceId && address.mailboxId === filters.destination.mailboxId)),
    };
  });

  return pageRows(state, input, { ...options, pageContext, rows });
}

function getOutboxRecord(state, input) {
  getMailbox(state, input.mailboxId);

  const record = getOwn(state.sends, input.messageId);

  if (!record || record.senderMailboxId !== input.mailboxId) {
    throw new AgentMailError("OUTBOX_MESSAGE_NOT_FOUND", "Message is not retained in this outbox.", {
      mailboxId: input.mailboxId,
      messageId: input.messageId,
    });
  }

  return record;
}

function getOutboxMessage(state, input) {
  const record = getOutboxRecord(state, input);
  const contentAvailable = Boolean(record.intent.bodyRef);

  return { metadata: getOutboxMetadata(record), contentAvailable, body: contentAvailable ? getBody(state, record.intent.bodyRef) : null };
}

function mutateOutboxMessage(state, operation, input, context) {
  const record = getOutboxRecord(state, input);

  checkRevision(record.revision, input.expectedRevision, "outboxMessage", input.messageId);

  const changedFields = {};

  if (operation === "cancelOutboxMessage" && !record.cancelledAt) {
    record.cancelledAt = context.now;
    changedFields.cancelledAt = context.now;

    for (const recipient of record.recipients) {
      if (recipient.status !== "unresolved") continue;
      recipient.dispatchState = "cancelled";
      if (recipient.evidence !== "unknown" && !recipient.attemptId) recipient.nextAttemptAt = null;
    }
  }

  if (operation === "pruneOutboxMessage" && !record.prunedAt) {
    if (!record.cancelledAt && record.recipients.some((recipient) => recipient.status === "unresolved")) {
      throw new AgentMailError("OUTBOX_MESSAGE_ACTIVE", "This outbox message has unresolved recipients. Wait for delivery to finish or cancel the message before pruning it.", {
        mailboxId: input.mailboxId,
        messageId: input.messageId,
      });
    }

    record.prunedAt = context.now;
    record.intent.bodyRef = null;
    changedFields.prunedAt = context.now;
    changedFields.contentAvailable = false;
  }

  if (Object.keys(changedFields).length) record.revision = incrementPosition(record.revision);
  return buildReceipt(input, operation, context, [buildResource("outboxMessage", input.messageId, input.mailboxId, record.revision, changedFields)]);
}

function configurePeer(state, input, context) {
  if (input.instanceId === state.instance.instanceId) throw new AgentMailError("CONFIG_INVALID", "The local instance does not need a remote peer route.");

  const endpoint = validatePeerEndpoint(input.endpointUrl);

  const existing = getOwn(state.peers, input.instanceId);

  checkRevision(existing?.revision ?? "0", input.expectedRevision, "peer", input.instanceId);

  const configuration = { instanceId: input.instanceId, recoveryGeneration: input.recoveryGeneration, endpointUrl: endpoint.href.replace(/\/$/, ""), credentialFilePath: input.credentialFilePath };
  const changed = !existing || Object.entries(configuration).some(([name, value]) => existing[name] !== value);
  const revision = changed ? incrementPosition(existing?.revision ?? "0") : existing.revision;

  if (changed) state.peers[input.instanceId] = { ...configuration, revision };
  return buildReceipt(input, "configurePeer", context, [buildResource("peer", input.instanceId, null, revision, changed ? configuration : {})]);
}

function getSendStatus(state, input) {
  const send = getOwn(state.sends, input.messageId);

  return { found: Boolean(send), sendResult: send ? getSendResult(send) : null };
}

function listInboxMessages(state, input, context) {
  const mailbox = getOwn(state.mailboxes, input.mailboxId);

  const pageOptions = {
    kind: "messages",
    mailboxId: input.mailboxId,
    filters: { originInstanceId: input.originInstanceId, readState: input.readState, placement: input.placement, noticeId: input.noticeId },
    upperPosition: mailbox?.messagePosition ?? "0",
    now: context.now,
  };

  const pageContext = resolvePageContext(state, input, pageOptions);

  getMailbox(state, input.mailboxId);

  let members = null;

  if (pageContext.filters.noticeId !== null) {
    const attempt = getOwn(state.attempts, pageContext.filters.noticeId);

    if (!attempt || attempt.mailboxId !== input.mailboxId || !Array.isArray(attempt.coverage)) {
      throw new AgentMailError("NOTICE_UNAVAILABLE",
        "Exact notice membership is unavailable. Start a separate scan without noticeId or cursor to inspect the general mailbox.",
        { mailboxId: input.mailboxId, noticeId: pageContext.filters.noticeId });
    }

    members = attempt.coverage;

    const upperPosition = members.reduce((maximum, member) =>
      BigInt(member.position) > BigInt(maximum) ? member.position : maximum, "0");

    if (input.cursor && upperPosition !== pageContext.upperPosition) {
      throw new AgentMailError("NOTICE_UNAVAILABLE", "Exact notice membership is unavailable.", {
        mailboxId: input.mailboxId,
        noticeId: pageContext.filters.noticeId,
      });
    }

    pageContext.upperPosition = upperPosition;
  }

  const items = members
    ? members.map((member) => ({ position: member.position, item: getOwn(state.messages[input.mailboxId], getMessageKey(state, member.originInstanceId, member.messageId)) }))
    : Object.values(state.messages[input.mailboxId]).map((item) => ({ position: item.metadata.position, item }));

  const rows = items.map(({ position, item }) => ({
    position,
    value: item?.metadata ?? null,
    matches: Boolean(item && !item.deleted
      && (pageContext.filters.originInstanceId === undefined || item.metadata.originInstanceId === pageContext.filters.originInstanceId)
      && (pageContext.filters.readState === "any" || item.metadata.readState === pageContext.filters.readState)
      && (pageContext.filters.placement === "any" || item.metadata.placement === pageContext.filters.placement)),
  }));

  return pageRows(state, input, { ...pageOptions, pageContext, rows });
}

function getInboxMessage(state, input) {
  const item = getItem(state, input.mailboxId, input.messageId, false, input.originInstanceId);

  return {
    metadata: structuredClone(item.metadata),
    recipientAddresses: structuredClone(item.recipientAddresses),
    body: getBody(state, item.bodyRef),
  };
}

function resolveReply(state, input) {
  const item = getItem(state, input.mailboxId, input.messageId, false, input.originInstanceId);

  const replyMailboxId = item.metadata.replyMailboxId ?? item.metadata.senderMailboxId;

  return { recipientAddresses: [{ instanceId: item.metadata.replyInstanceId ?? item.metadata.senderInstanceId, mailboxId: replyMailboxId }], inReplyToMessageId: input.messageId, inReplyToOriginInstanceId: item.metadata.originInstanceId };
}

function mutateMessages(state, operation, input, context) {
  const selection = getSelection(state, input, operation === "deleteInboxMessages");

  const resources = selection.map((item) => {
    if (operation === "deleteInboxMessages") return deleteItem(state, item);

    const field = operation === "setReadState" ? "readState" : "placement";

    if (item.metadata[field] === input[field]) {
      return buildResource("inboxMessage", item.metadata.messageId, input.mailboxId, item.metadata.revision, {});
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

    return buildResource("inboxMessage", item.metadata.messageId, input.mailboxId, item.metadata.revision, {
      [field]: input[field],
      updatedAt: context.now,
    });
  });

  return buildReceipt(input, operation, context, resources.map((resource) => ({ ...resource, originInstanceId: input.originInstanceId ?? state.instance.instanceId })));
}

function setNotificationMode(state, input, context) {
  if (input.notificationMode.mode === "snoozed" && input.notificationMode.until <= context.now) {
    throw new AgentMailError("INVALID_INPUT", "A new snooze must end in the future.");
  }

  if (input.scope.kind === "mailbox") {
    const mailbox = getMailbox(state, input.scope.mailboxId);

    checkRevision(mailbox.revision, input.expectedRevision, "mailbox", mailbox.mailboxId);

    const changed = canonicalize(mailbox.notificationMode) !== canonicalize(input.notificationMode);

    if (changed) {
      mailbox.notificationMode = structuredClone(input.notificationMode);
      mailbox.controlRevision = incrementPosition(mailbox.controlRevision);
      mailbox.revision = incrementPosition(mailbox.revision);
    }

    return buildReceipt(input, "setNotificationMode", context, [
      buildResource("mailbox", mailbox.mailboxId, mailbox.mailboxId, mailbox.revision,
        changed ? { notificationMode: structuredClone(mailbox.notificationMode) } : {}),
    ]);
  }

  const selection = getSelection(state, {
    mailboxId: input.scope.mailboxId,
    messageIds: input.scope.messageIds,
    originInstanceId: input.scope.originInstanceId,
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

    return buildResource("inboxMessage", item.metadata.messageId, input.scope.mailboxId, item.metadata.revision,
      changed ? { notificationMode: structuredClone(item.metadata.notificationMode), updatedAt: context.now } : {});
  });

  return buildReceipt(input, "setNotificationMode", context, resources.map((resource) => ({ ...resource, originInstanceId: input.scope.originInstanceId ?? state.instance.instanceId })));
}

function setFocus(state, input, context) {
  const mailbox = getMailbox(state, input.mailboxId);

  checkRevision(mailbox.revision, input.expectedRevision, "mailbox", mailbox.mailboxId);

  const focus = { enabled: input.enabled, allowBypass: input.allowBypass ?? mailbox.focus.allowBypass };

  const changed = canonicalize(focus) !== canonicalize(mailbox.focus);

  if (changed) {
    mailbox.focus = focus;
    mailbox.revision = incrementPosition(mailbox.revision);
    mailbox.controlRevision = incrementPosition(mailbox.controlRevision);
  }

  return buildReceipt(input, "setFocus", context, [
    buildResource("mailbox", mailbox.mailboxId, mailbox.mailboxId, mailbox.revision, changed ? { focus } : {}),
  ]);
}

function getRoute(state, input, context) {
  getMailbox(state, input.mailboxId);

  const route = getOwn(state.routes, input.mailboxId);

  return { configured: Boolean(route), route: getPublicRoute(state, route, context.now) };
}

function configureRoute(state, input, context) {
  getMailbox(state, input.mailboxId);

  const routeExisting = getOwn(state.routes, input.mailboxId);

  checkRevision(routeExisting?.revision ?? "0", input.expectedRevision, "route", input.mailboxId);

  validateDeliveryAction(input.action);

  const scheduleOverrides = structuredClone(input.scheduleOverrides ?? {});
  const includeEffectId = input.includeEffectId ?? false;
  const uncertainOutcomePolicy = input.uncertainOutcomePolicy ?? "retry";

  validateSettings(mergeSettings(state.instance.settings, { schedule: scheduleOverrides }));

  const action = structuredClone(input.action);

  if (action.kind === "command") action.environment ??= {};

  const changedFields = {};
  const actionChanged = !routeExisting || canonicalize(routeExisting.action) !== canonicalize(action);

  if (actionChanged) {
    changedFields.action = redactAction(action);
  }

  if (!routeExisting || canonicalize(routeExisting.scheduleOverrides) !== canonicalize(scheduleOverrides)) {
    changedFields.scheduleOverrides = scheduleOverrides;
  }

  if (!routeExisting || routeExisting.uncertainOutcomePolicy !== uncertainOutcomePolicy) {
    changedFields.uncertainOutcomePolicy = uncertainOutcomePolicy;
  }

  if (routeExisting ? routeExisting.includeEffectId !== includeEffectId : includeEffectId) changedFields.includeEffectId = includeEffectId;
  if (routeExisting?.blocked) changedFields.blocked = null;

  const changed = !routeExisting || Object.keys(changedFields).length > 0;

  const route = routeExisting ?? {
    mailboxId: input.mailboxId,
    enabled: false,
    revision: "0",
    blocked: null,
    recoveryNotBefore: null,
    uncertainHold: null,
    progress: {
      lastAdmissionAt: null,
      retryNotBefore: null,
      consecutiveFailures: 0,
      activeAttemptId: null,
      nextDueAt: null,
    },
  };

  if (changed) {
    // Rebinding invalidates the pending claim even if a later edit restores the old action.
    if (actionChanged) route.holdCandidateAttemptId = null;
    if (actionChanged || !includeEffectId) delete route.effectSource;

    route.action = action;
    route.scheduleOverrides = scheduleOverrides;
    route.includeEffectId = includeEffectId;
    route.uncertainOutcomePolicy = uncertainOutcomePolicy;
    route.blocked = null;
    route.revision = incrementPosition(route.revision);
    state.routes[input.mailboxId] = route;
  }

  if (!routeExisting) changedFields.enabled = false;

  return buildReceipt(input, "configureRoute", context, [
    buildResource("route", input.mailboxId, input.mailboxId, route.revision, changedFields),
  ]);
}

function setRouteEnabled(state, input, context) {
  const route = getConfiguredRoute(state, input.mailboxId);

  checkRevision(route.revision, input.expectedRevision, "route", input.mailboxId);

  const changed = route.enabled !== input.enabled;

  if (changed) {
    route.enabled = input.enabled;
    route.revision = incrementPosition(route.revision);
  }

  return buildReceipt(input, "setRouteEnabled", context, [
    buildResource("route", input.mailboxId, input.mailboxId, route.revision,
      changed ? { enabled: route.enabled } : {}),
  ]);
}

function retryNotifications(state, input, context) {
  const route = getConfiguredRoute(state, input.mailboxId);

  checkRevision(route.revision, input.expectedRevision, "route", input.mailboxId);

  validateDeliveryAction(route.action);

  const changed = route.blocked !== null;

  if (changed) {
    route.blocked = null;
    route.revision = incrementPosition(route.revision);
  }

  return buildReceipt(input, "retryNotifications", context, [
    buildResource("route", input.mailboxId, input.mailboxId, route.revision, changed ? { blocked: null } : {}),
  ]);
}

export function getNotificationReadiness(state, route, evaluatedAt) {
  if (!route?.readiness || route.readiness.routeRevision !== route.revision) return null;
  if (state.instance.recoveryBlocked || !route.enabled || route.blocked || route.uncertainHold || route.progress.activeAttemptId) return null;
  if (!route.progress.retryNotBefore || route.progress.retryNotBefore <= evaluatedAt) return null;

  const attempt = state.attempts[route.readiness.attemptId];

  // A newer admission supersedes the refusal, even if another build made it.
  if (attempt?.outcome !== "busy" || attempt.position !== state.mailboxes[route.mailboxId].attemptPosition) return null;

  return route.readiness;
}

function signalNotificationReady(state, input, context) {
  const route = getConfiguredRoute(state, input.mailboxId);

  checkRevision(route.revision, input.expectedRevision, "route", input.mailboxId);

  const activeAttempt = route.progress.activeAttemptId === input.attemptId ? state.attempts[input.attemptId] : null;

  if (!state.instance.recoveryBlocked && route.enabled && activeAttempt?.outcome === null && activeAttempt.routeRevision === route.revision) {
    throw new AgentMailError("NOTIFICATION_ATTEMPT_PENDING", "Retry the same signal after the attempt settles.", {
      mailboxId: input.mailboxId, attemptId: input.attemptId,
    }, true);
  }

  const readiness = getNotificationReadiness(state, route, context.now);

  if (!readiness || readiness.attemptId !== input.attemptId || readiness.signaledAt) {
    throw new AgentMailError("NOTIFICATION_READINESS_CONFLICT", "The route has no matching unsignaled busy refusal.", {
      mailboxId: input.mailboxId, attemptId: input.attemptId,
    });
  }

  readiness.signaledAt = context.now;

  return buildReceipt(input, "signalNotificationReady", context, [
    buildResource("route", input.mailboxId, input.mailboxId, route.revision, { readiness: structuredClone(readiness) }),
  ]);
}

function resolveNotificationHold(state, input, context) {
  const route = getConfiguredRoute(state, input.mailboxId);

  checkRevision(route.revision, input.expectedRevision, "route", input.mailboxId);

  if (!route.uncertainHold || route.uncertainHold.attemptId !== input.attemptId
    || route.uncertainHold.routeRevision !== input.routeRevision) {
    throw new AgentMailError("NOTIFICATION_HOLD_CONFLICT", "The route does not have the selected uncertain-attempt hold.", {
      mailboxId: input.mailboxId,
      uncertainHold: structuredClone(route.uncertainHold),
    });
  }

  route.uncertainHold = null;
  route.revision = incrementPosition(route.revision);

  return buildReceipt(input, "resolveNotificationHold", context, [
    buildResource("route", input.mailboxId, input.mailboxId, route.revision, { uncertainHold: null }),
  ]);
}

function getConfiguredRoute(state, mailboxId) {
  getMailbox(state, mailboxId);

  const route = getOwn(state.routes, mailboxId);

  if (!route) {
    throw new AgentMailError("ROUTE_NOT_CONFIGURED", "Mailbox has no notification route.", { mailboxId });
  }

  return route;
}

export function resolvePageContext(state, input, options) {
  const pageContextExisting = input.cursor ? decodeCursor(state, input.cursor) : null;

  if (pageContextExisting && (pageContextExisting.kind !== options.kind
    || pageContextExisting.mailboxId !== options.mailboxId
    || pageContextExisting.instanceId !== state.instance.instanceId)) {
    throw new AgentMailError("CURSOR_INVALID", "Cursor belongs to another operation, mailbox, or instance.");
  }

  const filterDefaults = options.kind === "messages"
    ? { readState: "any", placement: "inbox", noticeId: null }
    : {};

  const filters = { ...filterDefaults, ...pageContextExisting?.filters };

  for (const [name, value] of Object.entries(options.filters ?? {})) {
    if (value === undefined) continue;

    if (pageContextExisting && (!Object.hasOwn(pageContextExisting.filters, name)
      || canonicalize(value) !== canonicalize(pageContextExisting.filters[name]))) {
      throw new AgentMailError("CURSOR_INVALID", "Explicit filters must match the cursor.", { field: name });
    }

    filters[name] = value;
  }

  const limit = input.limit ?? pageContextExisting?.limit ?? state.instance.settings.limits.pageSize;

  if (pageContextExisting && input.limit !== undefined && input.limit !== pageContextExisting.limit) {
    throw new AgentMailError("CURSOR_INVALID", "Explicit page size must match the cursor.");
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > state.instance.settings.limits.pageSizeMax) {
    throw new AgentMailError(pageContextExisting ? "CURSOR_INVALID" : "LIMIT_EXCEEDED",
      "Page size is outside the current configured range.", { maximum: state.instance.settings.limits.pageSizeMax });
  }

  return {
    version: 1,
    instanceId: state.instance.instanceId,
    kind: options.kind,
    mailboxId: options.mailboxId,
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
    throw new AgentMailError("CURSOR_INVALID", "Cursor is invalid for this instance.");
  }
}

function getSelection(state, input, allowDeleted = false) {
  getMailbox(state, input.mailboxId);

  const messageIds = [...new Set(input.messageIds)].sort();

  if (messageIds.length > state.instance.settings.limits.selectionCount) {
    throw new AgentMailError("LIMIT_EXCEEDED", "Selection exceeds the configured limit.", {
      maximum: state.instance.settings.limits.selectionCount,
    });
  }

  const selection = messageIds.map((messageId) => getItem(state, input.mailboxId, messageId, allowDeleted, input.originInstanceId));

  for (const item of selection) {
    const expectedRevision = input.expectedRevisions
      ? getOwn(input.expectedRevisions, item.metadata.messageId)
      : undefined;

    checkRevision(item.metadata.revision, expectedRevision, "inboxMessage", item.metadata.messageId);
  }

  return selection;
}

function deleteItem(state, item) {
  if (item.deleted) {
    return buildResource("inboxMessage", item.metadata.messageId, item.metadata.mailboxId,
      item.metadata.revision, {}, true, false);
  }

  const metadata = {
    originInstanceId: item.metadata.originInstanceId,
    messageId: item.metadata.messageId,
    mailboxId: item.metadata.mailboxId,
    revision: incrementPosition(item.metadata.revision),
    position: item.metadata.position,
  };

  state.messages[metadata.mailboxId][getMessageKey(state, metadata.originInstanceId, metadata.messageId)] = { metadata, deleted: true };

  return buildResource("inboxMessage", metadata.messageId, metadata.mailboxId, metadata.revision, {}, true, true);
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

function buildResource(kind, id, mailboxId, revision, changedFields, deleted = false,
  resourceChanged = Object.keys(changedFields).length > 0) {
  return { kind, id, mailboxId, revision, changedFields, deleted, resourceChanged };
}

function checkRevision(revision, expectedRevision, kind, id) {
  if (expectedRevision === undefined || expectedRevision === revision) return;

  throw new AgentMailError("REVISION_CONFLICT", "Resource revision no longer matches the expected revision.", {
    kind,
    id,
    expectedRevision,
    actualRevision: revision,
  });
}

function getPublicMailbox(mailbox) {
  return {
    mailboxId: mailbox.mailboxId,
    createdAt: mailbox.createdAt,
    registrationPosition: mailbox.registrationPosition,
    revision: mailbox.revision,
    notificationMode: structuredClone(mailbox.notificationMode),
    focus: structuredClone(mailbox.focus),
  };
}

function redactAction(action) {
  if (action.kind !== "command") return structuredClone(action);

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
