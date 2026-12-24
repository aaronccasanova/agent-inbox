import * as path from 'node:path';

import { fail } from './errors.mjs';
import { canonicalize, cloneJson } from './json.mjs';
import { defaults, settingsRanges } from './settings.mjs';

const dialect = 'https://json-schema.org/draft/2020-12/schema';
const identifier = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' };
const decimal = { type: 'string', pattern: '^(0|[1-9][0-9]*)$' };
const text = { type: 'string' };
const boolean = { type: 'boolean' };
const timestamp = { type: 'string', format: 'date-time' };
const absolutePath = { type: 'string', format: 'absolute-path' };
const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const enumeration = (...values) => ({ enum: values });
const array = (items, extra = {}) => ({ type: 'array', items, ...extra });
const object = (properties, required = Object.keys(properties), extra = {}) => ({ type: 'object', properties, required, additionalProperties: false, ...extra });
const ids = array(identifier, { minItems: 1 });
const revisions = { type: 'object', additionalProperties: decimal };
const pageInput = { limit: { type: 'integer', minimum: 1 }, cursor: text };
const request = { requestId: identifier, expectedRevision: decimal };
const selected = { requestId: identifier, inboxId: identifier, originInstanceId: identifier, messageIds: ids, expectedRevisions: revisions };
const notificationMode = { anyOf: [object({ mode: enumeration('active', 'suppressed') }), object({ mode: enumeration('postponed'), until: timestamp })] };
const focus = object({ enabled: boolean, allowBypass: boolean });
const jsonValue = { description: 'JSON-compatible value. JCS binary64 numbers, safe integer values, valid Unicode, at most 256 nested containers. Duplicate object keys are forbidden in JSON text.' };
const commandAction = object({ kind: enumeration('command'), executableFilePath: absolutePath, arguments: array(text), workingDirPath: absolutePath, environment: { type: 'object', additionalProperties: text } }, ['kind', 'executableFilePath', 'arguments', 'workingDirPath']);
const httpActionFields = {
  kind: enumeration('http'),
  allowInsecureLoopback: boolean,
  credentialRef: identifier,
};
const destinationUrl = {
  type: 'string', maxLength: 2048, format: 'uri',
  description: 'Use a printable ASCII URL without userinfo, query, fragment, or port zero. Plain HTTP requires explicit opt-in and a literal loopback address.',
};
// Validate the original spelling before URL parsing can remove control characters
// or normalize another host spelling to a loopback address.
const urlRestrictions = String.raw`(?!.*[^\x21-\x7e])(?!.*[\\?#])(?![^/]*@)(?![^/]*:0+(?:/|$))`;
export const httpActionSchema = {
  anyOf: [
    object({
      ...httpActionFields,
      url: { ...destinationUrl, pattern: '^https://' + urlRestrictions + '[^/]+(?:/.*)?$' },
    }, ['kind', 'url']),
    object({
      ...httpActionFields,
      url: { ...destinationUrl, pattern: '^http://' + urlRestrictions + '(?:127\\.0\\.0\\.1|\\[::1\\])(?::[0-9]+)?(?:/.*)?$' },
      allowInsecureLoopback: { const: true },
    }, ['kind', 'url', 'allowInsecureLoopback']),
  ],
};
const handlerAction = object({
  kind: enumeration('handler'),
  name: identifier,
  input: { ...jsonValue, 'x-maxCanonicalBytes': 16384 },
}, ['kind', 'name']);
export const notificationActionSchema = { anyOf: [commandAction, httpActionSchema, handlerAction] };

const noticeFields = {
  version: { const: 1 },
  instanceId: identifier,
  inboxId: identifier,
  noticeId: identifier,
  createdAt: timestamp,
  deadlineAt: timestamp,
  eligibleCount: { type: 'integer', minimum: 1, maximum: settingsRanges.engine.coverageLimit[1] },
  focusBypass: boolean,
  text: { type: 'string', minLength: 1, maxLength: 2048 },
};
const notice = object({ ...noticeFields, effectId: identifier }, Object.keys(noticeFields));
const inspectionArguments = [
  { const: 'message' }, { const: 'list' }, { const: '--instance' }, absolutePath,
  { const: '--inbox' }, identifier, { const: '--notice-id' }, identifier,
  { const: '--read-state' }, { const: 'unread' }, { const: '--placement' }, { const: 'inbox' },
];
const commandNotice = object({
  ...notice.properties,
  inspectionCommand: object({
    executable: absolutePath,
    arguments: {
      type: 'array', prefixItems: inspectionArguments,
      minItems: inspectionArguments.length, maxItems: inspectionArguments.length,
    },
  }),
}, [...notice.required, 'inspectionCommand']);
const actionResultFields = {
  version: { const: 1 },
  outcome: enumeration('submitted', 'temporaryFailure', 'busy', 'uncertain', 'blocked'),
  code: { type: 'string', maxLength: 128, 'x-maxUtf16Length': 128 },
  message: { type: 'string', maxLength: 2048, 'x-maxUtf16Length': 2048 },
};
const notificationSchemas = {
  notice,
  commandNotice,
  actionResult: object(actionResultFields, ['version', 'outcome']),
  handlerResult: object(actionResultFields, ['outcome']),
  httpAcknowledgment: object({ ...actionResultFields, noticeId: identifier }, ['version', 'noticeId', 'outcome']),
};

const schedule = object(Object.fromEntries(Object.entries(defaults.schedule).map(([key, value]) => [key, Array.isArray(value) ? array({ type: 'integer', minimum: 100, maximum: 86400000 }, { minItems: 1, maxItems: 16 }) : { type: key === 'jitterMinimumRatio' ? 'number' : 'integer', minimum: settingsRanges.schedule[key][0], maximum: settingsRanges.schedule[key][1] }])), []);
const settings = object(Object.fromEntries(Object.keys(defaults).map((section) => [section, section === 'schedule' ? schedule : object(Object.fromEntries(Object.keys(defaults[section]).map((key) => [key, { type: key === 'jitterMinimumRatio' ? 'number' : 'integer', minimum: settingsRanges[section][key][0], maximum: settingsRanges[section][key][1] }])), [])])), []);
const sqliteOptions = object({ databaseFilePath: absolutePath });
const storage = object({ driver: enumeration('sqlite'), options: sqliteOptions });
const selectors = { instanceManifestFilePath: absolutePath, defaultInboxId: identifier, clientConfigFilePath: absolutePath, format: enumeration('json', 'text'), deadlineMs: { type: 'integer', minimum: 100, maximum: 600000 } };
const inbox = object({ inboxId: identifier, createdAt: timestamp, registrationPosition: decimal, revision: decimal, notificationMode, focus });
const address = object({ instanceId: identifier, inboxId: identifier });
const messageReference = object({ originInstanceId: identifier, messageId: identifier });
const metadata = object({ originInstanceId: identifier, senderInstanceId: nullable(identifier), replyInstanceId: nullable(identifier), inReplyToOriginInstanceId: nullable(identifier), messageId: identifier, inboxId: identifier, senderInboxId: nullable(identifier), replyInboxId: nullable(identifier), inReplyToMessageId: nullable(identifier), recipientCount: { type: 'integer', minimum: 1 }, bypassFocus: boolean, quiet: boolean, acceptedAt: timestamp, position: decimal, bodyBytes: { type: 'integer', minimum: 0 }, readState: enumeration('read', 'unread'), placement: enumeration('inbox', 'archived'), notificationMode, revision: decimal, updatedAt: timestamp });
const instance = object({ instanceId: identifier, schemaVersion: { type: 'integer' }, createdAt: timestamp, revision: decimal, storageDriver: text, settings, recoveryGeneration: identifier, recoveryBlocked: boolean });
const error = object({ code: text, message: text, retryable: boolean, outcome: enumeration('noEffect', 'unknown', 'partial'), details: { type: 'object', additionalProperties: true } });
const receipt = object({ requestId: identifier, operation: text, recordedAt: timestamp, changed: boolean, resources: array(object({ kind: enumeration('instance', 'inbox', 'message', 'route', 'outgoing', 'peer'), id: identifier, inboxId: nullable(identifier), revision: decimal, changedFields: object({ action: notificationActionSchema }, [], { additionalProperties: true }), deleted: boolean, originInstanceId: identifier }, ['kind', 'id', 'inboxId', 'revision', 'changedFields', 'deleted'])) });
const dispatchState = enumeration('scheduled', 'inFlight', 'blocked', 'cancelled', 'complete');
const sendResult = object({ originInstanceId: identifier, messageId: identifier, outgoingRecorded: boolean, overall: enumeration('accepted', 'rejected', 'partial', 'unresolved'), dispatchState, recipients: array(object({ instanceId: identifier, inboxId: identifier, status: enumeration('accepted', 'rejected', 'unresolved'), code: nullable(text), evidence: enumeration('terminal', 'notAccepted', 'unknown'), acceptedAt: nullable(timestamp), position: nullable(decimal), dispatchState, nextAttemptAt: nullable(timestamp), attemptCount: { type: 'integer', minimum: 0 }, lastAttemptAt: nullable(timestamp), lastError: nullable(object({ code: text, message: text, observedAt: timestamp }, ['code', 'message'])), expectedRecoveryGeneration: nullable(identifier) }, ['instanceId', 'inboxId', 'status', 'code', 'evidence', 'acceptedAt', 'position', 'dispatchState', 'nextAttemptAt'])), recordedAt: timestamp });
const outgoingMetadata = object({ ...sendResult.properties, senderInboxId: identifier, position: decimal, revision: decimal, senderAddress: address, recipientAddresses: array(address), replyAddress: nullable(address), inReplyTo: nullable(messageReference), quiet: boolean, bypassFocus: boolean, bodyBytes: { type: 'integer', minimum: 0 }, contentAvailable: boolean, cancelledAt: nullable(timestamp), prunedAt: nullable(timestamp) });
const peer = object({ instanceId: identifier, recoveryGeneration: identifier, endpointUrl: text, credentialFilePath: absolutePath, revision: decimal });
export const incomingReceiptSchema = object({ instanceId: identifier, inboxId: identifier, status: enumeration('accepted', 'rejected'), code: nullable(text), evidence: enumeration('terminal'), acceptedAt: nullable(timestamp), position: nullable(decimal), digest: text, recoveryGeneration: identifier });
export const incomingEnvelopeSchema = object({ protocolVersion: { const: 1 }, canonicalizationVersion: { const: 1 }, digest: text, originInstanceId: identifier, messageId: identifier, destination: address, expectedRecoveryGeneration: nullable(identifier), intent: object({ senderAddress: address, recipientAddresses: array(address, { minItems: 1 }), replyAddress: nullable(address), inReplyTo: nullable(messageReference), quiet: boolean, bypassFocus: boolean, body: jsonValue }) });

const observationFields = {
  status: enumeration('running', 'stopped', 'unknown'),
  observedAt: timestamp,
  ownerId: nullable(identifier),
  ownerEpoch: nullable(decimal),
  lastHeartbeatAt: nullable(timestamp),
  lastReconciliationAt: nullable(timestamp),
  activeAttemptCount: nullable({ type: 'integer', minimum: 0 }),
  outgoingActiveAttemptCount: { type: 'integer', minimum: 0 },
  blockedRouteCount: nullable({ type: 'integer', minimum: 0 }),
  inspectionExecutableFilePath: nullable(absolutePath),
  skippedRoutes: array(object({
    inboxId: identifier,
    routeRevision: decimal,
    reason: enumeration('missingHandler', 'missingCredentialProvider', 'missingInspectionExecutable'),
  })),
};
const observation = object({ ...observationFields, lastReconciliationOwnerEpoch: nullable(decimal) }, Object.keys(observationFields));
const attemptFields = { attemptId: identifier, inboxId: identifier, position: decimal, routeRevision: decimal, ownerEpoch: decimal, admittedAt: timestamp, deadlineAt: timestamp, settledAt: nullable(timestamp), outcome: nullable(enumeration('submitted', 'temporaryFailure', 'busy', 'uncertain', 'blocked', 'canceledBeforeInvocation')), code: nullable(text), diagnostic: nullable(text), diagnosticTruncated: boolean, coveredCount: { type: 'integer', minimum: 1 }, staleResult: boolean };
const attempt = object({ ...attemptFields, effectId: identifier }, Object.keys(attemptFields));
const routeBlockEvidence = object({ code: text, message: text, since: timestamp, routeRevision: decimal, attemptId: identifier, position: decimal });
const readiness = object({ attemptId: identifier, routeRevision: decimal, signaledAt: nullable(timestamp) });
const uncertainHold = object({ attemptId: identifier, routeRevision: decimal, since: timestamp, code: text });
const route = object({ inboxId: identifier, enabled: boolean, revision: decimal, action: notificationActionSchema, includeEffectId: boolean, uncertainOutcomePolicy: enumeration('retry', 'hold'), uncertainHold: nullable(uncertainHold), readiness: nullable(readiness), scheduleOverrides: schedule, effectiveSchedule: schedule, blocked: nullable(object({ code: text, message: text, since: timestamp, routeRevision: decimal })), lastBlockEvidence: nullable(routeBlockEvidence), progress: object({ lastAdmissionAt: nullable(timestamp), retryNotBefore: nullable(timestamp), consecutiveFailures: { type: 'integer', minimum: 0 }, activeAttemptId: nullable(identifier), nextDueAt: nullable(timestamp) }) }, ['inboxId', 'enabled', 'revision', 'action', 'scheduleOverrides', 'effectiveSchedule', 'blocked', 'includeEffectId', 'uncertainOutcomePolicy', 'uncertainHold', 'readiness', 'progress']);
const page = (item, extra = {}) => object({ items: array(item), nextCursor: nullable(text), upperPosition: decimal, evaluatedAt: timestamp, ...extra });
const messageStatus = object({ originInstanceId: identifier, messageId: identifier, retained: boolean, readState: nullable(enumeration('read', 'unread')), placement: nullable(enumeration('inbox', 'archived')), configuredMode: nullable(notificationMode), effectiveMode: nullable(notificationMode), eligible: boolean, dueAt: nullable(timestamp), gateReasons: array(text), generation: nullable(decimal), repeatStage: nullable({ type: 'integer', minimum: 0 }) });
const notificationStatus = object({ inboxId: identifier, evaluatedAt: timestamp, configuredMode: notificationMode, effectiveMode: notificationMode, focus, route: nullable(route), engineObservation: observation, counts: object({ unreadInbox: nullable({ type: 'integer', minimum: 0 }), eligible: nullable({ type: 'integer', minimum: 0 }), due: nullable({ type: 'integer', minimum: 0 }) }), countsComplete: boolean, gateReasons: array(text), nextEvaluationAt: nullable(timestamp), retryNotBefore: nullable(timestamp), activeAttempt: nullable(attempt), messages: nullable(array(messageStatus)) });
const scope = { anyOf: [object({ kind: enumeration('inbox'), inboxId: identifier }), object({ kind: enumeration('messages'), inboxId: identifier, messageIds: ids, originInstanceId: identifier }, ['kind', 'inboxId', 'messageIds'])] };
const schemaIndex = object({
  apiVersion: { const: 2 },
  notifications: object(Object.fromEntries(Object.keys(notificationSchemas).map((name) => [name, { type: 'object' }]))),
  operations: { type: 'object', additionalProperties: object({ input: { type: 'object' }, result: { type: 'object' } }) },
  storageDrivers: { type: 'object', additionalProperties: { type: 'object' } },
});

export const operationSchemas = {
  generateId: [object({}), object({ id: identifier })],
  getVersion: [object({}), object({ productVersion: text, apiVersion: { const: 2 }, schemaVersions: array({ type: 'integer' }), storageDrivers: array(text) })],
  getSchema: [object({ operation: text }, []), schemaIndex],
  resolveContext: [object(selectors, []), object({ ...Object.fromEntries(Object.entries(selectors).filter(([key]) => key !== 'clientConfigFilePath').map(([key, value]) => [key, nullable(value)])), instanceId: nullable(identifier), origins: { type: 'object', additionalProperties: enumeration('explicit', 'environment', 'clientConfig', 'default') }, valid: boolean, diagnostics: array(object(error.properties, ['code', 'message'])) })],
  createInstance: [object({ instanceId: identifier, manifestFilePath: absolutePath, storage, settings }, ['instanceId', 'manifestFilePath', 'storage']), instance],
  migrateInstance: [object({ sourceManifestFilePath: absolutePath, targetManifestFilePath: absolutePath, targetDatabaseFilePath: absolutePath }), object({ instance, sourceSchemaVersion: enumeration(1, 3), targetManifestFilePath: absolutePath, targetDatabaseFilePath: absolutePath, legacySendCount: { type: 'integer', minimum: 0 }, quarantined: { const: false } })],
  restoreInstance: [object({ sourceManifestFilePath: absolutePath, targetManifestFilePath: absolutePath, targetDatabaseFilePath: absolutePath }), object({ instance, sourceSchemaVersion: enumeration(3, 4), targetManifestFilePath: absolutePath, targetDatabaseFilePath: absolutePath, legacySendCount: { type: 'integer', minimum: 0 }, quarantined: { const: true } })],
  getInstance: [object({}), instance],
  setInstanceSettings: [object({ ...request, settings }, ['requestId', 'settings']), receipt],
  getMutationStatus: [object({ requestId: identifier }), object({ found: boolean, receipt: nullable(receipt), error: nullable(error) })],
  createInbox: [object({ inboxId: identifier }), object({ inbox, created: boolean })],
  getInbox: [object({ inboxId: identifier }), { ...inbox, properties: { ...inbox.properties, effectiveNotificationMode: notificationMode, evaluatedAt: timestamp } }],
  listInboxes: [object(pageInput, []), page(inbox)],
  sendMessage: [object({ messageId: identifier, recipientInboxIds: ids, recipientAddresses: array(address, { minItems: 1 }), body: jsonValue, senderInboxId: identifier, replyInboxId: nullable(identifier), replyAddress: nullable(address), inReplyToMessageId: nullable(identifier), inReplyToOriginInstanceId: identifier, quiet: boolean, bypassFocus: boolean }, ['messageId', 'body']), sendResult],
  getSendStatus: [object({ messageId: identifier }), object({ found: boolean, sendResult: nullable(sendResult) })],
  listMessages: [object({ inboxId: identifier, originInstanceId: identifier, noticeId: identifier, readState: enumeration('any', 'read', 'unread'), placement: enumeration('inbox', 'archived', 'any'), ...pageInput }, ['inboxId']), page(metadata)],
  getMessage: [object({ inboxId: identifier, messageId: identifier, originInstanceId: identifier }, ['inboxId', 'messageId']), object({ metadata, recipientAddresses: array(address), body: jsonValue })],
  resolveReply: [object({ inboxId: identifier, messageId: identifier, originInstanceId: identifier }, ['inboxId', 'messageId']), object({ recipientAddresses: array(address), inReplyToMessageId: identifier, inReplyToOriginInstanceId: identifier })],
  setReadState: [object({ ...selected, readState: enumeration('read', 'unread') }, ['requestId', 'inboxId', 'messageIds', 'readState']), receipt],
  setPlacement: [object({ ...selected, placement: enumeration('inbox', 'archived') }, ['requestId', 'inboxId', 'messageIds', 'placement']), receipt],
  deleteMessages: [object(selected, ['requestId', 'inboxId', 'messageIds']), receipt],
  setNotificationMode: [object({ ...request, scope, notificationMode, expectedRevisions: revisions }, ['requestId', 'scope', 'notificationMode']), receipt],
  setFocus: [object({ ...request, inboxId: identifier, enabled: boolean, allowBypass: boolean }, ['requestId', 'inboxId', 'enabled']), receipt],
  getRoute: [object({ inboxId: identifier }), object({ configured: boolean, route: nullable(route) })],
  configureRoute: [object({ ...request, inboxId: identifier, action: notificationActionSchema, includeEffectId: boolean, uncertainOutcomePolicy: enumeration('retry', 'hold'), scheduleOverrides: schedule }, ['requestId', 'inboxId', 'action']), receipt],
  setRouteEnabled: [object({ ...request, inboxId: identifier, enabled: boolean }, ['requestId', 'inboxId', 'enabled']), receipt],
  retryNotifications: [object({ ...request, inboxId: identifier }, ['requestId', 'inboxId']), receipt],
  signalNotificationReady: [object({ ...request, inboxId: identifier, attemptId: identifier }, ['requestId', 'inboxId', 'attemptId']), receipt],
  resolveNotificationHold: [object({ ...request, inboxId: identifier, attemptId: identifier, routeRevision: decimal }), receipt],
  getNotificationStatus: [object({ inboxId: identifier, originInstanceId: identifier, messageIds: ids }, ['inboxId']), notificationStatus],
  listNotificationAttempts: [object({ inboxId: identifier, originInstanceId: identifier, messageId: identifier, ...pageInput }, ['inboxId']), page(attempt, { earliestRetainedPosition: nullable(decimal), historyTruncated: boolean })],
  listOutgoingMessages: [object({ inboxId: identifier, destination: address, outcome: enumeration('accepted', 'rejected', 'partial', 'unresolved'), dispatchState, ...pageInput }, ['inboxId']), page(outgoingMetadata)],
  getOutgoingMessage: [object({ inboxId: identifier, messageId: identifier }), object({ metadata: outgoingMetadata, contentAvailable: boolean, body: jsonValue })],
  cancelOutgoingMessage: [object({ ...request, inboxId: identifier, messageId: identifier }, ['requestId', 'inboxId', 'messageId']), receipt],
  pruneOutgoingMessage: [object({ ...request, inboxId: identifier, messageId: identifier }, ['requestId', 'inboxId', 'messageId']), receipt],
  configurePeer: [object({ ...request, instanceId: identifier, recoveryGeneration: identifier, endpointUrl: text, credentialFilePath: absolutePath }, ['requestId', 'instanceId', 'recoveryGeneration', 'endpointUrl', 'credentialFilePath']), receipt],
  getPeer: [object({ instanceId: identifier }), object({ configured: boolean, peer: nullable(peer) })],
  serveTransport: [object({ host: text, port: { type: 'integer', minimum: 0, maximum: 65535 }, authorizedOrigins: array(object({ instanceId: identifier, credentialFilePath: absolutePath })), tls: object({ keyFilePath: absolutePath, certificateFilePath: absolutePath }) }, ['port', 'authorizedOrigins']), { anyOf: [object({ event: enumeration('started'), endpointUrl: text, instanceId: identifier, recoveryGeneration: identifier }), object({ event: enumeration('stopped'), reason: enumeration('requested', 'signal') })] }],
  getEngineStatus: [object({}), observation],
  runEngine: [object({ inspectionExecutableFilePath: absolutePath }, []), { anyOf: [object({ event: enumeration('started'), engineObservation: observation }), object({ event: enumeration('stopped'), engineObservation: observation, reason: enumeration('requested', 'signal', 'failure'), uncertainAttemptIds: array(identifier) })] }],
  stepEngine: [object({ inspectionExecutableFilePath: absolutePath, maxAttempts: { type: 'integer', minimum: 1, maximum: 256 } }, []), object({ reconciled: boolean, attemptsStarted: { type: 'integer', minimum: 0 }, attemptsSettled: { type: 'integer', minimum: 0 }, outgoingAttemptsStarted: { type: 'integer', minimum: 0 }, outgoingAttemptsSettled: { type: 'integer', minimum: 0 }, uncertainAttemptIds: array(identifier), remainingDue: nullable(boolean), nextEvaluationAt: nullable(timestamp), stoppedReason: enumeration('idle', 'waiting', 'attemptLimit', 'budget'), engineObservation: observation })],
};

export function getSchema(input = {}) {
  const names = input.operation ? [input.operation] : Object.keys(operationSchemas);
  const operations = {};
  for (const name of names) {
    if (!Object.hasOwn(operationSchemas, name)) fail('INVALID_INPUT', 'Unknown operation.');
    operations[name] = {
      input: { $schema: dialect, ...operationSchemas[name][0] },
      result: { $schema: dialect, ...allowOutputExtensions(object({ version: { const: 2 }, operation: { const: name }, instanceId: nullable(identifier), requestId: nullable(identifier), ok: boolean, data: nullable(operationSchemas[name][1]), error: nullable(error), replayed: boolean })) },
    };
  }

  const notifications = Object.fromEntries(Object.entries(notificationSchemas)
    .map(([name, schema]) => [name, { $schema: dialect, ...schema }]));

  return structuredClone({ apiVersion: 2, operations, notifications, storageDrivers: { sqlite: { $schema: dialect, ...sqliteOptions } } });
}

export function validateNotice(value) {
  return validateNotification(value, notificationSchemas.notice);
}

export function validateCommandNotice(value) {
  const commandNotice = validateNotification(value, notificationSchemas.commandNotice);
  const inspectionArguments = commandNotice.inspectionCommand.arguments;

  if (inspectionArguments[5] !== commandNotice.inboxId || inspectionArguments[7] !== commandNotice.noticeId) {
    fail('INVALID_INPUT', 'The inspection command must select this inbox and notice.');
  }

  return commandNotice;
}

export function validateActionResult(value) {
  return validateNotification(value, notificationSchemas.actionResult);
}

export function validateHandlerResult(value) {
  return validateNotification(value, notificationSchemas.handlerResult);
}

export function validateHttpAcknowledgment(value) {
  return validateNotification(value, notificationSchemas.httpAcknowledgment);
}

function validateNotification(value, schema) {
  const snapshot = cloneJson(value);

  validateSchema(snapshot, schema);

  return snapshot;
}

export function normalizeInput(operation, input) {
  if (!Object.hasOwn(operationSchemas, operation)) fail('INVALID_INPUT', 'Unknown operation.');
  const normalizedInput = cloneJson(input);
  validateSchema(normalizedInput, operationSchemas[operation][0]);
  if (operation === 'sendMessage') {
    if (Object.hasOwn(normalizedInput, 'recipientInboxIds') === Object.hasOwn(normalizedInput, 'recipientAddresses')) fail('INVALID_INPUT', 'Provide exactly one recipient address form.');
    if (Object.hasOwn(normalizedInput, 'replyInboxId') && Object.hasOwn(normalizedInput, 'replyAddress')) fail('INVALID_INPUT', 'Provide only one reply address form.');
    if (normalizedInput.inReplyToOriginInstanceId && !normalizedInput.inReplyToMessageId) fail('INVALID_INPUT', 'A correlation origin requires a message ID.');
    normalizedInput.replyInboxId ??= null;
    normalizedInput.inReplyToMessageId ??= null;
    normalizedInput.quiet ??= false;
    normalizedInput.bypassFocus ??= false;
    if (normalizedInput.quiet && normalizedInput.bypassFocus) fail('INVALID_INPUT', 'Quiet and focus bypass cannot be combined.');
  }
  if (operation === 'configureRoute') {
    // Omitted and false share the original configuration receipt digest.
    if (normalizedInput.includeEffectId === false) delete normalizedInput.includeEffectId;
    normalizedInput.scheduleOverrides ??= {};
    normalizedInput.uncertainOutcomePolicy ??= 'retry';
    if (normalizedInput.action.kind === 'command') normalizedInput.action.environment ??= {};
  }
  if (operation === 'serveTransport') normalizedInput.host ??= '127.0.0.1';
  if (operation === 'createInstance') normalizedInput.settings ??= {};
  for (const target of [normalizedInput, normalizedInput.scope].filter(Boolean)) {
    for (const key of ['messageIds', 'recipientInboxIds']) {
      if (target[key]) target[key] = [...new Set(target[key])].sort();
    }
  }
  if (normalizedInput.notificationMode?.until) normalizedInput.notificationMode.until = new Date(normalizedInput.notificationMode.until).toISOString();
  const selectedIds = normalizedInput.messageIds ?? normalizedInput.scope?.messageIds;
  if (normalizedInput.expectedRevisions && (!selectedIds || Object.keys(normalizedInput.expectedRevisions).sort().join('\0') !== selectedIds.join('\0'))) fail('INVALID_INPUT', 'Expected revisions must cover exactly the selected IDs.');
  if (operation === 'setNotificationMode') {
    if ((normalizedInput.scope.kind === 'messages' && normalizedInput.expectedRevision !== undefined) || (normalizedInput.scope.kind === 'inbox' && normalizedInput.expectedRevisions !== undefined)) fail('INVALID_INPUT', 'Revision condition must match notification scope.');
  }
  return normalizedInput;
}

export function validateSchema(value, schema, location = 'input') {
  if (schema['x-maxCanonicalBytes'] !== undefined && Buffer.byteLength(canonicalize(value)) > schema['x-maxCanonicalBytes']) {
    fail('INVALID_INPUT', 'The canonical JSON value exceeds the byte limit.');
  }
  if (schema.anyOf) {
    for (const candidate of schema.anyOf) {
      try { validateSchema(value, candidate, location); return; } catch { /* Try the next declared variant. */ }
    }
    fail('INVALID_INPUT', `${location} does not match an allowed shape.`);
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) fail('INVALID_INPUT', `${location} has an unsupported value.`);
  if (schema.enum && !schema.enum.includes(value)) fail('INVALID_INPUT', `${location} has an unsupported value.`);
  if (schema.type === 'null' && value !== null) fail('INVALID_INPUT', `${location} must be null.`);
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_INPUT', `${location} must be an object.`);
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) fail('INVALID_INPUT', `${location}.${key} is required.`);
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(schema.properties ?? {}, key)) validateSchema(child, schema.properties[key], `${location}.${key}`);
      else if (schema.additionalProperties === false) fail('INVALID_INPUT', `${location} has an unknown field.`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateSchema(child, schema.additionalProperties, `${location} entry`);
    }
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) fail('INVALID_INPUT', `${location} must be an array.`);
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) fail('INVALID_INPUT', `${location} has an invalid length.`);
    for (const [index, child] of value.entries()) {
      validateSchema(child, schema.prefixItems?.[index] ?? schema.items, location + ' entry');
    }
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string' || (schema.pattern && !new RegExp(schema.pattern).test(value))) fail('INVALID_INPUT', `${location} must be a valid string.`);
    if (schema['x-maxUtf16Length'] !== undefined && value.length > schema['x-maxUtf16Length']) fail('INVALID_INPUT', 'The diagnostic exceeds its UTF-16 length limit.');
    if (schema.minLength !== undefined || schema.maxLength !== undefined) {
      // JSON Schema counts Unicode code points. Avoid expanding arbitrarily long rejected strings.
      if (schema.maxLength !== undefined && value.length > 2 * schema.maxLength) fail('INVALID_INPUT', 'The string has an invalid length.');

      const length = [...value].length;

      if (length < (schema.minLength ?? 0) || length > (schema.maxLength ?? Infinity)) fail('INVALID_INPUT', 'The string has an invalid length.');
    }
    if (schema.format === 'uri' && !URL.canParse(value)) fail('INVALID_INPUT', 'The destination must be a valid URL.');
    if (schema.format === 'absolute-path' && (!path.isAbsolute(value) || value.includes('\0'))) fail('INVALID_INPUT', `${location} must be an absolute path.`);
    if (schema.format === 'date-time' && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !isValidInstant(value))) fail('INVALID_INPUT', `${location} must be an RFC 3339 instant.`);
  }
  if (schema.type === 'boolean' && typeof value !== 'boolean') fail('INVALID_INPUT', `${location} must be a boolean.`);
  if (schema.type === 'integer' || schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value)) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) fail('INVALID_INPUT', `${location} is outside its numeric range.`);
  }
}

function allowOutputExtensions(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(allowOutputExtensions);
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, key === 'additionalProperties' && value === false ? true : allowOutputExtensions(value)]));
}

function isValidInstant(value) {
  const components = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!components) return false;
  const year = Number(components[1]);
  const month = Number(components[2]);
  const day = Number(components[3]);
  const daysInMonth = new Date(Date.UTC(year < 100 ? year + 400 : year, month, 0)).getUTCDate();
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth && Number(components[4]) < 24 && Number(components[5]) < 60 && Number(components[6]) < 60 && Number(components[8] ?? 0) < 24 && Number(components[9] ?? 0) < 60 && Number.isFinite(Date.parse(value));
}
