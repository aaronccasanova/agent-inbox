import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as performanceHooks from "node:perf_hooks";

import { executeCommandAction } from "./delivery.mjs";
import { InboxError } from "./errors.mjs";
import { getEngineStatus, getRouteEvaluation } from "./notification.mjs";
import { getEffectiveSchedule } from "./settings.mjs";

const leaseDurationMs = 10000;
const heartbeatIntervalMs = 2000;
const settlementAllowanceMs = 1000;
const noticeText = "Agent Inbox: unread messages are waiting. Use the supplied inspection command to list the messages covered by this notice. Retrieve selected messages and mark read explicitly, or postpone/suppress notifications.";

export async function stepEngine(store, input, options = {}) {
  const runtime = createRuntime(store, input, options);
  const deadlineMs = options.deadlineMs ?? store.context?.deadlineMs ?? 60000;
  const parallelAttempts = store.read((state) => state.instance.settings.engine.parallelAttempts);
  const maxAttempts = input.maxAttempts ?? 1;

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > parallelAttempts) {
    throw new InboxError("INVALID_INPUT", "maxAttempts must be between one and the instance concurrency limit.");
  }

  if (!Number.isInteger(deadlineMs) || deadlineMs < 100 || deadlineMs > 600000) {
    throw new InboxError("INVALID_INPUT", "An engine step deadline must be between 100 and 600000 milliseconds.");
  }

  acquireOwnership(runtime);
  const heartbeatTimer = startHeartbeat(runtime);
  const startedAt = runtime.monotonic();
  runtime.stepDeadlineMonotonic = startedAt + deadlineMs;
  let budgetStopped = false;

  try {
    reconcileEngine(runtime);

    while (runtime.attemptsStarted < maxAttempts && !runtime.stopping) {
      const remainingBudgetMs = deadlineMs - (runtime.monotonic() - startedAt);
      const admission = admitAttempt(runtime, remainingBudgetMs);

      if (admission.budgetStopped) budgetStopped = true;
      if (!admission.attempt) break;

      startAttempt(runtime, admission.attempt);
    }

    await Promise.all([...runtime.active.values()].map((active) => active.completion));

    if (runtime.failure) throw runtime.failure;

    releaseOwnership(runtime);

    const observation = store.read((state) => {
      const evaluation = getInstanceEvaluation(state, runtime.now());
      const stoppedReason = budgetStopped
        ? "budget"
        : runtime.attemptsStarted >= maxAttempts ? "attemptLimit"
          : evaluation.nextEvaluationAt ? "waiting" : "idle";

      return {
        reconciled: true,
        attemptsStarted: runtime.attemptsStarted,
        attemptsSettled: runtime.attemptsSettled,
        uncertainAttemptIds: [...runtime.uncertainAttemptIds],
        remainingDue: evaluation.remainingDue,
        nextEvaluationAt: evaluation.nextEvaluationAt,
        stoppedReason,
        engineObservation: getEngineStatus(state, runtime.now()),
      };
    });

    return observation;
  } catch (error) {
    runtime.failure = buildEngineFailure(runtime, error);
    runtime.stopping = true;

    for (const active of runtime.active.values()) active.controller.abort();

    await Promise.all([...runtime.active.values()].map((active) => active.completion));
    throw runtime.failure;
  } finally {
    clearInterval(heartbeatTimer);

    if (!runtime.released && !runtime.failure) releaseOwnership(runtime);
  }
}

export async function runEngine(store, input, options = {}) {
  const runtime = createRuntime(store, input, options);

  acquireOwnership(runtime);

  const started = store.read((state) => getEngineStatus(state, runtime.now()));
  const completion = executeEngineLoop(runtime);

  return {
    started,
    stop(reason = "requested") {
      runtime.stopping = true;
      runtime.stopReason = reason === "signal" ? "signal" : "requested";
      runtime.wake?.();

      return completion;
    },
    completion,
  };
}

export { getEngineStatus, getNotificationStatus, listNotificationAttempts, executeEngineRead } from "./notification.mjs";

function createRuntime(store, input, options) {
  validateInspectionExecutable(input.inspectionExecutableFilePath);

  if (!store.context?.instanceManifestFilePath || !path.isAbsolute(store.context.instanceManifestFilePath)) {
    throw new InboxError("CONFIG_INVALID", "The engine needs a verified absolute instance manifest path.");
  }

  const now = typeof options.clock === "function"
    ? options.clock
    : options.clock?.now ?? Date.now;

  const monotonic = options.clock?.monotonic ?? (() => performanceHooks.performance.now());

  return {
    store,
    input,
    options,
    now,
    monotonic,
    random: options.random ?? Math.random,
    deliver: options.deliver ?? executeCommandAction,
    ownerId: crypto.randomUUID(),
    ownerEpoch: null,
    active: new Map(),
    admissionMonotonicByInboxId: new Map(),
    attemptsStarted: 0,
    attemptsSettled: 0,
    uncertainAttemptIds: new Set(),
    stopping: false,
    stopReason: "requested",
    failure: null,
    released: false,
    wake: null,
    lastClockObservation: { wall: now(), monotonic: monotonic() },
  };
}

function validateInspectionExecutable(executableFilePath) {
  if (typeof executableFilePath !== "string" || !path.isAbsolute(executableFilePath) || executableFilePath.includes("\0")) {
    throw new InboxError("CONFIG_INVALID", "inspectionExecutableFilePath must be an absolute executable path.");
  }

  try {
    if (!fs.statSync(executableFilePath).isFile()) throw new Error("Not a file");

    fs.accessSync(executableFilePath, fs.constants.X_OK);
  } catch {
    throw new InboxError("CONFIG_INVALID", "The inspection executable is missing or inaccessible.");
  }
}

function acquireOwnership(runtime) {
  runtime.store.transact((state) => {
    const now = runtime.now();
    const engine = state.engine;

    if (engine.ownerId && engine.leaseUntil && Date.parse(engine.leaseUntil) > now) {
      throw new InboxError("ENGINE_BUSY", "Another engine holds the instance lease.", {
        engineObservation: getEngineStatus(state, now),
      }, true);
    }

    if (engine.ownerId) recoverAbandonedOwnership(state, runtime, now);

    engine.ownerEpoch = (BigInt(engine.ownerEpoch ?? "0") + 1n).toString();
    engine.ownerId = runtime.ownerId;
    engine.status = "running";
    engine.leaseUntil = new Date(now + leaseDurationMs).toISOString();
    engine.lastHeartbeatAt = new Date(now).toISOString();
    engine.inspectionExecutableFilePath = runtime.input.inspectionExecutableFilePath;
    runtime.ownerEpoch = engine.ownerEpoch;
  });
}

function recoverAbandonedOwnership(state, runtime, now) {
  for (const route of Object.values(state.routes)) {
    const schedule = getEffectiveSchedule(state, route);

    route.recoveryNotBefore = new Date(Math.max(
      route.recoveryNotBefore ? Date.parse(route.recoveryNotBefore) : 0,
      now + schedule.minimumIntervalMs,
    )).toISOString();
  }

  for (const attempt of Object.values(state.attempts)) {
    if (attempt.outcome !== null) continue;

    const route = state.routes[attempt.inboxId];
    const routeIsCurrent = route?.revision === attempt.routeRevision && route.progress.activeAttemptId === attempt.attemptId;

    attempt.outcome = "uncertain";
    attempt.code = "OWNER_ABANDONED";
    attempt.diagnostic = "The previous engine lost ownership before recording an outcome. External effects may have occurred.";
    attempt.settledAt = new Date(now).toISOString();
    attempt.staleResult = !routeIsCurrent;

    if (route?.progress.activeAttemptId === attempt.attemptId) route.progress.activeAttemptId = null;
    if (routeIsCurrent) applyRouteFailure(state, route, runtime, now);
  }

  pruneAttempts(state);
}

function startHeartbeat(runtime) {
  return setInterval(() => {
    if (runtime.released || runtime.failure) return;

    try {
      runtime.store.transact((state) => {
        requireOwnership(state, runtime);

        const now = runtime.now();
        const monotonic = runtime.monotonic();
        const wallElapsed = now - runtime.lastClockObservation.wall;
        const monotonicElapsed = monotonic - runtime.lastClockObservation.monotonic;

        if (Math.abs(wallElapsed - monotonicElapsed) > 1000) {
          state.engine.clockAnomalyCount = (state.engine.clockAnomalyCount ?? 0) + 1;
          state.engine.lastClockAnomalyAt = new Date(now).toISOString();
        }

        runtime.lastClockObservation = { wall: now, monotonic };
        state.engine.lastHeartbeatAt = new Date(now).toISOString();
        state.engine.leaseUntil = new Date(now + leaseDurationMs).toISOString();
      });
    } catch (error) {
      runtime.failure = buildEngineFailure(runtime, error);
      runtime.stopping = true;

      for (const active of runtime.active.values()) active.controller.abort();

      runtime.wake?.();
    }
  }, heartbeatIntervalMs);
}

async function executeEngineLoop(runtime) {
  const heartbeatTimer = startHeartbeat(runtime);
  let watcher;
  let lastReconciliationMonotonic = -Infinity;
  let eventTimer;

  try {
    if (runtime.store.changeSignalFilePath) {
      const signalFileName = path.basename(runtime.store.changeSignalFilePath);

      watcher = fs.watch(path.dirname(runtime.store.changeSignalFilePath), (_eventType, fileName) => {
        if (fileName?.toString() !== signalFileName || eventTimer || runtime.stopping) return;

        try {
          const eventTargetMs = runtime.store.read((state) => state.instance.settings.schedule.eventTargetMs);

          eventTimer = setTimeout(() => {
            eventTimer = null;
            runtime.wake?.();
          }, eventTargetMs);
        } catch (error) {
          runtime.failure = buildEngineFailure(runtime, error);
          runtime.stopping = true;
          runtime.wake?.();
        }
      });

      watcher.on("error", () => {
        watcher?.close();
        watcher = null;
      });
    }

    while (!runtime.stopping) {
      const reconcileIntervalMs = runtime.store.read((state) => state.instance.settings.schedule.reconcileIntervalMs);

      if (runtime.monotonic() - lastReconciliationMonotonic >= reconcileIntervalMs) {
        reconcileEngine(runtime);
        lastReconciliationMonotonic = runtime.monotonic();
      }

      const parallelAttempts = runtime.store.read((state) => state.instance.settings.engine.parallelAttempts);

      while (!runtime.stopping && runtime.active.size < parallelAttempts) {
        const admission = admitAttempt(runtime, Infinity);

        if (!admission.attempt) break;

        startAttempt(runtime, admission.attempt);
      }

      if (runtime.failure) throw runtime.failure;
      if (runtime.stopping) break;

      const evaluation = runtime.store.read((state) => getInstanceEvaluation(state, runtime.now(), runtime));
      const untilReconciliationMs = reconcileIntervalMs - (runtime.monotonic() - lastReconciliationMonotonic);
      const untilEvaluationMs = runtime.active.size < parallelAttempts && evaluation.nextEvaluationAt
        ? Date.parse(evaluation.nextEvaluationAt) - runtime.now() : Infinity;
      const waitMs = Math.max(10, Math.min(untilReconciliationMs, untilEvaluationMs, 300000));

      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          runtime.wake = null;
          resolve();
        }, waitMs);

        runtime.wake = () => {
          clearTimeout(timer);
          runtime.wake = null;
          resolve();
        };
      });
    }

    await Promise.all([...runtime.active.values()].map((active) => active.completion));

    if (runtime.failure) throw runtime.failure;

    releaseOwnership(runtime);

    return {
      event: "stopped",
      engineObservation: runtime.store.read((state) => getEngineStatus(state, runtime.now())),
      reason: runtime.stopReason,
      uncertainAttemptIds: [...runtime.uncertainAttemptIds],
    };
  } catch (error) {
    runtime.failure = buildEngineFailure(runtime, error);
    runtime.stopping = true;

    for (const active of runtime.active.values()) active.controller.abort();

    await Promise.all([...runtime.active.values()].map((active) => active.completion));
    throw runtime.failure;
  } finally {
    clearInterval(heartbeatTimer);
    clearTimeout(eventTimer);
    watcher?.close();
  }
}

function reconcileEngine(runtime) {
  runtime.store.transact((state) => {
    requireOwnership(state, runtime);
    state.engine.lastReconciliationAt = new Date(runtime.now()).toISOString();
    pruneAttempts(state);
  });
}

function admitAttempt(runtime, remainingBudgetMs) {
  const candidates = runtime.store.read((state) => getFairRoutes(state).map((inboxId) => {
    const route = state.routes[inboxId];
    const evaluation = getRouteEvaluation(state, inboxId, runtime.now());
    const schedule = getEffectiveSchedule(state, route);
    const admissionMonotonic = runtime.admissionMonotonicByInboxId.get(inboxId);
    const paced = admissionMonotonic !== undefined && runtime.monotonic() < admissionMonotonic.notBefore;

    return { inboxId, admissible: evaluation.admissible && !paced, schedule };
  }));

  let budgetStopped = false;

  for (const candidate of candidates) {
    if (!candidate.admissible) continue;

    const inboxId = candidate.inboxId;

    if (candidate.schedule.actionDeadlineMs + settlementAllowanceMs > remainingBudgetMs) {
      budgetStopped = true;
      continue;
    }

    const admittedAttempt = runtime.store.transact((state) => {
      requireOwnership(state, runtime);

      const now = runtime.now();
      const route = state.routes[inboxId];
      const evaluation = getRouteEvaluation(state, inboxId, now);
      const schedule = getEffectiveSchedule(state, route);

      if (!evaluation.admissible) return null;

      const currentBudgetMs = runtime.stepDeadlineMonotonic === undefined ? remainingBudgetMs : runtime.stepDeadlineMonotonic - runtime.monotonic();

      if (schedule.actionDeadlineMs + settlementAllowanceMs > currentBudgetMs) {
        budgetStopped = true;
        return null;
      }

      const activeCount = Object.values(state.attempts).filter((attempt) => attempt.outcome === null).length;

      if (activeCount >= state.instance.settings.engine.parallelAttempts) return null;

      const inbox = state.inboxes[inboxId];
      const attemptId = crypto.randomUUID();
      const coveredItems = evaluation.dueItems.slice(0, state.instance.settings.engine.coverageLimit);
      const admittedAt = new Date(now).toISOString();
      const deadlineAt = new Date(now + schedule.actionDeadlineMs).toISOString();

      inbox.attemptPosition = (BigInt(inbox.attemptPosition ?? "0") + 1n).toString();

      const attempt = {
        attemptId,
        inboxId,
        position: inbox.attemptPosition,
        routeRevision: route.revision,
        ownerEpoch: runtime.ownerEpoch,
        ownerId: runtime.ownerId,
        admittedAt,
        deadlineAt,
        settledAt: null,
        outcome: null,
        code: null,
        diagnostic: null,
        diagnosticTruncated: false,
        coveredCount: coveredItems.length,
        staleResult: false,
        coverage: coveredItems.map((item) => ({
          messageId: item.metadata.messageId,
          position: item.metadata.position,
          generation: item.generation,
          controlRevision: item.controlRevision,
          inboxControlRevision: inbox.controlRevision,
        })),
      };

      state.attempts[attemptId] = attempt;
      route.progress.activeAttemptId = attemptId;
      route.progress.lastAdmissionAt = admittedAt;
      route.admissionNotBefore = new Date(now + schedule.minimumIntervalMs).toISOString();
      state.engineCursor = inbox.registrationPosition;

      const notice = buildNotice(state, runtime, attempt);
      const noticeTooLarge = Buffer.byteLength(JSON.stringify(notice)) > state.instance.settings.engine.noticeBytesMax;

      return {
        attemptId,
        inboxId,
        action: structuredClone(route.action),
        notice,
        actionDeadlineMs: schedule.actionDeadlineMs,
        minimumIntervalMs: schedule.minimumIntervalMs,
        outputBytesMax: state.instance.settings.engine.outputBytesMax,
        noticeTooLarge,
      };
    });

    if (!admittedAttempt) continue;

    runtime.admissionMonotonicByInboxId.set(inboxId, {
      notBefore: runtime.monotonic() + admittedAttempt.minimumIntervalMs,
    });
    return { attempt: admittedAttempt, budgetStopped };
  }

  return { attempt: null, budgetStopped };
}

function buildNotice(state, runtime, attempt) {
  return {
    version: 1,
    noticeId: attempt.attemptId,
    instanceId: state.instance.instanceId,
    inboxId: attempt.inboxId,
    createdAt: attempt.admittedAt,
    deadlineAt: attempt.deadlineAt,
    eligibleCount: attempt.coveredCount,
    focusBypass: state.inboxes[attempt.inboxId].focus.enabled,
    text: noticeText,
    inspectionCommand: {
      executable: runtime.input.inspectionExecutableFilePath,
      arguments: [
        "message", "list", "--instance", runtime.store.context.instanceManifestFilePath,
        "--inbox", attempt.inboxId, "--notice-id", attempt.attemptId,
        "--read-state", "unread", "--placement", "inbox",
      ],
    },
  };
}

function startAttempt(runtime, admittedAttempt) {
  const controller = new AbortController();

  runtime.attemptsStarted += 1;

  const completion = invokeAttempt(runtime, admittedAttempt, controller)
    .then((observation) => settleAttempt(runtime, admittedAttempt, observation))
    .catch((error) => {
      runtime.failure = buildEngineFailure(runtime, error);
      runtime.uncertainAttemptIds.add(admittedAttempt.attemptId);
      runtime.stopping = true;
    })
    .finally(() => {
      runtime.active.delete(admittedAttempt.attemptId);
      runtime.wake?.();
    });

  runtime.active.set(admittedAttempt.attemptId, { controller, completion });
}

async function invokeAttempt(runtime, admittedAttempt, controller) {
  runtime.options.fault?.("afterAdmissionCommit", admittedAttempt);

  if (admittedAttempt.noticeTooLarge) {
    return {
      outcome: "blocked", code: "NOTICE_TOO_LARGE",
      diagnostic: "The configured inspection cue exceeds the notice payload limit.", diagnosticTruncated: false,
    };
  }

  const current = runtime.store.read((state) => {
    requireOwnership(state, runtime);

    const attempt = state.attempts[admittedAttempt.attemptId];
    const route = state.routes[admittedAttempt.inboxId];

    return attempt && route?.enabled && route.revision === attempt.routeRevision && route.progress.activeAttemptId === attempt.attemptId;
  });

  if (!current) {
    return {
      outcome: "canceledBeforeInvocation", code: "ACTION_CANCELED",
      diagnostic: "The route changed before invocation.", diagnosticTruncated: false,
    };
  }

  runtime.options.fault?.("beforeInvocation", admittedAttempt);

  let deadlineTimer;

  try {
    const delivery = Promise.resolve().then(() => runtime.deliver(admittedAttempt.action, admittedAttempt.notice, {
      deadlineMs: admittedAttempt.actionDeadlineMs,
      outputBytesMax: admittedAttempt.outputBytesMax,
      signal: controller.signal,
    })).catch(() => ({
      outcome: "uncertain", code: "DELIVERY_RESULT_LOST",
      diagnostic: "Delivery failed without a reliable result. External effects may have occurred.", diagnosticTruncated: false,
    }));

    const deadline = new Promise((resolve) => {
      deadlineTimer = setTimeout(() => {
        controller.abort();
        resolve({
          outcome: "uncertain", code: "ACTION_TIMEOUT",
          diagnostic: "The action exceeded its invocation deadline. External effects may have occurred.", diagnosticTruncated: false,
        });
      }, admittedAttempt.actionDeadlineMs);
    });

    const observation = await Promise.race([delivery, deadline]);

    runtime.options.fault?.("afterInvocation", admittedAttempt);

    if (!observation || !["submitted", "temporaryFailure", "uncertain", "blocked", "canceledBeforeInvocation"].includes(observation.outcome)) {
      return { outcome: "uncertain", code: "DELIVERY_RESULT_INVALID", diagnostic: "The delivery callback returned no valid outcome.", diagnosticTruncated: false };
    }

    return observation;
  } finally {
    clearTimeout(deadlineTimer);
  }
}

function settleAttempt(runtime, admittedAttempt, observation) {
  runtime.store.transact((state) => {
    requireOwnership(state, runtime);

    const attempt = state.attempts[admittedAttempt.attemptId];

    if (!attempt || attempt.outcome !== null || attempt.ownerEpoch !== runtime.ownerEpoch) {
      throw new InboxError("ENGINE_BUSY", "The attempt is no longer owned by this engine.");
    }

    const now = runtime.now();
    const route = state.routes[attempt.inboxId];
    const routeIsCurrent = route?.revision === attempt.routeRevision && route.progress.activeAttemptId === attempt.attemptId;

    attempt.settledAt = new Date(now).toISOString();
    attempt.outcome = observation.outcome;
    attempt.code = typeof observation.code === "string" ? observation.code.slice(0, 128) : null;
    attempt.diagnostic = typeof observation.diagnostic === "string" ? observation.diagnostic.slice(0, 2048) : null;
    attempt.diagnosticTruncated = Boolean(observation.diagnosticTruncated || observation.diagnostic?.length > 2048);
    attempt.staleResult = !routeIsCurrent;

    if (route?.progress.activeAttemptId === attempt.attemptId) route.progress.activeAttemptId = null;

    if (routeIsCurrent && observation.outcome === "submitted") {
      route.progress.consecutiveFailures = 0;
      route.progress.retryNotBefore = null;
      advanceCoveredItems(state, route, attempt, runtime, now);
    }

    if (routeIsCurrent && ["temporaryFailure", "uncertain"].includes(observation.outcome)) {
      applyRouteFailure(state, route, runtime, now);
    }

    if (routeIsCurrent && observation.outcome === "blocked") {
      route.blocked = {
        code: attempt.code ?? "ACTION_BLOCKED",
        message: attempt.diagnostic ?? "The route requires repair before another attempt.",
        since: attempt.settledAt,
        routeRevision: route.revision,
      };
      route.lastBlockEvidence = {
        ...route.blocked,
        attemptId: attempt.attemptId,
        position: attempt.position,
      };
    }

    pruneAttempts(state);
  });

  runtime.attemptsSettled += 1;
  runtime.options.fault?.("afterResultCommit", admittedAttempt);
}

function advanceCoveredItems(state, route, attempt, runtime, now) {
  const schedule = getEffectiveSchedule(state, route);
  const inbox = state.inboxes[attempt.inboxId];

  for (const coveredItem of attempt.coverage) {
    const item = state.messages[attempt.inboxId]?.[coveredItem.messageId];

    if (!item || item.deleted || item.metadata.readState !== "unread" || item.metadata.placement !== "inbox") continue;
    if (item.generation !== coveredItem.generation || item.controlRevision !== coveredItem.controlRevision || inbox.controlRevision !== coveredItem.inboxControlRevision) continue;

    const stage = Math.min(item.repeatStage, schedule.repeatDelaysMs.length - 1);
    const delayMs = selectDelay(schedule.repeatDelaysMs[stage], schedule, runtime.random);

    item.dueAt = new Date(now + delayMs).toISOString();
    item.repeatStage = Math.min(stage + 1, schedule.repeatDelaysMs.length - 1);
  }
}

function applyRouteFailure(state, route, runtime, now) {
  const schedule = getEffectiveSchedule(state, route);
  const stage = Math.min(route.progress.consecutiveFailures, schedule.failureDelaysMs.length - 1);
  const delayMs = selectDelay(schedule.failureDelaysMs[stage], schedule, runtime.random);

  route.progress.consecutiveFailures += 1;
  route.progress.retryNotBefore = new Date(now + delayMs).toISOString();
}

function selectDelay(nominalDelayMs, schedule, random) {
  const sample = Math.min(1, Math.max(0, random()));
  const ratio = schedule.jitterMinimumRatio + sample * (1 - schedule.jitterMinimumRatio);

  return Math.round(nominalDelayMs * ratio);
}

function pruneAttempts(state) {
  for (const inbox of Object.values(state.inboxes)) {
    const settledAttempts = Object.values(state.attempts)
      .filter((attempt) => attempt.inboxId === inbox.inboxId && attempt.outcome !== null)
      .sort((first, second) => BigInt(first.position) < BigInt(second.position) ? -1 : 1);

    const excessCount = settledAttempts.length - state.instance.settings.engine.attemptHistoryCount;

    for (const attempt of settledAttempts.slice(0, Math.max(0, excessCount))) {
      delete state.attempts[attempt.attemptId];
      inbox.attemptHistoryTruncated = true;
    }
  }
}

function getFairRoutes(state) {
  const inboxes = Object.values(state.inboxes)
    .filter((inbox) => state.routes[inbox.inboxId])
    .sort((first, second) => BigInt(first.registrationPosition) < BigInt(second.registrationPosition) ? -1 : 1);

  const later = inboxes.filter((inbox) => BigInt(inbox.registrationPosition) > BigInt(state.engineCursor ?? "0"));
  const earlier = inboxes.filter((inbox) => BigInt(inbox.registrationPosition) <= BigInt(state.engineCursor ?? "0"));

  return [...later, ...earlier].map((inbox) => inbox.inboxId);
}

function getInstanceEvaluation(state, now, runtime) {
  let remainingDue = false;
  let nextEvaluationAt = null;

  for (const inbox of Object.values(state.inboxes)) {
    const evaluation = getRouteEvaluation(state, inbox.inboxId, now);

    if (evaluation.counts.due > 0) remainingDue = true;

    const admissionMonotonic = runtime?.admissionMonotonicByInboxId.get(inbox.inboxId);
    const monotonicDelayMs = admissionMonotonic ? Math.max(0, admissionMonotonic.notBefore - runtime.monotonic()) : 0;
    const routeEvaluationAt = evaluation.nextEvaluationAt
      ? new Date(Math.max(Date.parse(evaluation.nextEvaluationAt), now + monotonicDelayMs)).toISOString() : null;

    if (routeEvaluationAt && (!nextEvaluationAt || routeEvaluationAt < nextEvaluationAt)) {
      nextEvaluationAt = routeEvaluationAt;
    }
  }

  return { remainingDue, nextEvaluationAt };
}

function requireOwnership(state, runtime) {
  if (state.engine.ownerId !== runtime.ownerId || state.engine.ownerEpoch !== runtime.ownerEpoch || !state.engine.leaseUntil || Date.parse(state.engine.leaseUntil) <= runtime.now()) {
    throw new InboxError("ENGINE_BUSY", "Engine ownership changed. The previous owner is fenced.");
  }
}

function releaseOwnership(runtime) {
  runtime.store.transact((state) => {
    requireOwnership(state, runtime);
    state.engine.ownerId = null;
    state.engine.leaseUntil = null;
    state.engine.status = "stopped";
  });

  runtime.released = true;
}

function buildEngineFailure(runtime, error) {
  if (error instanceof InboxError && error.outcome === "unknown") return error;

  return new InboxError(error.code ?? "STORAGE_UNAVAILABLE", "Engine execution stopped before all results could be durably established.", {
    attemptIds: [...new Set([...runtime.active.keys(), ...runtime.uncertainAttemptIds])],
    causeCode: error.code ?? "INTERNAL_ERROR",
  }, true, runtime.attemptsStarted > 0 ? "unknown" : "noEffect");
}
