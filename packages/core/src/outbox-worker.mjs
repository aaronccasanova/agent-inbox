import * as crypto from "node:crypto";

import { AgentMailError } from "./errors.mjs";
import { acceptIncomingMessage, getIncomingReceipt, getOutboxEnvelope } from "./outbox.mjs";
import { deliverRemoteMessage, requestRemoteReceipt, validateIncomingReceipt } from "./transport.mjs";

export function recoverOutboxClaims(state, runtime, now) {
  for (const record of Object.values(state.sends)) {
    for (const recipient of record.recipients) {
      if (recipient.status !== "unresolved" || !recipient.attemptId) continue;

      clearClaim(recipient);
      recipient.evidence = "unknown";
      recipient.code = "OWNER_ABANDONED";
      recipient.lastError = { code: "OWNER_ABANDONED", message: "The previous worker stopped before persisting a receipt.", observedAt: new Date(now).toISOString() };
      recipient.dispatchState = record.cancelledAt ? "cancelled" : "scheduled";
      scheduleRetry(state, recipient, runtime, now);
      advanceRevision(record);
    }
  }
}

export async function admitOutboxAttempt(runtime, remainingBudgetMs, requireOwnership) {
  let budgetStopped = false;

  const attempt = await runtime.store.transact((state) => {
    if (runtime.stopping || runtime.failure) return null;

    requireOwnership(state, runtime, "outboxAdmission");

    if (state.instance.recoveryBlocked) return null;

    const settings = state.instance.settings.delivery;

    const now = runtime.now();
    const activeCount = Object.values(state.sends).flatMap((record) => record.recipients)
      .filter((recipient) => recipient.attemptId).length;

    if (activeCount >= settings.parallelAttempts) return null;

    const candidates = Object.values(state.sends)
      .sort((first, second) => first.createdAt.localeCompare(second.createdAt) || first.messageId.localeCompare(second.messageId))
      .flatMap((record) => record.recipients.map((recipient) => ({
        record,
        recipient,
        key: `${record.messageId}/${recipient.instanceId}/${recipient.mailboxId}`,
      })));
    const cursorIndex = candidates.findIndex((candidate) => candidate.key === state.outboxCursor);
    const orderedCandidates = [...candidates.slice(cursorIndex + 1), ...candidates.slice(0, cursorIndex + 1)];

    for (const candidate of orderedCandidates) {
      const record = candidate.record;
      const recipient = candidate.recipient;

      if (!isEligible(record, recipient, now)) continue;

      const currentBudgetMs = runtime.stepDeadlineMonotonic === undefined ? remainingBudgetMs : runtime.stepDeadlineMonotonic - runtime.monotonic();

      if (settings.attemptDeadlineMs + 1000 > currentBudgetMs) {
        budgetStopped = true;
        continue;
      }

      const local = recipient.instanceId === state.instance.instanceId;
      const peer = local ? null : state.peers?.[recipient.instanceId];

      if (!recipient.expectedRecoveryGeneration && recipient.attemptCount === 0 && recipient.evidence === "notAccepted") {
        recipient.expectedRecoveryGeneration = local ? state.instance.recoveryGeneration : peer?.recoveryGeneration ?? null;
      }

      const generation = local ? state.instance.recoveryGeneration : peer?.recoveryGeneration;

      if (!generation || !recipient.expectedRecoveryGeneration || generation !== recipient.expectedRecoveryGeneration) {
        recipient.dispatchState = record.cancelledAt ? "cancelled" : "blocked";
        recipient.code = generation ? "DESTINATION_MISMATCH" : "PEER_NOT_CONFIGURED";
        recipient.lastError = { code: recipient.code, message: generation ? "The configured destination generation differs from the committed destination." : "The destination has no configured peer.", observedAt: new Date(now).toISOString() };
        recipient.nextAttemptAt = new Date(now + settings.blockedCheckMs).toISOString();
        advanceRevision(record);
        continue;
      }

      const attemptId = crypto.randomUUID();
      const receiptOnly = Boolean(record.cancelledAt);
      const invocationDeadlineMonotonic = runtime.monotonic() + settings.attemptDeadlineMs;
      const envelope = receiptOnly ? null : getOutboxEnvelope(state, record, recipient);

      const previousEvidence = recipient.evidence;

      recipient.evidence = "unknown";
      recipient.attemptId = attemptId;
      recipient.ownerId = runtime.ownerId;
      recipient.ownerEpoch = runtime.ownerEpoch;
      recipient.deadlineAt = new Date(now + settings.attemptDeadlineMs).toISOString();
      recipient.lastAttemptAt = new Date(now).toISOString();
      recipient.attemptCount += 1;
      recipient.dispatchState = receiptOnly ? "cancelled" : "inFlight";
      state.outboxCursor = candidate.key;
      state.engineLastWorkKind = "outbox";
      advanceRevision(record);

      return {
        attemptId,
        messageId: record.messageId,
        originInstanceId: record.originInstanceId,
        digest: record.digest,
        destination: { instanceId: recipient.instanceId, mailboxId: recipient.mailboxId },
        expectedRecoveryGeneration: recipient.expectedRecoveryGeneration,
        previousEvidence,
        receiptOnly,
        local,
        peer: peer ? structuredClone(peer) : null,
        envelope,
        deadlineMs: settings.attemptDeadlineMs,
        invocationDeadlineMonotonic,
      };
    }

    return null;
  }, runtime.workOptions);

  return { attempt, budgetStopped };
}

export async function invokeOutboxAttempt(runtime, attempt, controller, requireOwnership) {
  runtime.options.fault?.("afterOutboxAdmissionCommit", attempt);
  const invocationDeadlineMonotonic = Math.min(attempt.invocationDeadlineMonotonic, runtime.stepDeadlineMonotonic ?? Infinity);

  function getPreInvocationFailure(deadlineMs = invocationDeadlineMonotonic - runtime.monotonic()) {
    if (controller.signal.aborted) return { kind: "unknown", code: "TRANSPORT_ABORTED", diagnostic: "The outbox invocation was aborted before dispatch." };
    if (deadlineMs <= 0) return { kind: "temporaryFailure", outcome: "noEffect", code: "TRANSPORT_DEADLINE_EXCEEDED", diagnostic: "The outbox admission deadline elapsed before invocation." };
    return null;
  }

  const disposition = await runtime.store.read((state) => {
    requireOwnership(state, runtime, "outboxInvocation");
    const record = state.sends[attempt.messageId];
    const recipient = findRecipient(record, attempt);

    requireClaim(recipient, attempt, runtime);

    return { cancelled: Boolean(record.cancelledAt), recoveryBlocked: state.instance.recoveryBlocked };
  });

  if (disposition.recoveryBlocked) return { kind: "blocked", outcome: "noEffect", code: "RECOVERY_BLOCKED", diagnostic: "The restored instance requires explicit reconciliation." };
  if (disposition.cancelled && attempt.previousEvidence !== "unknown") return { kind: "cancelledBeforeInvocation" };

  const receiptOnly = attempt.receiptOnly || disposition.cancelled;
  runtime.options.fault?.("beforeOutboxInvocation", attempt);
  const preInvocationFailure = getPreInvocationFailure();

  if (preInvocationFailure) return preInvocationFailure;

  if (attempt.local) {
    let observation;

    try {
      observation = await runtime.store.transact((state) => {
        requireOwnership(state, runtime, "outboxLocalAcceptance");
        const record = state.sends[attempt.messageId];
        const recipient = findRecipient(record, attempt);

        requireClaim(recipient, attempt, runtime);

        const preInvocationFailure = getPreInvocationFailure();

        if (preInvocationFailure) return preInvocationFailure;

        if (record.cancelledAt || receiptOnly) {
          return { kind: "receipt", receipt: getIncomingReceipt(state, { originInstanceId: attempt.originInstanceId, messageId: attempt.messageId, mailboxId: attempt.destination.mailboxId, digest: attempt.digest }) };
        }

        return { kind: "receipt", receipt: acceptIncomingMessage(state, attempt.envelope, { now: new Date(runtime.now()).toISOString(), authenticatedOriginInstanceId: attempt.originInstanceId }) };
      });

    } catch (error) {
      if (["LIMIT_EXCEEDED", "CAPACITY_EXCEEDED"].includes(error.code)) {
        return { kind: "temporaryFailure", outcome: "noEffect", code: error.code, diagnostic: error.message };
      }
      if (["RECOVERY_BLOCKED", "RECOVERY_GENERATION_MISMATCH"].includes(error.code)) {
        return { kind: "blocked", outcome: "noEffect", code: error.code, diagnostic: error.message };
      }
      throw error;
    }

    runtime.options.fault?.("afterOutboxInvocation", attempt);
    return observation;
  }

  const requestOptions = { signal: controller.signal };
  const receiptRequest = {
    protocolVersion: 2,
    originInstanceId: attempt.originInstanceId,
    messageId: attempt.messageId,
    digest: attempt.digest,
    destination: attempt.destination,
    expectedRecoveryGeneration: attempt.expectedRecoveryGeneration,
  };

  let observation;

  if (receiptOnly || attempt.previousEvidence === "unknown") {
    const deadlineMs = invocationDeadlineMonotonic - runtime.monotonic();
    const preInvocationFailure = getPreInvocationFailure(deadlineMs);

    if (preInvocationFailure) return preInvocationFailure;

    requestOptions.deadlineMs = deadlineMs;
    observation = await requestRemoteReceipt(attempt.peer, receiptRequest, requestOptions);

    if (observation.kind !== "receipt" || observation.receipt || receiptOnly) {
      runtime.options.fault?.("afterOutboxInvocation", attempt);
      return observation;
    }
  }

  // Cancellation can arrive while the read-only query is in flight.
  const cancelled = await runtime.store.read((state) => {
    requireOwnership(state, runtime, "outboxDispatch");
    const record = state.sends[attempt.messageId];

    requireClaim(findRecipient(record, attempt), attempt, runtime);
    return Boolean(record.cancelledAt || state.instance.recoveryBlocked);
  });

  if (cancelled) return { kind: "receipt", receipt: null };

  observation = await Promise.resolve().then(() => {
    const deadlineMs = invocationDeadlineMonotonic - runtime.monotonic();
    const preInvocationFailure = getPreInvocationFailure(deadlineMs);

    if (preInvocationFailure) return preInvocationFailure;

    requestOptions.deadlineMs = deadlineMs;
    return (runtime.options.deliverOutbox ?? deliverRemoteMessage)(attempt.peer, attempt.envelope, requestOptions);
  })
    .catch(() => ({ kind: "unknown", code: "DELIVERY_RESULT_LOST", diagnostic: "The outbox transport returned no reliable receipt." }));
  runtime.options.fault?.("afterOutboxInvocation", attempt);

  return observation;
}

export async function settleOutboxAttempt(runtime, attempt, observation, requireOwnership) {
  try {
    if (!observation || !["receipt", "blocked", "temporaryFailure", "unknown", "cancelledBeforeInvocation"].includes(observation.kind)) throw new Error("Invalid observation");
    if (observation.kind === "receipt" && observation.receipt !== null) validateIncomingReceipt(observation.receipt, attempt);
  } catch {
    observation = { kind: "unknown", code: "RECEIPT_INVALID", diagnostic: "The outbox transport returned no valid receipt." };
  }

  await runtime.store.transact((state) => {
    requireOwnership(state, runtime, "outboxSettlement");
    const record = state.sends[attempt.messageId];
    const recipient = findRecipient(record, attempt);

    requireClaim(recipient, attempt, runtime);

    const now = runtime.now();
    clearClaim(recipient);

    if (observation.kind === "receipt" && observation.receipt) {
      const receipt = observation.receipt;

      if (receipt.digest !== record.digest || receipt.instanceId !== recipient.instanceId || receipt.mailboxId !== recipient.mailboxId || !["accepted", "rejected"].includes(receipt.status)) {
        throw new AgentMailError("PROTOCOL_MISMATCH", "A delivery result did not match the claimed outbox message.");
      }

      recipient.status = receipt.status;
      recipient.code = receipt.code ?? null;
      recipient.evidence = receipt.evidence;
      recipient.acceptedAt = receipt.acceptedAt ?? null;
      recipient.position = receipt.position ?? null;
      recipient.dispatchState = "complete";
      recipient.nextAttemptAt = null;
      recipient.lastError = null;
      recipient.receipt = structuredClone(receipt);
    } else if (observation.kind === "cancelledBeforeInvocation") {
      recipient.evidence = attempt.previousEvidence;
      recipient.dispatchState = "cancelled";
      recipient.nextAttemptAt = null;
    } else {
      recipient.evidence = ["blocked", "temporaryFailure"].includes(observation.kind) && observation.outcome === "noEffect" ? attempt.previousEvidence : "unknown";
      recipient.dispatchState = record.cancelledAt ? "cancelled" : observation.kind === "blocked" ? "blocked" : "scheduled";
      recipient.code = observation.code ?? "RECEIPT_NOT_FOUND";
      recipient.lastError = { code: recipient.code, message: observation.diagnostic ?? "No durable recipient receipt is available yet.", observedAt: new Date(now).toISOString() };

      if (observation.kind === "blocked") {
        recipient.nextAttemptAt = new Date(now + state.instance.settings.delivery.blockedCheckMs).toISOString();
      } else {
        scheduleRetry(state, recipient, runtime, now);
      }
    }

    advanceRevision(record);
  });

  runtime.options.fault?.("afterOutboxResultCommit", attempt);
}

export function getOutboxEvaluation(state, now) {
  if (state.instance.recoveryBlocked) return { remainingDue: false, nextEvaluationAt: null };

  let remainingDue = false;
  let nextEvaluationAt = null;

  for (const record of Object.values(state.sends)) {
    for (const recipient of record.recipients) {
      if (recipient.status !== "unresolved" || recipient.attemptId || (record.cancelledAt && recipient.evidence !== "unknown")) continue;

      const dueAt = recipient.nextAttemptAt ?? record.createdAt;
      if (Date.parse(dueAt) <= now) remainingDue = true;
      if (!nextEvaluationAt || dueAt < nextEvaluationAt) nextEvaluationAt = dueAt;
    }
  }

  return { remainingDue, nextEvaluationAt };
}

function isEligible(record, recipient, now) {
  return recipient.status === "unresolved"
    && !recipient.attemptId
    && (!record.cancelledAt || recipient.evidence === "unknown")
    && (!recipient.nextAttemptAt || Date.parse(recipient.nextAttemptAt) <= now);
}

function findRecipient(record, attempt) {
  return record?.recipients.find((recipient) => recipient.instanceId === attempt.destination.instanceId && recipient.mailboxId === attempt.destination.mailboxId);
}

function requireClaim(recipient, attempt, runtime) {
  if (recipient?.attemptId === attempt.attemptId && recipient.ownerId === runtime.ownerId && recipient.ownerEpoch === runtime.ownerEpoch && recipient.status === "unresolved") return;

  throw new AgentMailError("ENGINE_BUSY", "The outbox attempt no longer belongs to this engine.", {
    reason: "attemptChanged",
    phase: "outboxClaim",
    observedAt: new Date(runtime.now()).toISOString(),
    attemptId: attempt.attemptId,
  });
}

function clearClaim(recipient) {
  recipient.attemptId = null;
  recipient.ownerId = null;
  recipient.ownerEpoch = null;
  recipient.deadlineAt = null;
}

function scheduleRetry(state, recipient, runtime, now) {
  const settings = state.instance.settings.delivery;
  const failureCount = recipient.failureCount ?? 0;
  const nominalDelayMs = Math.min(settings.retryMaximumMs, settings.retryBaseMs * (2 ** Math.min(failureCount, 30)));
  const ratio = settings.jitterMinimumRatio + Math.max(0, Math.min(1, runtime.random())) * (1 - settings.jitterMinimumRatio);

  recipient.failureCount = failureCount + 1;
  recipient.nextAttemptAt = new Date(now + Math.round(nominalDelayMs * ratio)).toISOString();
}

function advanceRevision(record) {
  record.revision = (BigInt(record.revision) + 1n).toString();
}
