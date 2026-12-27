export class AgentMailError extends Error {
  constructor(code, message, details = {}, retryable = false, outcome = 'noEffect') {
    super(message);
    this.name = 'AgentMailError';
    this.code = code;
    this.details = details;
    this.retryable = retryable;
    this.outcome = outcome;
  }
}

export function fail(code, message, details) {
  throw new AgentMailError(code, message, details);
}

export function getError(error) {
  if (error instanceof AgentMailError) {
    return { code: error.code, message: error.message, retryable: error.retryable, outcome: error.outcome, details: error.details };
  }

  return { code: 'INTERNAL_ERROR', message: 'An internal operation failed. Preserve the original request identity.', retryable: false, outcome: 'unknown', details: {} };
}

export function createResult(operation, instanceId, requestId, data, error = null, replayed = false) {
  return { version: 2, operation, instanceId: instanceId ?? null, requestId: requestId ?? null, ok: error === null, data: error ? null : structuredClone(data), error: error ? structuredClone(error) : null, replayed };
}
