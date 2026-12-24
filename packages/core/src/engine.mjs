import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as performanceHooks from "node:perf_hooks";
import * as util from "node:util";

import { executeDeliveryAction, validateDeliveryAction } from "./delivery.mjs";
import { getError, InboxError } from "./errors.mjs";
import { getEngineStatus, getRouteEvaluation } from "./notification.mjs";
import { getEffectiveSchedule } from "./settings.mjs";
import { getMessageKey } from "./outbox.mjs";
import { admitOutgoingAttempt, getOutgoingEvaluation, invokeOutgoingAttempt, recoverOutgoingClaims, settleOutgoingAttempt } from "./outgoing-worker.mjs";

const leaseDurationMs = 10000;
const heartbeatIntervalMs = 2000;
const settlementAllowanceMs = 1000;
const noticeText = "Agent Inbox: unread messages are waiting. Use the supplied inspection command to list the messages covered by this notice. Retrieve selected messages and mark read explicitly, or postpone/suppress notifications.";

export async function stepEngine(store, input, options = {}) {
  const runtime = createRuntime(store, input, options);
  const deadlineMs = options.deadlineMs ?? store.context?.deadlineMs ?? 60000;
  if (!Number.isInteger(deadlineMs) || deadlineMs < 100 || deadlineMs > 600000) {
    throw new InboxError("INVALID_INPUT", "An engine step deadline must be between 100 and 600000 milliseconds.");
  }

  const startedAt = runtime.monotonic();

  runtime.stepDeadlineMonotonic = startedAt + deadlineMs;
  runtime.stepStorageDeadline = performanceHooks.performance.now() + deadlineMs;

  const parallelAttempts = await runtime.store.read((state) => Math.max(state.instance.settings.engine.parallelAttempts, state.instance.settings.delivery?.parallelAttempts ?? 0));
  const maxAttempts = input.maxAttempts ?? 1;

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > parallelAttempts) {
    throw new InboxError("INVALID_INPUT", "maxAttempts must be between one and the instance concurrency limit.");
  }

  await acquireOwnership(runtime);
  const heartbeatTimer = startHeartbeat(runtime);
  let budgetStopped = false;

  try {
    await reconcileEngine(runtime);

    while (runtime.attemptsStarted < maxAttempts && !runtime.stopping) {
      const remainingBudgetMs = deadlineMs - (runtime.monotonic() - startedAt);
      const preferOutgoing = await runtime.store.read((state) => state.engineLastWorkKind !== "outgoing");
      let outgoing = preferOutgoing;
      let admission = outgoing ? await admitOutgoingAttempt(runtime, remainingBudgetMs, requireOwnership) : await admitAttempt(runtime, remainingBudgetMs);

      if (admission.budgetStopped) budgetStopped = true;

      if (!admission.attempt) {
        outgoing = !outgoing;
        admission = outgoing ? await admitOutgoingAttempt(runtime, remainingBudgetMs, requireOwnership) : await admitAttempt(runtime, remainingBudgetMs);
      }

      if (admission.budgetStopped) budgetStopped = true;
      if (!admission.attempt) break;

      if (outgoing) startOutgoingAttempt(runtime, admission.attempt);
      else startAttempt(runtime, admission.attempt);
    }

    await awaitActiveAttempts(runtime);

    if (runtime.failure) throw runtime.failure;

    const release = await releaseOwnership(runtime);
    const stoppedReason = budgetStopped
      ? "budget"
      : runtime.attemptsStarted >= maxAttempts ? "attemptLimit"
        : release.evaluation.nextEvaluationAt ? "waiting" : "idle";

    return {
      reconciled: true,
      attemptsStarted: runtime.attemptsStarted,
      attemptsSettled: runtime.attemptsSettled,
      outgoingAttemptsStarted: runtime.outgoingAttemptsStarted,
      outgoingAttemptsSettled: runtime.outgoingAttemptsSettled,
      uncertainAttemptIds: [...runtime.uncertainAttemptIds],
      remainingDue: release.evaluation.remainingDue,
      nextEvaluationAt: release.evaluation.nextEvaluationAt,
      stoppedReason,
      engineObservation: release.engineObservation,
    };
  } catch (error) {
    runtime.failure = buildEngineFailure(runtime, error);
    runtime.stopping = true;

    for (const active of [...runtime.active.values(), ...runtime.activeOutgoing.values()]) active.controller.abort();

    await awaitActiveAttempts(runtime);
    throw runtime.failure;
  } finally {
    clearInterval(heartbeatTimer);
    await runtime.renewal?.catch(() => {});

    if (!runtime.released && !runtime.failure) await releaseOwnership(runtime);
  }
}

export async function runEngine(store, input, options = {}) {
  const runtime = createRuntime(store, input, options);

  let started;

  try {
    started = await acquireOwnership(runtime, { observeStartup: true });
  } catch (error) {
    throw buildEngineFailure(runtime, error, "acquisition");
  }

  runtime.workOptions = { engineWork: true };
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
  if (!store.context?.instanceManifestFilePath || !path.isAbsolute(store.context.instanceManifestFilePath)) {
    throw new InboxError("CONFIG_INVALID", "The engine needs a verified absolute instance manifest path.");
  }

  const now = typeof options.clock === "function"
    ? options.clock
    : options.clock?.now ?? Date.now;

  const monotonic = options.clock?.monotonic ?? (() => performanceHooks.performance.now());

  const runtime = {
    store,
    input,
    options,
    now,
    monotonic,
    random: options.random ?? Math.random,
    deliver: options.deliver ?? executeDeliveryAction,
    handlers: getRegistrations(options.handlers),
    credentialProviders: getRegistrations(options.credentialProviders),
    ownerId: crypto.randomUUID(),
    ownerEpoch: null,
    active: new Map(),
    activeOutgoing: new Map(),
    outgoingAttemptsStarted: 0,
    outgoingAttemptsSettled: 0,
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

  runtime.storage = store;
  runtime.leaseUntil = null;
  runtime.renewal = null;
  runtime.store = {
    ...store,
    read(callback, budget = {}) {
      return executeStorageOperation(runtime, "read", callback, budget);
    },
    transact(callback, budget = {}) {
      return executeStorageOperation(runtime, "transact", callback, budget);
    },
  };

  return runtime;
}

function getRegistrations(registrations = {}) {
  if (!registrations || typeof registrations !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(registrations))) {
    throw new InboxError("INVALID_INPUT", "Engine registrations must be a record of named functions.");
  }

  const registered = new Map(Object.entries(registrations));

  for (const [name, callback] of registered) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) || typeof callback !== "function") {
      throw new InboxError("INVALID_INPUT", "Engine registrations require valid identifiers and functions.");
    }
  }

  return registered;
}

function canInspect(executableFilePath) {
  if (!executableFilePath) return false;

  try {
    if (!fs.statSync(executableFilePath).isFile()) return false;

    fs.accessSync(executableFilePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getMissingCapability(runtime, route, inspectionAvailable) {
  if (!route?.enabled) return null;

  const action = route.action;

  if (action?.kind === "command" && !(inspectionAvailable ?? canInspect(runtime.input.inspectionExecutableFilePath))) return "missingInspectionExecutable";

  const needsHandler = action?.kind === "handler" && !runtime.handlers.has(action.name);
  const needsProvider = action?.kind === "http" && action.credentialRef && !runtime.credentialProviders.has(action.credentialRef);

  if (needsHandler || needsProvider) {
    // A broken binding needs repair even when this owner lacks its capability.
    try {
      validateDeliveryAction(action);
    } catch {
      return null;
    }

    return needsHandler ? "missingHandler" : "missingCredentialProvider";
  }

  return null;
}

function getSkippedRoutes(runtime, state, inspectionAvailable = canInspect(runtime.input.inspectionExecutableFilePath)) {
  const skippedRoutes = [];

  for (const route of Object.values(state.routes)) {
    const reason = getMissingCapability(runtime, route, inspectionAvailable);

    if (reason) skippedRoutes.push({ inboxId: route.inboxId, routeRevision: route.revision, reason });
  }

  return skippedRoutes;
}

async function acquireOwnership(runtime, { observeStartup = false } = {}) {
  const ownership = await runtime.store.transact((state) => {
    const now = runtime.now();
    const engine = state.engine;

    if (engine.ownerId && engine.leaseUntil && Date.parse(engine.leaseUntil) > now) {
      throw new InboxError("ENGINE_BUSY", "Another engine holds the instance lease.", {
        ...buildOwnershipDetails(state, runtime, "activeCompetingOwner", "acquisition", now),
        engineObservation: getEngineStatus(state, now),
      }, true);
    }

    const hasUnsettledClaims = Object.values(state.sends).some((record) => record.recipients?.some((recipient) => recipient.attemptId));

    if (engine.ownerId || hasUnsettledClaims) recoverAbandonedOwnership(state, runtime, now);

    // An older writer may have reconciled without updating the recorded epoch.
    if (engine.reconciliationTrackingEpoch !== engine.ownerEpoch) engine.lastReconciliationOwnerEpoch = null;

    engine.ownerEpoch = (BigInt(engine.ownerEpoch ?? "0") + 1n).toString();
    engine.reconciliationTrackingEpoch = engine.ownerEpoch;
    engine.ownerId = runtime.ownerId;
    engine.status = "running";
    engine.leaseUntil = new Date(now + leaseDurationMs).toISOString();
    engine.lastHeartbeatAt = new Date(now).toISOString();
    engine.inspectionExecutableFilePath = runtime.input.inspectionExecutableFilePath ?? null;
    engine.skippedRoutes = getSkippedRoutes(runtime, state);

    return {
      ownerEpoch: engine.ownerEpoch,
      leaseUntil: Date.parse(engine.leaseUntil),
      started: observeStartup ? getEngineStatus(state, now) : null,
    };
  });

  runtime.ownerEpoch = ownership.ownerEpoch;
  runtime.leaseUntil = ownership.leaseUntil;

  return ownership.started;
}

function recoverAbandonedOwnership(state, runtime, now) {
  if (state.instance.recoveryBlocked) return;

  recoverOutgoingClaims(state, runtime, now);

  for (const route of Object.values(state.routes)) {
    const schedule = getEffectiveSchedule(state, route);

    route.recoveryNotBefore = new Date(Math.max(
      route.recoveryNotBefore ? Date.parse(route.recoveryNotBefore) : 0,
      now + schedule.minimumIntervalMs,
    )).toISOString();
  }

  for (const attempt of Object.values(state.attempts)) {
    if (attempt.outcome !== null) continue;

    attempt.outcome = "uncertain";
    attempt.code = "OWNER_ABANDONED";
    attempt.diagnostic = "The previous engine lost ownership before recording an outcome. External effects may have occurred.";
    attempt.settledAt = new Date(now).toISOString();

    applyAttemptOutcome(state, attempt, runtime, now);
  }

  pruneAttempts(state);
}

function startHeartbeat(runtime) {
  return setInterval(() => {
    if (runtime.released || runtime.failure) return;

    renewOwnership(runtime).catch((error) => {
      runtime.failure = buildEngineFailure(runtime, error);
      runtime.stopping = true;

      for (const active of [...runtime.active.values(), ...runtime.activeOutgoing.values()]) active.controller.abort();

      runtime.wake?.();
    });
  }, heartbeatIntervalMs);
}

async function executeStorageOperation(runtime, method, callback, budget = {}, renewing = false) {
  const deadlineAtMonotonic = Math.min(budget.deadlineAtMonotonic ?? Infinity, runtime.stepStorageDeadline ?? Infinity, performanceHooks.performance.now() + 30000);

  while (true) {
    // A real event-loop turn lets timers, receipts, and other attempts run before more synchronous storage work.
    await new Promise((resolve) => setImmediate(resolve));

    if (!renewing && runtime.ownerEpoch !== null && !runtime.released && runtime.leaseUntil > runtime.now()
      && (runtime.renewal || runtime.leaseUntil - runtime.now() <= leaseDurationMs - heartbeatIntervalMs)) {
      await renewOwnership(runtime);
    }

    const leaseRemainingMs = runtime.leaseUntil === null || runtime.released ? Infinity : runtime.leaseUntil - runtime.now();
    const storageDeadline = Math.min(deadlineAtMonotonic, performanceHooks.performance.now() + Math.max(100, leaseRemainingMs));

    try {
      return runtime.storage[method](callback, { ...budget, deadlineAtMonotonic: storageDeadline, busyTimeoutMs: 100, maxSnapshotAttempts: 1 });
    } catch (error) {
      const sqliteCode = error.details?.sqliteCode;
      const isSnapshotConflict = method === "transact" && error.retryable === true
        && error.details?.storageCode === "SNAPSHOT_CHANGED" && sqliteCode == null;
      const isRetryableContention = error.code === "STORAGE_UNAVAILABLE" && error.outcome === "noEffect"
        && (isSnapshotConflict || (typeof sqliteCode === "number" && [5, 6].includes(sqliteCode & 255)));

      if (!isRetryableContention || performanceHooks.performance.now() >= deadlineAtMonotonic
        || (runtime.leaseUntil !== null && !runtime.released && runtime.leaseUntil <= runtime.now())) throw error;

      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

function renewOwnership(runtime) {
  if (runtime.renewal) return runtime.renewal;
  if (runtime.released || runtime.failure) return Promise.resolve();

  runtime.renewal = executeStorageOperation(runtime, "transact", (state) => {
    if (runtime.released) return null;

    requireOwnership(state, runtime, "heartbeat");

    const now = runtime.now();
    const monotonic = runtime.monotonic();
    const wallElapsed = now - runtime.lastClockObservation.wall;
    const monotonicElapsed = monotonic - runtime.lastClockObservation.monotonic;

    if (Math.abs(wallElapsed - monotonicElapsed) > 1000) {
      state.engine.clockAnomalyCount = (state.engine.clockAnomalyCount ?? 0) + 1;
      state.engine.lastClockAnomalyAt = new Date(now).toISOString();
    }

    state.engine.lastHeartbeatAt = new Date(now).toISOString();
    state.engine.leaseUntil = new Date(now + leaseDurationMs).toISOString();
    return { leaseUntil: now + leaseDurationMs, lastClockObservation: { wall: now, monotonic } };
  }, { metadataOnly: true, engineMaintenance: true }, true).then((ownership) => {
    if (ownership) Object.assign(runtime, ownership);
  }).finally(() => { runtime.renewal = null; });

  return runtime.renewal;
}

async function executeEngineLoop(runtime) {
  const heartbeatTimer = startHeartbeat(runtime);
  let watcher;
  let lastReconciliationMonotonic = -Infinity;
  let reconciledSettingsRevision;
  let evaluation;
  let eventTimer;
  let eventPending = false;

  try {
    if (runtime.store.changeSignalFilePath) {
      const signalFileName = path.basename(runtime.store.changeSignalFilePath);

      watcher = fs.watch(path.dirname(runtime.store.changeSignalFilePath), (_eventType, fileName) => {
        if (fileName?.toString() !== signalFileName || eventTimer || runtime.stopping) return;

        try {
          const eventTargetMs = runtime.eventTargetMs ?? 100;

          eventTimer = setTimeout(() => {
            eventTimer = null;
            eventPending = true;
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
      eventPending = false;
      const snapshot = await runtime.store.read((state, workVersion) => ({
        settings: state.instance.settings, settingsRevision: state.instance.revision, workVersion,
      }), { metadataOnly: true, trackChanges: true });

      const settings = snapshot.settings;
      const reconcileIntervalMs = settings.schedule.reconcileIntervalMs;
      runtime.eventTargetMs = settings.schedule.eventTargetMs;

      // Settings can change and change back between pruning and evaluation.
      // A settlement in between may have retained more attempts.
      const idle = reconciledSettingsRevision === snapshot.settingsRevision
        && canReuseEvaluation(runtime, snapshot, evaluation);

      if (runtime.monotonic() - lastReconciliationMonotonic >= reconcileIntervalMs) {
        if (idle) await reconcileEngine(runtime, { metadataOnly: true });
        else reconciledSettingsRevision = await reconcileEngine(runtime);

        lastReconciliationMonotonic = runtime.monotonic();

        // A writer can commit between the settings read and the idle timestamp
        // update. Check again before sleeping through another interval.
        if (idle) {
          const version = await runtime.store.read((_state, workVersion) => workVersion, { metadataOnly: true, trackChanges: true });

          if (version !== snapshot.workVersion) continue;
        }
      }

      const parallelAttempts = settings.engine.parallelAttempts;
      const outgoingParallelAttempts = settings.delivery?.parallelAttempts ?? 0;

      if (!idle) {
        for (let admissionCount = 0; admissionCount < outgoingParallelAttempts && !runtime.stopping && runtime.activeOutgoing.size < outgoingParallelAttempts; admissionCount += 1) {
          const admission = await admitOutgoingAttempt(runtime, Infinity, requireOwnership);

          if (!admission.attempt) break;

          startOutgoingAttempt(runtime, admission.attempt);
        }

        for (let admissionCount = 0; admissionCount < parallelAttempts && !runtime.stopping && runtime.active.size < parallelAttempts; admissionCount += 1) {
          const admission = await admitAttempt(runtime, Infinity);

          if (!admission.attempt) break;

          startAttempt(runtime, admission.attempt);
        }

        if (runtime.failure) throw runtime.failure;
        if (runtime.stopping) break;

        evaluation = await runtime.store.read((state, workVersion) => (
          getInstanceEvaluation(state, runtime.now(), runtime, workVersion)
        ), { ...runtime.workOptions, trackChanges: true });
      }

      if (runtime.failure) throw runtime.failure;
      if (runtime.stopping) break;

      // Status must also follow route edits while every worker slot is occupied.
      if (evaluation.capabilitiesChanged) {
        await runtime.store.transact((state) => {
          requireOwnership(state, runtime, "notificationCapabilities");
          state.engine.skippedRoutes = getSkippedRoutes(runtime, state);
        }, runtime.workOptions);

        if (runtime.stopping) break;
      }

      // A signal can arrive while the loop is awaiting a storage operation.
      if (eventPending) continue;

      const untilReconciliationMs = reconcileIntervalMs - (runtime.monotonic() - lastReconciliationMonotonic);
      const untilNotificationMs = runtime.active.size < parallelAttempts && evaluation.notificationEvaluationAt
        ? Date.parse(evaluation.notificationEvaluationAt) - runtime.now() : Infinity;
      const untilOutgoingMs = runtime.activeOutgoing.size < outgoingParallelAttempts && evaluation.outgoingEvaluationAt
        ? Date.parse(evaluation.outgoingEvaluationAt) - runtime.now() : Infinity;
      const untilEvaluationMs = Math.min(untilNotificationMs, untilOutgoingMs);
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

    await awaitActiveAttempts(runtime);

    if (runtime.failure) throw runtime.failure;

    const release = await releaseOwnership(runtime);

    return {
      event: "stopped",
      engineObservation: release.engineObservation,
      reason: runtime.stopReason,
      uncertainAttemptIds: [...runtime.uncertainAttemptIds],
    };
  } catch (error) {
    runtime.failure = buildEngineFailure(runtime, error);
    runtime.stopping = true;

    for (const active of [...runtime.active.values(), ...runtime.activeOutgoing.values()]) active.controller.abort();

    await awaitActiveAttempts(runtime);
    throw runtime.failure;
  } finally {
    clearInterval(heartbeatTimer);
    await runtime.renewal?.catch(() => {});
    clearTimeout(eventTimer);
    watcher?.close();
  }
}

function canReuseEvaluation(runtime, snapshot, evaluation) {
  if (!snapshot.workVersion || evaluation?.workVersion !== snapshot.workVersion) return false;
  if (runtime.active.size || runtime.activeOutgoing.size || evaluation.capabilitiesChanged) return false;

  const now = runtime.now();

  if (now < evaluation.evaluatedAt || (evaluation.nextEvaluationAt && now >= Date.parse(evaluation.nextEvaluationAt))) return false;

  return evaluation.inspectionAvailable === canInspect(runtime.input.inspectionExecutableFilePath);
}

async function reconcileEngine(runtime, { metadataOnly = false } = {}) {
  return runtime.store.transact((state) => {
    requireOwnership(state, runtime, "reconciliation");
    state.engine.lastReconciliationAt = new Date(runtime.now()).toISOString();
    state.engine.lastReconciliationOwnerEpoch = runtime.ownerEpoch;

    if (!metadataOnly) pruneAttempts(state);

    return state.instance.revision;
  }, { ...runtime.workOptions, metadataOnly, engineMaintenance: metadataOnly });
}

async function admitAttempt(runtime, remainingBudgetMs) {
  const candidates = await runtime.store.read((state) => {
    const inspectionAvailable = canInspect(runtime.input.inspectionExecutableFilePath);
    const candidates = [];

    for (const inboxId of getFairRoutes(state)) {
      const route = state.routes[inboxId];

      if (getMissingCapability(runtime, route, inspectionAvailable)) continue;

      const evaluation = getRouteEvaluation(state, inboxId, runtime.now());
      const admissionMonotonic = runtime.admissionMonotonicByInboxId.get(inboxId);

      if (!evaluation.admissible && !evaluation.readinessCheckDue) continue;
      if (admissionMonotonic && runtime.monotonic() < admissionMonotonic.notBefore) continue;

      candidates.push({ inboxId, schedule: getEffectiveSchedule(state, route) });
    }

    return candidates;
  }, runtime.workOptions);

  let budgetStopped = false;

  for (const candidate of candidates) {
    const inboxId = candidate.inboxId;

    if (candidate.schedule.actionDeadlineMs + settlementAllowanceMs > remainingBudgetMs) {
      budgetStopped = true;
      continue;
    }

    const admittedAttempt = await runtime.store.transact((state) => {
      if (runtime.stopping || runtime.failure) return null;

      requireOwnership(state, runtime, "notificationAdmission");

      const now = runtime.now();
      const route = state.routes[inboxId];

      // The route or the inspection executable may have changed since selection.
      if (getMissingCapability(runtime, route)) {
        state.engine.skippedRoutes = getSkippedRoutes(runtime, state);
        return null;
      }

      const evaluation = getRouteEvaluation(state, inboxId, now);
      const schedule = getEffectiveSchedule(state, route);

      if (!evaluation.admissible) {
        if (evaluation.readinessCheckDue) route.readiness = null;
        return null;
      }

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
      const invocationDeadlineMonotonic = runtime.monotonic() + schedule.actionDeadlineMs;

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
          originInstanceId: item.metadata.originInstanceId ?? state.instance.instanceId,
          position: item.metadata.position,
          generation: item.generation,
          controlRevision: item.controlRevision,
          inboxControlRevision: inbox.controlRevision,
        })),
      };

      if (route.includeEffectId) {
        attempt.effectId = getEffectId(state, route, attempt);
        route.effectSource = { attemptId, recoveryGeneration: state.instance.recoveryGeneration };
      }

      state.attempts[attemptId] = attempt;
      route.readiness = null;
      route.progress.activeAttemptId = attemptId;
      route.holdCandidateAttemptId = route.uncertainOutcomePolicy === "hold" ? attemptId : null;
      route.progress.lastAdmissionAt = admittedAt;
      route.admissionNotBefore = new Date(now + schedule.minimumIntervalMs).toISOString();
      state.engineCursor = inbox.registrationPosition;
      state.engineLastWorkKind = "notification";

      const notice = buildNotice(state, runtime, attempt);
      const noticeTooLarge = Buffer.byteLength(JSON.stringify(notice)) > state.instance.settings.engine.noticeBytesMax;

      return {
        attemptId,
        inboxId,
        action: structuredClone(route.action),
        notice,
        actionDeadlineMs: schedule.actionDeadlineMs,
        invocationDeadlineMonotonic,
        minimumIntervalMs: schedule.minimumIntervalMs,
        outputBytesMax: state.instance.settings.engine.outputBytesMax,
        noticeTooLarge,
      };
    }, runtime.workOptions);

    if (!admittedAttempt) continue;

    runtime.admissionMonotonicByInboxId.set(inboxId, {
      notBefore: runtime.monotonic() + admittedAttempt.minimumIntervalMs,
    });
    return { attempt: admittedAttempt, budgetStopped };
  }

  return { attempt: null, budgetStopped };
}

function getEffectId(state, route, attempt) {
  if (!route.effectSource || route.effectSource.recoveryGeneration !== state.instance.recoveryGeneration) return crypto.randomUUID();

  // Only the immediately preceding admission can continue the same batch.
  const previousAttempt = state.attempts[route.effectSource.attemptId];

  if (!previousAttempt?.effectId || BigInt(previousAttempt.position) + 1n !== BigInt(attempt.position)) return crypto.randomUUID();
  if (!["uncertain", "temporaryFailure", "busy", "blocked", "canceledBeforeInvocation"].includes(previousAttempt.outcome)) return crypto.randomUUID();
  if (!util.isDeepStrictEqual(previousAttempt.coverage, attempt.coverage)) return crypto.randomUUID();

  return previousAttempt.effectId;
}

function buildNotice(state, runtime, attempt) {
  const notice = {
    version: 1,
    noticeId: attempt.attemptId,
    ...(attempt.effectId && { effectId: attempt.effectId }),
    instanceId: state.instance.instanceId,
    inboxId: attempt.inboxId,
    createdAt: attempt.admittedAt,
    deadlineAt: attempt.deadlineAt,
    eligibleCount: attempt.coveredCount,
    focusBypass: state.inboxes[attempt.inboxId].focus.enabled,
    text: "Unread messages are waiting. Use the instance, inbox, and notice IDs to inspect the covered messages. Mark read explicitly.",
  };

  if (state.routes[attempt.inboxId].action?.kind !== "command") return notice;

  return {
    ...notice,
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

  const disposition = await runtime.store.read((state) => {
    requireOwnership(state, runtime, "notificationInvocation");

    const attempt = state.attempts[admittedAttempt.attemptId];
    const route = state.routes[admittedAttempt.inboxId];

    return {
      recoveryBlocked: Boolean(state.instance.recoveryBlocked),
      current: Boolean(attempt && route?.enabled && route.revision === attempt.routeRevision && route.progress.activeAttemptId === attempt.attemptId),
    };
  }, runtime.workOptions);

  if (disposition.recoveryBlocked) {
    return {
      outcome: "canceledBeforeInvocation", code: "RECOVERY_BLOCKED",
      diagnostic: "The restored instance requires explicit reconciliation before dispatch.", diagnosticTruncated: false,
    };
  }

  if (!disposition.current) {
    return {
      outcome: "canceledBeforeInvocation", code: "ACTION_CANCELED",
      diagnostic: "The route changed before invocation.", diagnosticTruncated: false,
    };
  }

  if (admittedAttempt.noticeTooLarge) {
    return {
      outcome: "blocked", code: "NOTICE_TOO_LARGE",
      diagnostic: "The configured inspection cue exceeds the notice payload limit.", diagnosticTruncated: false,
    };
  }

  if (!["command", "http"].includes(admittedAttempt.action?.kind)) {
    try {
      validateDeliveryAction(admittedAttempt.action);
    } catch {
      return {
        outcome: "blocked", code: "CONFIG_INVALID",
        diagnostic: "The stored notification action requires repair.", diagnosticTruncated: false,
      };
    }
  }

  runtime.options.fault?.("beforeInvocation", admittedAttempt);

  const invocationDeadlineMonotonic = Math.min(admittedAttempt.invocationDeadlineMonotonic, runtime.stepDeadlineMonotonic ?? Infinity);
  const deadlineMs = invocationDeadlineMonotonic - runtime.monotonic();
  const canceledBeforeInvocation = {
    outcome: "canceledBeforeInvocation", code: "ACTION_DEADLINE_EXCEEDED",
    diagnostic: "The admission deadline elapsed before invocation. The action was not invoked.", diagnosticTruncated: false,
  };

  if (deadlineMs <= 0) return canceledBeforeInvocation;

  let deadlineTimer;
  let transmissionStarted = false;

  function expireAction() {
    controller.abort();

    if (admittedAttempt.action?.kind === "http" && !transmissionStarted) {
      return {
        outcome: "temporaryFailure", code: "ACTION_TIMEOUT",
        diagnostic: "The deadline elapsed before sending the request.", diagnosticTruncated: false,
      };
    }

    return {
      outcome: "uncertain", code: "ACTION_TIMEOUT",
      diagnostic: "The action exceeded its invocation deadline. External effects may have occurred.", diagnosticTruncated: false,
    };
  }

  try {
    const delivery = Promise.resolve().then(() => {
      const remainingDeadlineMs = invocationDeadlineMonotonic - runtime.monotonic();

      if (remainingDeadlineMs <= 0) return canceledBeforeInvocation;

      return runtime.deliver(admittedAttempt.action, admittedAttempt.notice, {
        deadlineMs: remainingDeadlineMs,
        outputBytesMax: admittedAttempt.outputBytesMax,
        handler: runtime.handlers.get(admittedAttempt.action?.name),
        credentialProvider: runtime.credentialProviders.get(admittedAttempt.action?.credentialRef),
        onTransmission() { transmissionStarted = true; },
        signal: controller.signal,
      });
    }).catch(() => ({
      outcome: "uncertain", code: "DELIVERY_RESULT_LOST",
      diagnostic: "Delivery failed without a reliable result. External effects may have occurred.", diagnosticTruncated: false,
    }));

    const deadline = new Promise((resolve) => {
      deadlineTimer = setTimeout(() => resolve(expireAction()), Math.ceil(deadlineMs));
    });

    const observation = await Promise.race([delivery, deadline]);

    // Synchronous work can run past the deadline before the timer gets a turn.
    if (observation !== canceledBeforeInvocation && runtime.monotonic() >= invocationDeadlineMonotonic) return expireAction();

    runtime.options.fault?.("afterInvocation", admittedAttempt);

    if (!observation || !["submitted", "temporaryFailure", "busy", "uncertain", "blocked", "canceledBeforeInvocation"].includes(observation.outcome)) {
      return { outcome: "uncertain", code: "DELIVERY_RESULT_INVALID", diagnostic: "The delivery callback returned no valid outcome.", diagnosticTruncated: false };
    }

    return observation;
  } finally {
    clearTimeout(deadlineTimer);
  }
}

async function settleAttempt(runtime, admittedAttempt, observation) {
  await runtime.store.transact((state) => {
    requireOwnership(state, runtime, "notificationSettlement");

    const attempt = state.attempts[admittedAttempt.attemptId];

    if (!attempt || attempt.outcome !== null || attempt.ownerEpoch !== runtime.ownerEpoch) {
      throw new InboxError("ENGINE_BUSY", "The attempt is no longer owned by this engine.", {
        reason: "attemptChanged", phase: "notificationSettlement", attemptId: admittedAttempt.attemptId,
        observedAt: new Date(runtime.now()).toISOString(),
      });
    }

    const now = runtime.now();

    attempt.settledAt = new Date(now).toISOString();
    attempt.outcome = observation.outcome;
    attempt.code = typeof observation.code === "string" ? observation.code.slice(0, 128) : null;
    attempt.diagnostic = typeof observation.diagnostic === "string" ? observation.diagnostic.slice(0, 2048) : null;
    attempt.diagnosticTruncated = Boolean(observation.diagnosticTruncated || observation.diagnostic?.length > 2048);

    applyAttemptOutcome(state, attempt, runtime, now);
    pruneAttempts(state);
  }, runtime.workOptions);

  runtime.attemptsSettled += 1;
  runtime.options.fault?.("afterResultCommit", admittedAttempt);
}

function applyAttemptOutcome(state, attempt, runtime, now) {
  const route = state.routes[attempt.inboxId];

  if (route?.progress.activeAttemptId !== attempt.attemptId) {
    attempt.staleResult = true;
    return;
  }

  attempt.staleResult = route.revision !== attempt.routeRevision;

  // Pausing changes the route revision but keeps the active action's hold policy.
  const holdOnUncertainty = attempt.staleResult
    ? route.holdCandidateAttemptId === attempt.attemptId
    : route.uncertainOutcomePolicy === "hold";

  route.progress.activeAttemptId = null;
  route.holdCandidateAttemptId = null;

  if (attempt.outcome === "uncertain" && holdOnUncertainty) {
    route.uncertainHold = {
      attemptId: attempt.attemptId,
      routeRevision: attempt.routeRevision,
      since: attempt.settledAt,
      code: attempt.code ?? "ACTION_UNCERTAIN",
    };
  }

  if (attempt.staleResult) return;

  if (attempt.outcome === "submitted") {
    route.progress.consecutiveFailures = 0;
    route.progress.retryNotBefore = null;
    advanceCoveredItems(state, route, attempt, runtime, now);
    return;
  }

  if (attempt.outcome === "busy" || attempt.outcome === "temporaryFailure" || attempt.outcome === "uncertain") {
    applyRouteFailure(state, route, runtime, now);

    if (attempt.outcome === "busy") {
      route.readiness = { attemptId: attempt.attemptId, routeRevision: attempt.routeRevision, signaledAt: null };
    }

    return;
  }

  if (attempt.outcome !== "blocked") return;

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

function advanceCoveredItems(state, route, attempt, runtime, now) {
  const schedule = getEffectiveSchedule(state, route);
  const inbox = state.inboxes[attempt.inboxId];

  for (const coveredItem of attempt.coverage) {
    const item = state.messages[attempt.inboxId]?.[getMessageKey(state, coveredItem.originInstanceId ?? state.instance.instanceId, coveredItem.messageId)];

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
  if (state.instance.recoveryBlocked) return;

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

function getInstanceEvaluation(state, now, runtime, workVersion) {
  let remainingDue = false;
  let nextEvaluationAt = null;

  const inspectionAvailable = canInspect(runtime.input.inspectionExecutableFilePath);
  const skippedRoutes = getSkippedRoutes(runtime, state, inspectionAvailable);
  const skippedInboxIds = new Set(skippedRoutes.map((route) => route.inboxId));

  for (const inbox of Object.values(state.inboxes)) {
    const evaluation = getRouteEvaluation(state, inbox.inboxId, now);

    if (evaluation.counts.due > 0) remainingDue = true;
    if (skippedInboxIds.has(inbox.inboxId)) continue;

    const admissionMonotonic = runtime?.admissionMonotonicByInboxId.get(inbox.inboxId);
    const monotonicDelayMs = admissionMonotonic ? Math.max(0, admissionMonotonic.notBefore - runtime.monotonic()) : 0;
    const routeEvaluationAt = evaluation.nextEvaluationAt
      ? new Date(Math.max(Date.parse(evaluation.nextEvaluationAt), now + monotonicDelayMs)).toISOString() : null;

    // A monotonic pacing floor projected onto wall time can move after a clock adjustment.
    if (routeEvaluationAt !== evaluation.nextEvaluationAt) workVersion = undefined;

    if (routeEvaluationAt && (!nextEvaluationAt || routeEvaluationAt < nextEvaluationAt)) {
      nextEvaluationAt = routeEvaluationAt;
    }
  }

  const notificationEvaluationAt = nextEvaluationAt;
  const outgoingEvaluation = getOutgoingEvaluation(state, now);

  if (outgoingEvaluation.nextEvaluationAt && (!nextEvaluationAt || outgoingEvaluation.nextEvaluationAt < nextEvaluationAt)) {
    nextEvaluationAt = outgoingEvaluation.nextEvaluationAt;
  }

  return {
    workVersion,
    evaluatedAt: now,
    inspectionAvailable,
    capabilitiesChanged: !util.isDeepStrictEqual(skippedRoutes, state.engine.skippedRoutes),
    remainingDue: remainingDue || outgoingEvaluation.remainingDue,
    nextEvaluationAt,
    notificationEvaluationAt,
    outgoingEvaluationAt: outgoingEvaluation.nextEvaluationAt,
  };
}

function requireOwnership(state, runtime, phase = "ownershipCheck") {
  const now = runtime.now();
  const engine = state.engine;
  let reason;

  if (!engine.ownerId) reason = "missingLease";
  else if (engine.ownerId !== runtime.ownerId || engine.ownerEpoch !== runtime.ownerEpoch) reason = "ownershipChanged";
  else if (!engine.leaseUntil || !Number.isFinite(Date.parse(engine.leaseUntil))) reason = "missingLease";
  else if (Date.parse(engine.leaseUntil) <= now) reason = "ownLeaseExpired";

  if (reason) {
    throw new InboxError("ENGINE_BUSY", "The engine no longer holds a valid ownership lease.", buildOwnershipDetails(state, runtime, reason, phase, now), true);
  }
}

function buildOwnershipDetails(state, runtime, reason, phase, now) {
  return {
    reason,
    phase,
    observedAt: new Date(now).toISOString(),
    expectedOwnerId: runtime.ownerId,
    expectedOwnerEpoch: runtime.ownerEpoch,
    observedOwnerId: state.engine.ownerId ?? null,
    observedOwnerEpoch: state.engine.ownerEpoch ?? null,
    observedLeaseUntil: state.engine.leaseUntil ?? null,
  };
}

async function releaseOwnership(runtime) {
  const release = await runtime.store.transact((state) => {
    requireOwnership(state, runtime, "release");
    const now = runtime.now();

    state.engine.skippedRoutes = getSkippedRoutes(runtime, state);
    state.engine.ownerId = null;
    state.engine.leaseUntil = null;
    state.engine.status = "stopped";

    // Keep the observation and step evaluation tied to this owner on immediate takeover.
    return {
      engineObservation: getEngineStatus(state, now),
      evaluation: runtime.stepDeadlineMonotonic === undefined ? null : getInstanceEvaluation(state, now, runtime),
    };
  });

  runtime.released = true;
  return release;
}

function buildEngineFailure(runtime, error, startupPhase) {
  const normalizedError = getError(error);
  const acquisitionOutcome = runtime.ownerEpoch !== null
    ? "committed"
    : normalizedError.outcome === "noEffect" ? "notCommitted" : "unknown";

  return new InboxError(normalizedError.code, normalizedError.message, {
    ...normalizedError.details,
    ...(startupPhase ? { startupPhase } : {}),
    acquisitionOutcome,
    expectedOwnerId: runtime.ownerId,
    expectedOwnerEpoch: runtime.ownerEpoch,
    statusOperation: "getEngineStatus",
    attemptIds: [...new Set([...runtime.active.keys(), ...runtime.activeOutgoing.keys(), ...runtime.uncertainAttemptIds])],
    causeCode: normalizedError.code,
  }, normalizedError.retryable, acquisitionOutcome === "committed" || runtime.attemptsStarted > 0 ? "unknown" : normalizedError.outcome);
}

function startOutgoingAttempt(runtime, attempt) {
  const controller = new AbortController();

  runtime.attemptsStarted += 1;
  runtime.outgoingAttemptsStarted += 1;

  let deadlineTimer;
  const invocation = invokeOutgoingAttempt(runtime, attempt, controller, requireOwnership);
  const deadlineMs = Math.max(0, Math.min(attempt.invocationDeadlineMonotonic, runtime.stepDeadlineMonotonic ?? Infinity) - runtime.monotonic());
  const deadline = new Promise((resolve) => {
    deadlineTimer = setTimeout(() => {
      controller.abort();
      resolve({ kind: "unknown", code: "TRANSPORT_TIMEOUT", diagnostic: "The outgoing invocation exceeded its deadline. Acceptance may have committed." });
    }, deadlineMs);
  });
  const completion = Promise.race([invocation, deadline])
    .then(async (observation) => {
      await settleOutgoingAttempt(runtime, attempt, observation, requireOwnership);
      runtime.attemptsSettled += 1;
      runtime.outgoingAttemptsSettled += 1;
    })
    .catch((error) => {
      runtime.failure = buildEngineFailure(runtime, error);
      runtime.uncertainAttemptIds.add(attempt.attemptId);
      runtime.stopping = true;
    })
    .finally(() => {
      clearTimeout(deadlineTimer);
      runtime.activeOutgoing.delete(attempt.attemptId);
      runtime.wake?.();
    });

  runtime.activeOutgoing.set(attempt.attemptId, { controller, completion });
}

async function awaitActiveAttempts(runtime) {
  await Promise.all([...runtime.active.values(), ...runtime.activeOutgoing.values()].map((active) => active.completion));
}
