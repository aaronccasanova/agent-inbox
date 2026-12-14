import { fail } from './errors.mjs';
import { canonicalize, fingerprint } from './json.mjs';
import { incomingEnvelopeSchema, validateSchema } from './schema.mjs';

export function recordOutgoingMessage(state, input, context) {
  const senderInboxId = input.senderInboxId ?? context.defaultInboxId;

  if (!senderInboxId) fail('SENDER_REQUIRED', 'Select an existing sender inbox explicitly or through the client default.');
  if (!Object.hasOwn(state.inboxes, senderInboxId)) fail('INBOX_NOT_FOUND', 'Sender inbox does not exist.', { inboxId: senderInboxId });

  const recipientAddresses = input.recipientAddresses ?? input.recipientInboxIds.map((inboxId) => ({ instanceId: state.instance.instanceId, inboxId }));
  const addressesByKey = new Map(recipientAddresses.map((address) => [canonicalize(address), address]));
  const intent = {
    senderAddress: { instanceId: state.instance.instanceId, inboxId: senderInboxId },
    recipientAddresses: [...addressesByKey].sort(([first], [second]) => first < second ? -1 : first > second ? 1 : 0).map(([, address]) => structuredClone(address)),
    replyAddress: input.replyAddress ?? (input.replyInboxId ? { instanceId: state.instance.instanceId, inboxId: input.replyInboxId } : null),
    inReplyTo: input.inReplyToMessageId ? { originInstanceId: input.inReplyToOriginInstanceId ?? state.instance.instanceId, messageId: input.inReplyToMessageId } : null,
    quiet: input.quiet ?? false,
    bypassFocus: input.bypassFocus ?? false,
    body: input.body,
  };
  const digest = getIntentDigest(state.instance.instanceId, input.messageId, intent);
  const existing = Object.hasOwn(state.sends, input.messageId) ? state.sends[input.messageId] : null;

  if (existing) {
    if (existing.legacy) fail('HISTORY_UNAVAILABLE', 'This reserved identity predates retained outgoing intent. Inspect its historical status.');
    if (existing.digest !== digest) fail('INTENT_CONFLICT', 'Message ID is already bound to another intent.', { messageId: input.messageId });
    if (!existing.cancelledAt && !existing.prunedAt) progressLocalRecipients(state, existing, context);
    return getSendResult(existing);
  }

  const bodyBytes = Buffer.byteLength(canonicalize(intent.body), 'utf8');

  if (bodyBytes > state.instance.settings.limits.bodyBytes || intent.recipientAddresses.length > state.instance.settings.limits.recipientCount) {
    fail('LIMIT_EXCEEDED', 'Send exceeds current body or recipient limits.');
  }

  if (state.instance.recoveryBlocked) fail('RECOVERY_BLOCKED', 'Restored instance cannot accept new outgoing commitments before reconciliation.');
  requireIdentityCapacity(state, state.instance.instanceId, input.messageId);

  const bodyRef = stageBody(state, intent.body);
  const sender = state.inboxes[senderInboxId];

  sender.outgoingPosition = String(BigInt(sender.outgoingPosition ?? '0') + 1n);

  const record = {
    digest,
    canonicalizationVersion: 1,
    originInstanceId: state.instance.instanceId,
    messageId: input.messageId,
    senderInboxId,
    position: sender.outgoingPosition,
    createdAt: context.now,
    revision: '0',
    intent: { ...intent, bodyRef, bodyBytes },
    cancelledAt: null,
    prunedAt: null,
    recipients: intent.recipientAddresses.map((address) => {
      const local = address.instanceId === state.instance.instanceId;
      const peer = Object.hasOwn(state.peers ?? {}, address.instanceId) ? state.peers[address.instanceId] : null;

      return {
        ...address,
        status: 'unresolved', code: local || peer ? null : 'PEER_NOT_CONFIGURED', evidence: 'notAccepted', acceptedAt: null, position: null,
        dispatchState: local || peer ? 'scheduled' : 'blocked', nextAttemptAt: context.now,
        attemptId: null, ownerId: null, ownerEpoch: null, deadlineAt: null, attemptCount: 0,
        expectedRecoveryGeneration: local ? state.instance.recoveryGeneration : peer?.recoveryGeneration ?? null,
        lastAttemptAt: null, failureCount: 0, retryNotBefore: null,
        lastError: local || peer ? null : { code: 'PEER_NOT_CONFIGURED', message: 'Configure the intended destination instance.' },
      };
    }),
  };

  delete record.intent.body;
  state.sends[input.messageId] = record;
  progressLocalRecipients(state, record, context);
  return getSendResult(record);
}

export function acceptIncomingMessage(state, envelope, context) {
  validateSchema(envelope, incomingEnvelopeSchema);

  if (envelope.destination.instanceId !== state.instance.instanceId) fail('INSTANCE_MISMATCH', 'Envelope targets another instance.');
  if (context.authenticatedOriginInstanceId !== undefined && context.authenticatedOriginInstanceId !== envelope.originInstanceId) fail('ORIGIN_MISMATCH', 'Authenticated origin does not match the envelope.');
  if (envelope.intent.senderAddress.instanceId !== envelope.originInstanceId) fail('INVALID_INPUT', 'Sender address must belong to the originating instance.');
  if (!envelope.intent.recipientAddresses.some((address) => address.instanceId === envelope.destination.instanceId && address.inboxId === envelope.destination.inboxId)) fail('INVALID_INPUT', 'Destination is absent from the immutable recipient set.');

  const digest = getIntentDigest(envelope.originInstanceId, envelope.messageId, envelope.intent);
  const reference = { originInstanceId: envelope.originInstanceId, messageId: envelope.messageId, inboxId: envelope.destination.inboxId, digest };
  if (envelope.digest !== digest) fail('INTENT_CONFLICT', 'Envelope digest does not match immutable intent.');
  if (envelope.intent.quiet && envelope.intent.bypassFocus) fail('INVALID_INPUT', 'Quiet and focus bypass cannot be combined.');

  const existing = getIncomingReceipt(state, reference);

  if (existing) return existing;
  if (state.instance.recoveryBlocked) fail('RECOVERY_BLOCKED', 'Instance restoration requires explicit reconciliation.');
  if (envelope.expectedRecoveryGeneration !== state.instance.recoveryGeneration) fail('RECOVERY_GENERATION_MISMATCH', 'Destination recovery history has changed.');

  requireIdentityCapacity(state, envelope.originInstanceId, envelope.messageId);

  const inbox = Object.hasOwn(state.inboxes, envelope.destination.inboxId) ? state.inboxes[envelope.destination.inboxId] : null;
  const receipt = {
    ...envelope.destination,
    status: inbox ? 'accepted' : 'rejected', code: inbox ? null : 'INBOX_NOT_FOUND', evidence: 'terminal',
    acceptedAt: inbox ? context.now : null, position: null, digest, recoveryGeneration: state.instance.recoveryGeneration,
  };

  if (inbox) {
    const bodyBytes = Buffer.byteLength(canonicalize(envelope.intent.body), 'utf8');

    if (bodyBytes > state.instance.settings.limits.bodyBytes || envelope.intent.recipientAddresses.length > state.instance.settings.limits.recipientCount) fail('LIMIT_EXCEEDED', 'Incoming intent exceeds current acceptance limits.');

    const bodyRef = stageBody(state, envelope.intent.body);

    inbox.messagePosition = String(BigInt(inbox.messagePosition) + 1n);
    receipt.position = inbox.messagePosition;
    state.messages[inbox.inboxId][getMessageKey(state, envelope.originInstanceId, envelope.messageId)] = {
      metadata: {
        originInstanceId: envelope.originInstanceId, messageId: envelope.messageId, inboxId: inbox.inboxId,
        senderInstanceId: envelope.intent.senderAddress.instanceId, senderInboxId: envelope.intent.senderAddress.inboxId,
        replyInstanceId: envelope.intent.replyAddress?.instanceId ?? null, replyInboxId: envelope.intent.replyAddress?.inboxId ?? null,
        inReplyToOriginInstanceId: envelope.intent.inReplyTo?.originInstanceId ?? null, inReplyToMessageId: envelope.intent.inReplyTo?.messageId ?? null,
        recipientCount: envelope.intent.recipientAddresses.length, bypassFocus: envelope.intent.bypassFocus, quiet: envelope.intent.quiet,
        acceptedAt: context.now, position: inbox.messagePosition, bodyBytes, readState: 'unread', placement: 'inbox',
        notificationMode: { mode: envelope.intent.quiet ? 'suppressed' : 'active' }, revision: '0', updatedAt: context.now,
      },
      recipientAddresses: structuredClone(envelope.intent.recipientAddresses), bodyRef,
      generation: '1', controlRevision: '0', dueAt: context.now, repeatStage: 0, deleted: false,
    };
  }

  state.acceptances ??= Object.create(null);
  const key = getMessageReferenceKey(envelope.originInstanceId, envelope.messageId);

  if (!Object.hasOwn(state.acceptances, key)) state.acceptances[key] = Object.create(null);
  state.acceptances[key][envelope.destination.inboxId] = { digest, result: structuredClone(receipt) };
  return receipt;
}

export function getIncomingReceipt(state, reference) {
  const key = getMessageReferenceKey(reference.originInstanceId, reference.messageId);
  const recipients = Object.hasOwn(state.acceptances ?? {}, key) ? state.acceptances[key] : null;
  const receipt = recipients && Object.hasOwn(recipients, reference.inboxId) ? recipients[reference.inboxId] : null;

  if (reference.digest !== undefined && recipients && Object.values(recipients).some((entry) => entry.digest !== reference.digest)) fail('INTENT_CONFLICT', 'Origin message identity is bound to another intent.');
  if (!receipt) return null;
  if (reference.digest !== undefined && receipt.digest !== reference.digest) fail('INTENT_CONFLICT', 'Origin message identity is bound to another intent.');
  return structuredClone(receipt.result);
}

export function getOutgoingEnvelope(state, record, recipient) {
  if (!record.intent?.bodyRef) fail('CONTENT_UNAVAILABLE', 'Outgoing content is unavailable.');

  const { bodyRef, bodyBytes, ...intent } = record.intent;

  return {
    protocolVersion: 1, canonicalizationVersion: 1, digest: record.digest, originInstanceId: record.originInstanceId, messageId: record.messageId,
    intent: { ...structuredClone(intent), body: getBody(state, bodyRef) },
    destination: { instanceId: recipient.instanceId, inboxId: recipient.inboxId },
    expectedRecoveryGeneration: recipient.expectedRecoveryGeneration,
  };
}

export function getSendResult(record) {
  if (!record.intent && record.result) return structuredClone(record.result);

  const recipients = record.recipients.map((recipient) => ({
    instanceId: recipient.instanceId, inboxId: recipient.inboxId, status: recipient.status,
    code: recipient.code, evidence: recipient.evidence, acceptedAt: recipient.acceptedAt, position: recipient.position,
    dispatchState: recipient.dispatchState, nextAttemptAt: recipient.nextAttemptAt,
    attemptCount: recipient.attemptCount, lastAttemptAt: recipient.lastAttemptAt, lastError: structuredClone(recipient.lastError), expectedRecoveryGeneration: recipient.expectedRecoveryGeneration,
  }));
  const acceptedCount = recipients.filter((recipient) => recipient.status === 'accepted').length;
  const unresolved = recipients.filter((recipient) => recipient.status === 'unresolved');
  const overall = unresolved.length ? 'unresolved' : acceptedCount === recipients.length ? 'accepted'
    : acceptedCount > 0 ? 'partial' : 'rejected';
  const dispatchState = !unresolved.length ? 'complete' : record.cancelledAt ? 'cancelled'
    : unresolved.some((recipient) => recipient.dispatchState === 'inFlight') ? 'inFlight'
      : unresolved.some((recipient) => recipient.dispatchState === 'scheduled') ? 'scheduled' : 'blocked';

  return { originInstanceId: record.originInstanceId, messageId: record.messageId, outgoingRecorded: true, overall, dispatchState, recipients, recordedAt: record.createdAt };
}

export function getOutgoingMetadata(record) {
  return {
    ...getSendResult(record), senderInboxId: record.senderInboxId, position: record.position, revision: record.revision,
    senderAddress: structuredClone(record.intent.senderAddress), recipientAddresses: structuredClone(record.intent.recipientAddresses),
    replyAddress: structuredClone(record.intent.replyAddress), inReplyTo: structuredClone(record.intent.inReplyTo),
    quiet: record.intent.quiet, bypassFocus: record.intent.bypassFocus, bodyBytes: record.intent.bodyBytes,
    contentAvailable: Boolean(record.intent.bodyRef), cancelledAt: record.cancelledAt, prunedAt: record.prunedAt,
  };
}

export function getBody(state, bodyRef) {
  if (Object.hasOwn(state.bodies ?? {}, bodyRef)) return structuredClone(state.bodies[bodyRef]);
  if (state.loadBody) return state.loadBody(bodyRef);
  fail('CONTENT_UNAVAILABLE', 'Retained content could not be loaded.');
}

export function stageBody(state, body) {
  const bodyRef = fingerprint(body);

  state.bodySizes ??= Object.create(null);
  state.bodies ??= Object.create(null);
  state.bodyBytesTotal ??= 0;

  if (Object.hasOwn(state.bodySizes, bodyRef)) return bodyRef;

  const bodyBytes = Buffer.byteLength(canonicalize(body), 'utf8');

  if (state.bodyBytesTotal + bodyBytes > state.instance.settings.limits.retainedBodyBytes) fail('CAPACITY_EXCEEDED', 'Retained content capacity is exhausted.');
  state.bodies[bodyRef] = structuredClone(body);
  state.bodySizes[bodyRef] = bodyBytes;
  state.bodyBytesTotal += bodyBytes;
  return bodyRef;
}

export function getMessageKey(state, originInstanceId, messageId) {
  return !originInstanceId || originInstanceId === state.instance.instanceId ? messageId : getMessageReferenceKey(originInstanceId, messageId);
}

export function getMessageReferenceKey(originInstanceId, messageId) {
  return `${originInstanceId}/${messageId}`;
}

export function getIntentDigest(originInstanceId, messageId, intent) {
  return fingerprint({ canonicalizationVersion: 1, originInstanceId, messageId, intent });
}

function requireIdentityCapacity(state, originInstanceId, messageId) {
  const identity = getMessageReferenceKey(originInstanceId, messageId);
  const identities = new Set(Object.keys(state.sends).map((outgoingMessageId) => getMessageReferenceKey(state.instance.instanceId, outgoingMessageId)));

  for (const acceptedIdentity of Object.keys(state.acceptances ?? {})) identities.add(acceptedIdentity);

  if (!identities.has(identity) && identities.size >= state.instance.settings.limits.messageIdentityCount) {
    fail('CAPACITY_EXCEEDED', 'Correctness identity capacity is exhausted.');
  }
}

function progressLocalRecipients(state, record, context) {
  if (state.instance.recoveryBlocked || record.cancelledAt || record.prunedAt) return;

  for (const recipient of record.recipients) {
    if (recipient.status !== 'unresolved' || recipient.instanceId !== state.instance.instanceId || recipient.dispatchState === 'inFlight') continue;

    const unavailable = context.recipientAvailability?.(recipient.inboxId);

    if (unavailable) {
      recipient.code = unavailable.code ?? 'STORAGE_UNAVAILABLE';
      recipient.evidence = unavailable.evidence ?? 'notAccepted';
      continue;
    }

    try {
      const receipt = acceptIncomingMessage(state, getOutgoingEnvelope(state, record, recipient), context);

      Object.assign(recipient, receipt, { dispatchState: 'complete', nextAttemptAt: null, lastError: null });
      record.revision = String(BigInt(record.revision) + 1n);
    } catch (error) {
      if (!['CAPACITY_EXCEEDED', 'LIMIT_EXCEEDED', 'RECOVERY_BLOCKED', 'RECOVERY_GENERATION_MISMATCH'].includes(error.code)) throw error;
      recipient.code = error.code;
      recipient.lastError = { code: error.code, message: error.message };
      recipient.dispatchState = error.code.startsWith('RECOVERY_') ? 'blocked' : 'scheduled';
    }
  }
}
