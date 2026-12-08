import * as path from 'node:path';

import { fail } from './errors.mjs';
import { cloneJson } from './json.mjs';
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
const selected = { requestId: identifier, inboxId: identifier, messageIds: ids, expectedRevisions: revisions };
const notificationMode = { anyOf: [object({ mode: enumeration('active', 'suppressed') }), object({ mode: enumeration('postponed'), until: timestamp })] };
const focus = object({ enabled: boolean, allowBypass: boolean });
const jsonValue = { description: 'JSON-compatible value. JCS binary64 numbers, safe integer values, valid Unicode, at most 256 nested containers. Duplicate object keys are forbidden in JSON text.' };
const action = object({ kind: enumeration('command'), executableFilePath: absolutePath, arguments: array(text), workingDirPath: absolutePath, environment: { type: 'object', additionalProperties: text } }, ['kind', 'executableFilePath', 'arguments', 'workingDirPath']);
const schedule = object(Object.fromEntries(Object.entries(defaults.schedule).map(([key, value]) => [key, Array.isArray(value) ? array({ type: 'integer', minimum: 100, maximum: 86400000 }, { minItems: 1, maxItems: 16 }) : { type: key === 'jitterMinimumRatio' ? 'number' : 'integer', minimum: settingsRanges.schedule[key][0], maximum: settingsRanges.schedule[key][1] }])), []);
const settings = object(Object.fromEntries(Object.keys(defaults).map((section) => [section, section === 'schedule' ? schedule : object(Object.fromEntries(Object.keys(defaults[section]).map((key) => [key, { type: 'integer', minimum: settingsRanges[section][key][0], maximum: settingsRanges[section][key][1] }])), [])])), []);
const sqliteOptions = object({ databaseFilePath: absolutePath });
const storage = object({ driver: enumeration('sqlite'), options: sqliteOptions });
const selectors = { instanceManifestFilePath: absolutePath, defaultInboxId: identifier, clientConfigFilePath: absolutePath, format: enumeration('json', 'text'), deadlineMs: { type: 'integer', minimum: 100, maximum: 600000 } };
const inbox = object({ inboxId: identifier, createdAt: timestamp, registrationPosition: decimal, revision: decimal, notificationMode, focus });
const metadata = object({ messageId: identifier, inboxId: identifier, senderInboxId: nullable(identifier), replyInboxId: nullable(identifier), inReplyToMessageId: nullable(identifier), recipientCount: { type: 'integer', minimum: 1 }, bypassFocus: boolean, quiet: boolean, acceptedAt: timestamp, position: decimal, bodyBytes: { type: 'integer', minimum: 0 }, readState: enumeration('read', 'unread'), placement: enumeration('inbox', 'archived'), notificationMode, revision: decimal, updatedAt: timestamp });
const instance = object({ instanceId: identifier, schemaVersion: { type: 'integer' }, createdAt: timestamp, revision: decimal, storageDriver: text, settings });
const error = object({ code: text, message: text, retryable: boolean, outcome: enumeration('noEffect', 'unknown', 'partial'), details: { type: 'object', additionalProperties: true } });
const receipt = object({ requestId: identifier, operation: text, recordedAt: timestamp, changed: boolean, resources: array(object({ kind: enumeration('instance', 'inbox', 'message', 'route'), id: identifier, inboxId: nullable(identifier), revision: decimal, changedFields: { type: 'object', additionalProperties: true }, deleted: boolean })) });
const sendResult = object({ messageId: identifier, intentRegistered: boolean, overall: enumeration('accepted', 'rejected', 'partial', 'unresolved'), recipients: array(object({ inboxId: identifier, status: enumeration('accepted', 'rejected', 'unresolved'), code: nullable(text), evidence: enumeration('terminal', 'notAccepted', 'unknown'), acceptedAt: nullable(timestamp), position: nullable(decimal) })), recordedAt: timestamp });
const observation = object({ status: enumeration('running', 'stopped', 'unknown'), observedAt: timestamp, ownerId: nullable(identifier), ownerEpoch: nullable(decimal), lastHeartbeatAt: nullable(timestamp), lastReconciliationAt: nullable(timestamp), activeAttemptCount: nullable({ type: 'integer', minimum: 0 }), blockedRouteCount: nullable({ type: 'integer', minimum: 0 }), inspectionExecutableFilePath: nullable(absolutePath) });
const attempt = object({ attemptId: identifier, inboxId: identifier, position: decimal, routeRevision: decimal, ownerEpoch: decimal, admittedAt: timestamp, deadlineAt: timestamp, settledAt: nullable(timestamp), outcome: nullable(enumeration('submitted', 'temporaryFailure', 'uncertain', 'blocked', 'canceledBeforeInvocation')), code: nullable(text), diagnostic: nullable(text), diagnosticTruncated: boolean, coveredCount: { type: 'integer', minimum: 1 }, staleResult: boolean });
const routeBlockEvidence = object({ code: text, message: text, since: timestamp, routeRevision: decimal, attemptId: identifier, position: decimal });
const route = object({ inboxId: identifier, enabled: boolean, revision: decimal, action, scheduleOverrides: schedule, effectiveSchedule: schedule, blocked: nullable(object({ code: text, message: text, since: timestamp, routeRevision: decimal })), lastBlockEvidence: nullable(routeBlockEvidence), progress: object({ lastAdmissionAt: nullable(timestamp), retryNotBefore: nullable(timestamp), consecutiveFailures: { type: 'integer', minimum: 0 }, activeAttemptId: nullable(identifier), nextDueAt: nullable(timestamp) }) }, ['inboxId', 'enabled', 'revision', 'action', 'scheduleOverrides', 'effectiveSchedule', 'blocked', 'progress']);
const page = (item, extra = {}) => object({ items: array(item), nextCursor: nullable(text), upperPosition: decimal, evaluatedAt: timestamp, ...extra });
const messageStatus = object({ messageId: identifier, retained: boolean, readState: nullable(enumeration('read', 'unread')), placement: nullable(enumeration('inbox', 'archived')), configuredMode: nullable(notificationMode), effectiveMode: nullable(notificationMode), eligible: boolean, dueAt: nullable(timestamp), gateReasons: array(text), generation: nullable(decimal), repeatStage: nullable({ type: 'integer', minimum: 0 }) });
const notificationStatus = object({ inboxId: identifier, evaluatedAt: timestamp, configuredMode: notificationMode, effectiveMode: notificationMode, focus, route: nullable(route), engineObservation: observation, counts: object({ unreadInbox: nullable({ type: 'integer', minimum: 0 }), eligible: nullable({ type: 'integer', minimum: 0 }), due: nullable({ type: 'integer', minimum: 0 }) }), countsComplete: boolean, gateReasons: array(text), nextEvaluationAt: nullable(timestamp), retryNotBefore: nullable(timestamp), activeAttempt: nullable(attempt), messages: nullable(array(messageStatus)) });
const scope = { anyOf: [object({ kind: enumeration('inbox'), inboxId: identifier }), object({ kind: enumeration('messages'), inboxId: identifier, messageIds: ids })] };
const schemaIndex = object({ apiVersion: { const: 1 }, operations: { type: 'object', additionalProperties: object({ input: { type: 'object' }, result: { type: 'object' } }) }, storageDrivers: { type: 'object', additionalProperties: { type: 'object' } } });

export const operationSchemas = {
  generateId: [object({}), object({ id: identifier })],
  getVersion: [object({}), object({ productVersion: text, apiVersion: { const: 1 }, schemaVersions: array({ type: 'integer' }), storageDrivers: array(text) })],
  getSchema: [object({ operation: text }, []), schemaIndex],
  resolveContext: [object(selectors, []), object({ ...Object.fromEntries(Object.entries(selectors).filter(([key]) => key !== 'clientConfigFilePath').map(([key, value]) => [key, nullable(value)])), instanceId: nullable(identifier), origins: { type: 'object', additionalProperties: enumeration('explicit', 'environment', 'clientConfig', 'default') }, valid: boolean, diagnostics: array(object({ code: text, message: text })) })],
  createInstance: [object({ instanceId: identifier, manifestFilePath: absolutePath, storage, settings }, ['instanceId', 'manifestFilePath', 'storage']), instance],
  getInstance: [object({}), instance],
  setInstanceSettings: [object({ ...request, settings }, ['requestId', 'settings']), receipt],
  getMutationStatus: [object({ requestId: identifier }), object({ found: boolean, receipt: nullable(receipt), error: nullable(error) })],
  createInbox: [object({ inboxId: identifier }), object({ inbox, created: boolean })],
  getInbox: [object({ inboxId: identifier }), { ...inbox, properties: { ...inbox.properties, effectiveNotificationMode: notificationMode, evaluatedAt: timestamp } }],
  listInboxes: [object(pageInput, []), page(inbox)],
  sendMessage: [object({ messageId: identifier, recipientInboxIds: ids, body: jsonValue, senderInboxId: nullable(identifier), replyInboxId: nullable(identifier), inReplyToMessageId: nullable(identifier), quiet: boolean, bypassFocus: boolean }, ['messageId', 'recipientInboxIds', 'body']), sendResult],
  getSendStatus: [object({ messageId: identifier }), object({ found: boolean, sendResult: nullable(sendResult) })],
  listMessages: [object({ inboxId: identifier, noticeId: identifier, readState: enumeration('any', 'read', 'unread'), placement: enumeration('inbox', 'archived', 'any'), ...pageInput }, ['inboxId']), page(metadata)],
  getMessage: [object({ inboxId: identifier, messageId: identifier }), object({ metadata, recipientInboxIds: ids, body: jsonValue })],
  resolveReply: [object({ inboxId: identifier, messageId: identifier }), object({ recipientInboxIds: ids, inReplyToMessageId: identifier })],
  setReadState: [object({ ...selected, readState: enumeration('read', 'unread') }, ['requestId', 'inboxId', 'messageIds', 'readState']), receipt],
  setPlacement: [object({ ...selected, placement: enumeration('inbox', 'archived') }, ['requestId', 'inboxId', 'messageIds', 'placement']), receipt],
  deleteMessages: [object(selected, ['requestId', 'inboxId', 'messageIds']), receipt],
  setNotificationMode: [object({ ...request, scope, notificationMode, expectedRevisions: revisions }, ['requestId', 'scope', 'notificationMode']), receipt],
  setFocus: [object({ ...request, inboxId: identifier, enabled: boolean, allowBypass: boolean }, ['requestId', 'inboxId', 'enabled']), receipt],
  getRoute: [object({ inboxId: identifier }), object({ configured: boolean, route: nullable(route) })],
  configureRoute: [object({ ...request, inboxId: identifier, action, scheduleOverrides: schedule }, ['requestId', 'inboxId', 'action']), receipt],
  setRouteEnabled: [object({ ...request, inboxId: identifier, enabled: boolean }, ['requestId', 'inboxId', 'enabled']), receipt],
  retryNotifications: [object({ ...request, inboxId: identifier }, ['requestId', 'inboxId']), receipt],
  getNotificationStatus: [object({ inboxId: identifier, messageIds: ids }, ['inboxId']), notificationStatus],
  listNotificationAttempts: [object({ inboxId: identifier, messageId: identifier, ...pageInput }, ['inboxId']), page(attempt, { earliestRetainedPosition: nullable(decimal), historyTruncated: boolean })],
  getEngineStatus: [object({}), observation],
  runEngine: [object({ inspectionExecutableFilePath: absolutePath }), { anyOf: [object({ event: enumeration('started'), engineObservation: observation }), object({ event: enumeration('stopped'), engineObservation: observation, reason: enumeration('requested', 'signal', 'failure'), uncertainAttemptIds: array(identifier) })] }],
  stepEngine: [object({ inspectionExecutableFilePath: absolutePath, maxAttempts: { type: 'integer', minimum: 1, maximum: 256 } }, ['inspectionExecutableFilePath']), object({ reconciled: boolean, attemptsStarted: { type: 'integer', minimum: 0 }, attemptsSettled: { type: 'integer', minimum: 0 }, uncertainAttemptIds: array(identifier), remainingDue: nullable(boolean), nextEvaluationAt: nullable(timestamp), stoppedReason: enumeration('idle', 'waiting', 'attemptLimit', 'budget'), engineObservation: observation })],
};

export function getSchema(input = {}) {
  const names = input.operation ? [input.operation] : Object.keys(operationSchemas);
  const operations = {};
  for (const name of names) {
    if (!Object.hasOwn(operationSchemas, name)) fail('INVALID_INPUT', 'Unknown operation.');
    operations[name] = {
      input: { $schema: dialect, ...operationSchemas[name][0] },
      result: { $schema: dialect, ...allowOutputExtensions(object({ version: { const: 1 }, operation: { const: name }, instanceId: nullable(identifier), requestId: nullable(identifier), ok: boolean, data: nullable(operationSchemas[name][1]), error: nullable(error), replayed: boolean })) },
    };
  }
  return { apiVersion: 1, operations, storageDrivers: { sqlite: { $schema: dialect, ...sqliteOptions } } };
}

export function normalizeInput(operation, input) {
  if (!Object.hasOwn(operationSchemas, operation)) fail('INVALID_INPUT', 'Unknown operation.');
  const normalizedInput = cloneJson(input);
  validateSchema(normalizedInput, operationSchemas[operation][0]);
  if (operation === 'sendMessage') {
    for (const key of ['senderInboxId', 'replyInboxId', 'inReplyToMessageId']) normalizedInput[key] ??= null;
    normalizedInput.quiet ??= false;
    normalizedInput.bypassFocus ??= false;
    if (normalizedInput.quiet && normalizedInput.bypassFocus) fail('INVALID_INPUT', 'Quiet and focus bypass cannot be combined.');
  }
  if (operation === 'configureRoute') {
    normalizedInput.scheduleOverrides ??= {};
    normalizedInput.action.environment ??= {};
  }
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
    for (const child of value) validateSchema(child, schema.items, `${location} entry`);
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string' || (schema.pattern && !new RegExp(schema.pattern).test(value))) fail('INVALID_INPUT', `${location} must be a valid string.`);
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
