import { InboxError } from "./errors.mjs";
import { getEffectiveMode, getNotificationReadiness, getPublicRoute, pageRows, resolvePageContext } from "./operations.mjs";
import { getEffectiveSchedule } from "./settings.mjs";
import { getMessageKey } from "./outbox.mjs";

export function getNotificationStatus(state, input, now = Date.now()) {
  const inbox = state.inboxes[input.inboxId];

  if (!inbox) throw new InboxError("INBOX_NOT_FOUND", "The selected inbox does not exist.");

  const evaluatedAt = new Date(now).toISOString();
  const route = state.routes[input.inboxId] ?? null;
  const routeEvaluation = getRouteEvaluation(state, inbox.inboxId, now);
  const engineObservation = getEngineStatus(state, now);
  const gateReasons = new Set(routeEvaluation.gateReasons);

  const skippedRoute = engineObservation.status === "running"
    ? engineObservation.skippedRoutes.find((entry) => entry.inboxId === input.inboxId) : null;

  if (skippedRoute) gateReasons.add(skippedRoute.reason);
  if (engineObservation.status !== "running") gateReasons.add("engineUnavailable");

  const publicRoute = route ? getPublicRoute(state, route, evaluatedAt) : null;

  return {
    inboxId: inbox.inboxId,
    evaluatedAt,
    configuredMode: inbox.notificationMode,
    effectiveMode: getEffectiveMode(inbox.notificationMode, evaluatedAt),
    focus: inbox.focus,
    route: publicRoute,
    engineObservation,
    counts: routeEvaluation.counts,
    countsComplete: true,
    gateReasons: [...gateReasons],
    nextEvaluationAt: skippedRoute ? null : routeEvaluation.nextEvaluationAt,
    retryNotBefore: route?.progress.retryNotBefore ?? null,
    activeAttempt: route?.progress.activeAttemptId
      ? getPublicAttempt(state.attempts[route.progress.activeAttemptId])
      : null,
    messages: input.messageIds ? [...new Set(input.messageIds)].map((messageId) => {
      const originInstanceId = input.originInstanceId ?? state.instance.instanceId;
      const item = state.messages[inbox.inboxId]?.[getMessageKey(state, originInstanceId, messageId)];
      const messageStatus = getMessageNotificationStatus(state, inbox, item, now, messageId, originInstanceId);

      messageStatus.gateReasons.push(...routeEvaluation.routeGateReasons);

      if (skippedRoute) messageStatus.gateReasons.push(skippedRoute.reason);
      if (engineObservation.status !== "running") messageStatus.gateReasons.push("engineUnavailable");

      return messageStatus;
    }) : null,
  };
}

export function getEngineStatus(state, now = Date.now()) {
  const engine = state.engine;
  const leaseIsCurrent = engine.ownerId && engine.leaseUntil && Date.parse(engine.leaseUntil) > Number(new Date(now));
  const status = engine.status === "stopped" && !engine.ownerId
    ? "stopped"
    : leaseIsCurrent ? "running" : "unknown";

  return {
    status,
    observedAt: new Date(now).toISOString(),
    ownerId: engine.ownerId,
    ownerEpoch: engine.ownerEpoch,
    lastHeartbeatAt: engine.lastHeartbeatAt,
    lastReconciliationAt: engine.lastReconciliationAt,
    lastReconciliationOwnerEpoch: engine.reconciliationTrackingEpoch === engine.ownerEpoch
      ? engine.lastReconciliationOwnerEpoch ?? null : null,
    activeAttemptCount: Object.values(state.attempts).filter((attempt) => attempt.outcome === null).length,
    outgoingActiveAttemptCount: Object.values(state.sends).reduce((count, record) => count + (record.recipients ?? []).filter((recipient) => recipient.attemptId).length, 0),
    blockedRouteCount: Object.values(state.routes).filter((route) => route.blocked !== null).length,
    inspectionExecutableFilePath: engine.inspectionExecutableFilePath ?? null,
    skippedRoutes: (engine.skippedRoutes ?? []).filter((entry) => state.routes[entry.inboxId]?.revision === entry.routeRevision),
    heartbeatStaleAfterMs: 10000,
    clockAnomalyCount: engine.clockAnomalyCount ?? 0,
    lastClockAnomalyAt: engine.lastClockAnomalyAt ?? null,
  };
}

export function listNotificationAttempts(state, input, now = Date.now()) {
  const inbox = state.inboxes[input.inboxId];

  const pageOptions = {
    kind: "attempts",
    inboxId: input.inboxId,
    filters: { messageId: input.messageId, originInstanceId: input.originInstanceId },
    upperPosition: inbox?.attemptPosition ?? "0",
    now: new Date(now).toISOString(),
  };

  if (!inbox) {
    if (input.cursor) resolvePageContext(state, input, pageOptions);

    throw new InboxError("INBOX_NOT_FOUND", "The selected inbox does not exist.");
  }

  const pageContext = resolvePageContext(state, input, pageOptions);

  const attempts = Object.values(state.attempts)
    .filter((attempt) => attempt.inboxId === input.inboxId)
    .sort((first, second) => comparePositions(first.position, second.position));

  const rows = attempts.map((attempt) => ({
    position: attempt.position,
    value: getPublicAttempt(attempt),
  }));

  const page = pageRows(state, input, { ...pageOptions, pageContext, rows });

  if (pageContext.filters.messageId !== undefined || pageContext.filters.originInstanceId !== undefined) {
    page.items = page.items.filter((publicAttempt) => state.attempts[publicAttempt.attemptId].coverage
      .some((member) => (pageContext.filters.messageId === undefined || member.messageId === pageContext.filters.messageId)
        && (member.originInstanceId ?? state.instance.instanceId) === (pageContext.filters.originInstanceId ?? state.instance.instanceId)));
  }

  return {
    ...page,
    earliestRetainedPosition: attempts[0]?.position ?? null,
    historyTruncated: inbox.attemptHistoryTruncated ?? false,
  };
}

export function executeEngineRead(state, operation, input, now = Date.now()) {
  if (operation === "getEngineStatus") return getEngineStatus(state, now);
  if (operation === "getNotificationStatus") return getNotificationStatus(state, input, now);
  if (operation === "listNotificationAttempts") return listNotificationAttempts(state, input, now);

  throw new InboxError("INVALID_INPUT", "Unknown notification inspection operation.");
}

export function getRouteEvaluation(state, inboxId, now = Date.now()) {
  const inbox = state.inboxes[inboxId];
  const route = state.routes[inboxId];
  const nowMilliseconds = Number(new Date(now));
  const evaluatedAt = new Date(now).toISOString();
  const routeGateReasons = [];

  if (state.instance.recoveryBlocked) routeGateReasons.push("recoveryBlocked");
  if (!route) routeGateReasons.push("routeAbsent");
  if (route && !route.enabled) routeGateReasons.push("routeDisabled");
  if (route?.blocked) routeGateReasons.push("routeBlocked");
  if (route?.uncertainHold) routeGateReasons.push("uncertainHold");
  if (route?.progress.activeAttemptId) routeGateReasons.push("attemptActive");

  const effectiveSchedule = route ? getEffectiveSchedule(state, route) : null;
  const readiness = getNotificationReadiness(state, route, evaluatedAt);
  const admissionNotBefore = route ? Math.max(
    route.admissionNotBefore ? Date.parse(route.admissionNotBefore)
      : route.progress.lastAdmissionAt ? Date.parse(route.progress.lastAdmissionAt) + effectiveSchedule.minimumIntervalMs : 0,
    !readiness?.signaledAt && route.progress.retryNotBefore ? Date.parse(route.progress.retryNotBefore) : 0,
    route.recoveryNotBefore ? Date.parse(route.recoveryNotBefore) : 0,
  ) : 0;

  if (admissionNotBefore > nowMilliseconds) routeGateReasons.push("cooldown");

  const counts = { unreadInbox: 0, eligible: 0, due: 0 };
  const gateReasons = new Set(routeGateReasons);
  const dueItems = [];
  // Consume a signaled check at the first paced opportunity, even if focus or
  // read state leaves no eligible work. Later changes then use normal backoff.
  const checkReadiness = Boolean(readiness?.signaledAt && admissionNotBefore < Date.parse(route.progress.retryNotBefore));
  let nextEvaluationMilliseconds = checkReadiness ? Math.max(admissionNotBefore, nowMilliseconds) : Infinity;

  for (const item of Object.values(state.messages[inboxId] ?? {})) {
    const messageStatus = getMessageNotificationStatus(state, inbox, item, now);

    if (!item.deleted && item.metadata.readState === "unread" && item.metadata.placement === "inbox") {
      counts.unreadInbox += 1;
    }

    for (const reason of messageStatus.gateReasons) gateReasons.add(reason);

    if (messageStatus.eligible) counts.eligible += 1;

    if (messageStatus.eligible && Date.parse(item.dueAt) <= nowMilliseconds) {
      counts.due += 1;
      dueItems.push(item);
    }

    if (state.instance.recoveryBlocked || !route || !route.enabled || route.blocked || route.uncertainHold || route.progress.activeAttemptId) continue;
    if (item.deleted || item.metadata.readState !== "unread" || item.metadata.placement !== "inbox") continue;
    if (inbox.focus.enabled && !(inbox.focus.allowBypass && item.metadata.bypassFocus)) continue;

    const itemMode = getEffectiveMode(item.metadata.notificationMode, evaluatedAt);
    const inboxMode = getEffectiveMode(inbox.notificationMode, evaluatedAt);

    if (itemMode.mode === "suppressed" || inboxMode.mode === "suppressed") continue;

    nextEvaluationMilliseconds = Math.min(nextEvaluationMilliseconds, Math.max(
      Date.parse(item.dueAt),
      admissionNotBefore,
      itemMode.mode === "postponed" ? Date.parse(itemMode.until) : 0,
      inboxMode.mode === "postponed" ? Date.parse(inboxMode.until) : 0,
    ));
  }

  dueItems.sort((first, second) => {
    const difference = Date.parse(first.dueAt) - Date.parse(second.dueAt);

    return difference || comparePositions(first.metadata.position, second.metadata.position);
  });

  if (!state.instance.recoveryBlocked && route?.progress.activeAttemptId) {
    const attempt = state.attempts[route.progress.activeAttemptId];

    if (attempt && attempt.outcome === null) nextEvaluationMilliseconds = Date.parse(attempt.deadlineAt);
  }

  return {
    counts,
    dueItems,
    gateReasons: [...gateReasons],
    routeGateReasons,
    admissionNotBefore,
    readinessCheckDue: checkReadiness && admissionNotBefore <= nowMilliseconds,
    admissible: Boolean(!state.instance.recoveryBlocked && route?.enabled && !route.blocked && !route.uncertainHold && !route.progress.activeAttemptId && dueItems.length && admissionNotBefore <= nowMilliseconds),
    nextEvaluationAt: Number.isFinite(nextEvaluationMilliseconds) ? new Date(nextEvaluationMilliseconds).toISOString() : null,
  };
}

export function getMessageNotificationStatus(state, inbox, item, now, messageId = item?.metadata.messageId, originInstanceId = item?.metadata.originInstanceId ?? state.instance.instanceId) {
  if (!item || item.deleted) {
    return {
      messageId,
      originInstanceId,
      retained: false,
      readState: null,
      placement: null,
      configuredMode: null,
      effectiveMode: null,
      eligible: false,
      dueAt: null,
      gateReasons: [item ? "deleted" : "notFound"],
      generation: null,
      repeatStage: null,
    };
  }

  const evaluatedAt = new Date(now).toISOString();
  const effectiveMode = getEffectiveMode(item.metadata.notificationMode, evaluatedAt);
  const inboxMode = getEffectiveMode(inbox.notificationMode, evaluatedAt);
  const gateReasons = [];

  if (item.metadata.readState === "read") gateReasons.push("read");
  if (item.metadata.placement === "archived") gateReasons.push("archived");
  if (effectiveMode.mode === "suppressed") gateReasons.push("messageSuppressed");
  if (effectiveMode.mode === "postponed") gateReasons.push("messagePostponed");
  if (inboxMode.mode === "suppressed") gateReasons.push("inboxSuppressed");
  if (inboxMode.mode === "postponed") gateReasons.push("inboxPostponed");
  if (inbox.focus.enabled && !(inbox.focus.allowBypass && item.metadata.bypassFocus)) gateReasons.push("focused");

  const eligible = gateReasons.length === 0;

  if (Date.parse(item.dueAt) > Number(new Date(now))) gateReasons.push("notDue");

  return {
    messageId,
    originInstanceId,
    retained: true,
    readState: item.metadata.readState,
    placement: item.metadata.placement,
    configuredMode: item.metadata.notificationMode,
    effectiveMode,
    eligible,
    dueAt: item.dueAt,
    gateReasons,
    generation: item.generation,
    repeatStage: item.repeatStage,
  };
}

export function getPublicAttempt(attempt) {
  if (!attempt) return null;

  return {
    attemptId: attempt.attemptId,
    ...(attempt.effectId && { effectId: attempt.effectId }),
    inboxId: attempt.inboxId,
    position: attempt.position,
    routeRevision: attempt.routeRevision,
    ownerEpoch: attempt.ownerEpoch,
    admittedAt: attempt.admittedAt,
    deadlineAt: attempt.deadlineAt,
    settledAt: attempt.settledAt,
    outcome: attempt.outcome,
    code: attempt.code,
    diagnostic: attempt.diagnostic,
    diagnosticTruncated: attempt.diagnosticTruncated,
    coveredCount: attempt.coveredCount,
    staleResult: attempt.staleResult,
  };
}

function comparePositions(first, second) {
  return BigInt(first) < BigInt(second) ? -1 : BigInt(first) > BigInt(second) ? 1 : 0;
}
