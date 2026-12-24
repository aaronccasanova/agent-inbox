import * as crypto from 'node:crypto';
import * as performanceHooks from 'node:perf_hooks';

import { resolveContext as resolveContextData } from './context.mjs';
import { createResult, getError, InboxError, fail } from './errors.mjs';
import { cloneJson, fingerprint, parseJson } from './json.mjs';
import { executeOperation, isMutationOperation } from './operations.mjs';
import { getMessageKey } from './outbox.mjs';
import { getSchema as getSchemaData, normalizeInput } from './schema.mjs';
import { createStore, openStore, schemaVersion } from './storage.mjs';

export { parseJson, openStore, InboxError };
export { validateNotice, validateCommandNotice, validateActionResult, validateHandlerResult, validateHttpAcknowledgment } from './schema.mjs';
export const resolveClientContext = resolveContextData;
export const getSchemaDocument = getSchemaData;

/** Execute one public operation. Input is complete operation JSON; context is explicit. */
export async function execute(operation, input = {}, context = {}, options = {}) {
  const callStartedAt = performanceHooks.performance.now();
  const callBudget = { deadlineAtMonotonic: callStartedAt + (context?.deadlineMs ?? context?.context?.deadlineMs ?? (operation === 'stepEngine' ? 60000 : 30000)) };
  let instanceId = null;
  let store;
  let ownsStore = false;
  let normalizedInput;
  let result;

  try {
    result = await executeRequest();
  } catch (error) {
    if (ownsStore) closeStoreAfterFailure(store);
    throw error;
  }

  return ownsStore ? closeOwnedStore(store, result, normalizedInput) : result;

  async function executeRequest() {
    try {
      normalizedInput = normalizeInput(operation, input);
      if (operation === 'generateId') return createResult(operation, null, null, { id: crypto.randomUUID() });
      if (operation === 'getVersion') return createResult(operation, null, null, { productVersion: '0.1.0', apiVersion: 2, schemaVersions: [schemaVersion], storageDrivers: ['sqlite'] });
      if (operation === 'getSchema') return createResult(operation, null, null, getSchemaData(normalizedInput));
      if (operation === 'resolveContext') return createResult(operation, null, null, resolveContextData(normalizedInput, options));
      if (operation === 'migrateInstance' || operation === 'restoreInstance') {
        validateContext(context, operation);
        const maintenance = await import('./maintenance.mjs');
        const data = maintenance[operation](normalizedInput, { ...options, ...callBudget, deadlineMs: context.deadlineMs ?? context.context?.deadlineMs });
        return createResult(operation, data.instance.instanceId, null, data);
      }
      validateContext(context, operation);
      if (operation === 'createInstance') {
        const instance = createStore(normalizedInput, { ...options, ...callBudget, deadlineMs: context.deadlineMs });
        return createResult(operation, instance.instanceId, null, instance);
      }
      store = context.read && context.transact ? context : (options.openStore ?? openStore)(context, operation === 'stepEngine' ? {} : callBudget);
      ownsStore = store !== context;
      instanceId = store.instanceId ?? store.read((state) => state.instance.instanceId, operation === 'stepEngine' ? {} : callBudget);
      const operationContext = { ...store.context, now: getNow(options), recipientAvailability: options.recipientAvailability };
      if (operation === 'runEngine') fail('INVALID_INPUT', 'Use runEngine(context, input) or startEngine(context, input) to obtain a stoppable engine handle.');
      if (operation === 'serveTransport') fail('INVALID_INPUT', 'Use serveTransport(context, input) or startTransportServer(context, input) to obtain a stoppable server handle.');
      if (operation === 'stepEngine') {
        const engine = await import('./engine.mjs');
        const data = await engine.stepEngine(store, normalizedInput, { ...options, deadlineMs: context.deadlineMs ?? 60000 });
        return createResult(operation, instanceId, null, data);
      }
      if (['getEngineStatus', 'getNotificationStatus', 'listNotificationAttempts'].includes(operation)) {
        const notification = await import('./notification.mjs');
        const data = store.read((state) => {
          if (operation === 'getEngineStatus') return notification.getEngineStatus(state, Date.parse(operationContext.now));
          if (operation === 'getNotificationStatus') return notification.getNotificationStatus(state, normalizedInput, Date.parse(operationContext.now));
          return notification.listNotificationAttempts(state, normalizedInput, Date.parse(operationContext.now));
        }, callBudget);
        return createResult(operation, instanceId, null, data);
      }
      if (isMutationOperation(operation)) {
        const result = store.transact((state) => {
          const digest = fingerprint({ operation, instanceId, input: normalizedInput });
          const savedMutation = Object.hasOwn(state.mutations, normalizedInput.requestId) ? state.mutations[normalizedInput.requestId] : null;
          if (savedMutation) {
            if (savedMutation.digest !== digest) fail('INTENT_CONFLICT', 'Request ID is already bound to a different operation intent.');
            return { ...structuredClone(savedMutation.result), replayed: true };
          }
          const candidate = cloneMutationState(state, operation, normalizedInput);
          let result;
          try {
            const data = executeOperation(candidate, operation, normalizedInput, operationContext);
            Object.assign(state, candidate);
            result = createResult(operation, instanceId, normalizedInput.requestId, data);
          } catch (error) {
            if (!(error instanceof InboxError) || error.retryable || error.outcome !== 'noEffect') throw error;
            result = createResult(operation, instanceId, normalizedInput.requestId, null, getError(error));
          }
          Object.defineProperty(state.mutations, normalizedInput.requestId, { value: { digest, result }, enumerable: true, writable: true, configurable: true });
          options.fault?.('beforeMutationCommit');
          return result;
        }, callBudget);
        options.fault?.('afterMutationCommit');
        store.signalChanges?.();
        return result;
      }
      const isWrite = operation === 'sendMessage' || operation === 'createInbox';
      const data = store[isWrite ? 'transact' : 'read']((state) => executeOperation(state, operation, normalizedInput, operationContext), callBudget);
      if (isWrite) {
        options.fault?.('afterAcceptanceCommit');
        store.signalChanges?.();
      }
      return createResult(operation, instanceId, operation === 'getMutationStatus' ? normalizedInput.requestId : null, data);
    } catch (error) {
      const operationError = getError(error);
      if (operationError.outcome !== 'noEffect') {
        if (operation === 'sendMessage' && normalizedInput?.messageId) operationError.details.statusQuery = { operation: 'getSendStatus', input: { messageId: normalizedInput.messageId } };
        else if (normalizedInput?.requestId) operationError.details.statusQuery = { operation: 'getMutationStatus', input: { requestId: normalizedInput.requestId } };
      }
      return createResult(operation, instanceId, normalizedInput?.requestId ?? null, null, operationError);
    }
  }
}

/** Lazily yield bounded page envelopes. Selection is captured on the first advance. */
export async function* iteratePages(operation, input = {}, context = {}, options = {}) {
  let pageInput;
  let iterationContext;
  let maxPages;

  try {
    if (!['listInboxes', 'listMessages', 'listNotificationAttempts', 'listOutgoingMessages'].includes(operation)) {
      fail('INVALID_INPUT', 'Page iteration requires a paginated read operation.');
    }

    const iterationOptions = cloneJson(options);

    if (!iterationOptions || typeof iterationOptions !== 'object' || Array.isArray(iterationOptions)
      || Object.keys(iterationOptions).some((name) => name !== 'maxPages')) {
      fail('INVALID_INPUT', 'Page iteration options only support maxPages.');
    }

    if (Object.hasOwn(iterationOptions, 'maxPages')
      && (!Number.isSafeInteger(iterationOptions.maxPages) || iterationOptions.maxPages < 1)) {
      fail('INVALID_INPUT', 'maxPages must be a positive safe integer.');
    }

    maxPages = iterationOptions.maxPages ?? Infinity;
    pageInput = normalizeInput(operation, input);
    iterationContext = context && typeof context === 'object' && !(context.read && context.transact)
      ? { ...context } : context;
  } catch (error) {
    yield createResult(operation, null, null, null, getError(error));
    return;
  }

  for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
    const result = await execute(operation, pageInput, iterationContext);
    const completed = !result.ok || result.data.nextCursor === null;
    const nextCursor = result.ok ? result.data.nextCursor : null;

    if (!completed) {
      pageInput = Object.hasOwn(pageInput, 'inboxId')
        ? { inboxId: pageInput.inboxId, cursor: nextCursor }
        : { cursor: nextCursor };
    }

    yield result;

    if (completed) return;
  }
}

export async function startTransportServer(context, input, options = {}) {
  const normalizedInput = normalizeInput('serveTransport', input);
  validateContext(context, 'runEngine');
  const store = context.read && context.transact ? context : (options.openStore ?? openStore)(context);
  const ownsStore = store !== context;

  try {
    const transport = await import('./transport.mjs');
    const handle = await transport.startTransportServer(store, normalizedInput, options);
    return { ...handle, completion: handle.completion.finally(() => { if (ownsStore) store.close(); }) };
  } catch (error) {
    if (ownsStore) store.close();
    throw error;
  }
}

/** Foreground engine lifecycle is deliberately distinct from a bounded call. */
export async function startEngine(context, input = {}, options = {}) {
  const normalizedInput = normalizeInput('runEngine', input);
  validateContext(context, 'runEngine');
  const store = context.read && context.transact ? context : (options.openStore ?? openStore)(context);
  const ownsStore = store !== context;
  const instanceId = store.instanceId ?? store.read((state) => state.instance.instanceId);
  try {
    const engine = await import('./engine.mjs');
    const handle = await engine.runEngine(store, normalizedInput, options);
    const completion = handle.completion.then(
      (data) => createResult('runEngine', instanceId, null, data),
      (error) => createResult('runEngine', instanceId, null, null, getError(error)),
    ).then((result) => ownsStore ? closeOwnedStore(store, result) : result, (error) => {
      if (ownsStore) closeStoreAfterFailure(store);
      throw error;
    });

    return {
      started: handle.started,
      stop(reason = 'requested') {
        handle.stop(reason);
        return completion;
      },
      completion,
    };
  } catch (error) {
    if (ownsStore) closeStoreAfterFailure(store);

    throw error;
  }
}

export const serveTransport = startTransportServer;
export const runEngine = startEngine;
export const generateId = (input = {}) => execute('generateId', input);
export const getSchema = (input = {}) => execute('getSchema', input);
export const resolveContext = (input = {}, options = {}) => execute('resolveContext', input, {}, options);
export const getVersion = (input = {}) => execute('getVersion', input);
export const createInstance = (input, options = {}) => execute('createInstance', input, {}, options);
export const migrateInstance = (input) => execute('migrateInstance', input);
export const restoreInstance = (input) => execute('restoreInstance', input);
export const getInstance = (context, input = {}) => execute('getInstance', input, context);
export const setInstanceSettings = (context, input) => execute('setInstanceSettings', input, context);
export const getMutationStatus = (context, input) => execute('getMutationStatus', input, context);
export const createInbox = (context, input) => execute('createInbox', input, context);
export const getInbox = (context, input) => execute('getInbox', input, context);
export const listInboxes = (context, input = {}) => execute('listInboxes', input, context);
export const sendMessage = (context, input) => execute('sendMessage', input, context);
export const listOutgoingMessages = (context, input) => execute('listOutgoingMessages', input, context);
export const getOutgoingMessage = (context, input) => execute('getOutgoingMessage', input, context);
export const cancelOutgoingMessage = (context, input) => execute('cancelOutgoingMessage', input, context);
export const pruneOutgoingMessage = (context, input) => execute('pruneOutgoingMessage', input, context);
export const configurePeer = (context, input) => execute('configurePeer', input, context);
export const getPeer = (context, input) => execute('getPeer', input, context);
export const getSendStatus = (context, input) => execute('getSendStatus', input, context);
export const listMessages = (context, input) => execute('listMessages', input, context);
export const getMessage = (context, input) => execute('getMessage', input, context);
export const resolveReply = (context, input) => execute('resolveReply', input, context);
export const setReadState = (context, input) => execute('setReadState', input, context);
export const setPlacement = (context, input) => execute('setPlacement', input, context);
export const deleteMessages = (context, input) => execute('deleteMessages', input, context);
export const setNotificationMode = (context, input) => execute('setNotificationMode', input, context);
export const setFocus = (context, input) => execute('setFocus', input, context);
export const getRoute = (context, input) => execute('getRoute', input, context);
export const configureRoute = (context, input) => execute('configureRoute', input, context);
export const setRouteEnabled = (context, input) => execute('setRouteEnabled', input, context);
export const retryNotifications = (context, input) => execute('retryNotifications', input, context);
export const signalNotificationReady = (context, input) => execute('signalNotificationReady', input, context);
export const resolveNotificationHold = (context, input) => execute('resolveNotificationHold', input, context);
export const getNotificationStatus = (context, input) => execute('getNotificationStatus', input, context);
export const listNotificationAttempts = (context, input) => execute('listNotificationAttempts', input, context);
export const getEngineStatus = (context, input = {}) => execute('getEngineStatus', input, context);
export const stepEngine = (context, input = {}, options = {}) => execute('stepEngine', input, context, options);

function closeStoreAfterFailure(store) {
  try { store.close(); }
  catch { /* Cleanup cannot replace the primary failure. */ }
}

function closeOwnedStore(store, result, input = {}) {
  try {
    store.close();
  } catch (error) {
    if (!result.ok) return result;

    const cleanupError = getError(error);
    const isEngineOperation = ['stepEngine', 'runEngine'].includes(result.operation);
    const isWriteOperation = isEngineOperation || isMutationOperation(result.operation)
      || ['createInbox', 'sendMessage'].includes(result.operation);

    cleanupError.outcome = isWriteOperation ? 'unknown' : 'noEffect';
    cleanupError.details = { ...cleanupError.details, phase: 'cleanup', cleanupOperation: 'closeStore' };

    if (isEngineOperation) {
      cleanupError.details.statusOperation = 'getEngineStatus';
      cleanupError.details.acquisitionOutcome = 'committed';
      cleanupError.details.engineObservation = result.data.engineObservation;
      cleanupError.details.uncertainAttemptIds = result.data.uncertainAttemptIds;
    } else if (result.operation === 'sendMessage') {
      cleanupError.details.statusQuery = { operation: 'getSendStatus', input: { messageId: input.messageId } };
    } else if (isMutationOperation(result.operation)) {
      cleanupError.details.statusQuery = { operation: 'getMutationStatus', input: { requestId: result.requestId } };
    } else if (result.operation === 'createInbox') {
      cleanupError.details.statusQuery = { operation: 'getInbox', input: { inboxId: input.inboxId } };
    }

    return createResult(result.operation, result.instanceId, result.requestId, null, cleanupError, result.replayed);
  }

  return result;
}

function getNow(options) {
  const now = typeof options.clock === 'function' ? options.clock() : options.clock?.now?.() ?? Date.now();
  return new Date(now).toISOString();
}

function cloneMutationState(state, operation, input) {
  const candidate = { ...state, bodies: structuredClone(state.bodies ?? {}), bodySizes: { ...state.bodySizes } };

  if (state.loadBody) Object.defineProperty(candidate, 'loadBody', Object.getOwnPropertyDescriptor(state, 'loadBody'));

  let collection;
  let key;

  if (['setReadState', 'setPlacement', 'deleteMessages'].includes(operation)
    || (operation === 'setNotificationMode' && input.scope.kind === 'messages')) {
    const selection = operation === 'setNotificationMode' ? input.scope : input;
    const messages = state.messages[selection.inboxId] ?? {};
    const selectedMessages = Object.create(null, Object.getOwnPropertyDescriptors(messages));

    candidate.messages = Object.create(null, Object.getOwnPropertyDescriptors(state.messages));
    candidate.messages[selection.inboxId] = selectedMessages;

    for (const messageId of selection.messageIds) {
      const messageKey = getMessageKey(state, selection.originInstanceId, messageId);

      if (Object.hasOwn(messages, messageKey)) selectedMessages[messageKey] = structuredClone(messages[messageKey]);
    }

    return candidate;
  }

  if (operation === 'setInstanceSettings') {
    candidate.instance = structuredClone(state.instance);
    return candidate;
  }

  if (operation === 'setFocus' || operation === 'setNotificationMode') {
    collection = 'inboxes';
    key = input.inboxId ?? input.scope.inboxId;
  } else if (['configureRoute', 'setRouteEnabled', 'retryNotifications', 'signalNotificationReady', 'resolveNotificationHold'].includes(operation)) {
    collection = 'routes';
    key = input.inboxId;
  } else if (['cancelOutgoingMessage', 'pruneOutgoingMessage'].includes(operation)) {
    collection = 'sends';
    key = input.messageId;
  } else if (operation === 'configurePeer') {
    collection = 'peers';
    key = input.instanceId;
  } else {
    const fallback = structuredClone(state);

    if (state.loadBody) Object.defineProperty(fallback, 'loadBody', Object.getOwnPropertyDescriptor(state, 'loadBody'));
    return fallback;
  }

  candidate[collection] = Object.create(null, Object.getOwnPropertyDescriptors(state[collection] ?? {}));
  if (Object.hasOwn(state[collection] ?? {}, key)) candidate[collection][key] = structuredClone(state[collection][key]);
  return candidate;
}

function validateContext(context, operation) {
  if (context?.read && context?.transact) return;
  if (!context || typeof context !== 'object') fail('INVALID_INPUT', 'Explicit instance context must be an object.');
  const deadlineMs = context.deadlineMs;
  if (operation === 'runEngine' && deadlineMs !== undefined) fail('INVALID_INPUT', 'A foreground engine has no bounded call deadline.');
  if (deadlineMs !== undefined && (!Number.isInteger(deadlineMs) || deadlineMs < 100 || deadlineMs > (operation === 'stepEngine' ? 600000 : 300000))) fail('INVALID_INPUT', 'Invalid call deadline.');
}
