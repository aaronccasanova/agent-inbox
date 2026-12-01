export class InboxError extends Error {
  constructor(code, message, details = {}, retryable = false, outcome = 'noEffect') {
    super(message);
    this.name = 'InboxError';
    this.code = code;
    this.details = details;
    this.retryable = retryable;
    this.outcome = outcome;
  }
}

export function fail(code, message, details) {
  throw new InboxError(code, message, details);
}

export function getError(error) {
  if (error instanceof InboxError) {
    return { code: error.code, message: error.message, retryable: error.retryable, outcome: error.outcome, details: error.details };
  }

  return { code: 'INTERNAL_ERROR', message: 'An internal operation failed. Preserve the original request identity.', retryable: false, outcome: 'unknown', details: {} };
}

export function createResult(operation, instanceId, requestId, data, error = null, replayed = false) {
  return { version: 1, operation, instanceId: instanceId ?? null, requestId: requestId ?? null, ok: error === null, data: error ? null : structuredClone(data), error: error ? structuredClone(error) : null, replayed };
}
