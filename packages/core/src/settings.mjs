import { fail } from './errors.mjs';

export const defaults = {
  limits: { bodyBytes: 1048576, recipientCount: 1000, selectionCount: 1000, pageSize: 100, pageSizeMax: 1000, retainedBodyBytes: 268435456, messageIdentityCount: 100000 },
  delivery: { parallelAttempts: 8, attemptDeadlineMs: 30000, retryBaseMs: 1000, retryMaximumMs: 300000, jitterMinimumRatio: 0.8, blockedCheckMs: 60000 },
  schedule: { eventTargetMs: 1000, reconcileIntervalMs: 5000, minimumIntervalMs: 5000, actionDeadlineMs: 30000, repeatDelaysMs: [30000, 60000, 120000], failureDelaysMs: [5000, 15000, 30000, 60000, 120000, 300000], jitterMinimumRatio: 0.8 },
  engine: { parallelAttempts: 8, coverageLimit: 1000, noticeBytesMax: 16384, outputBytesMax: 8192, attemptHistoryCount: 100 },
};

export const settingsRanges = {
  limits: { bodyBytes: [1, 16777216], recipientCount: [1, 10000], selectionCount: [1, 10000], pageSize: [1, 10000], pageSizeMax: [1, 10000], retainedBodyBytes: [1, 1099511627776], messageIdentityCount: [1, 10000000] },
  delivery: { parallelAttempts: [1, 256], attemptDeadlineMs: [100, 300000], retryBaseMs: [100, 3600000], retryMaximumMs: [100, 86400000], jitterMinimumRatio: [0.1, 1], blockedCheckMs: [1000, 3600000] },
  schedule: { eventTargetMs: [1, 60000], reconcileIntervalMs: [100, 300000], minimumIntervalMs: [100, 3600000], actionDeadlineMs: [100, 300000], jitterMinimumRatio: [0.1, 1] },
  engine: { parallelAttempts: [1, 256], coverageLimit: [1, 10000], noticeBytesMax: [1024, 65536], outputBytesMax: [1024, 65536], attemptHistoryCount: [1, 10000] },
};

export function mergeSettings(current, patch = {}) {
  const settings = structuredClone(current);
  for (const [section, values] of Object.entries(patch)) {
    if (!Object.hasOwn(defaults, section) || !values || typeof values !== 'object' || Array.isArray(values)) fail('CONFIG_INVALID', 'Unknown settings section.');
    settings[section] = { ...settings[section], ...values };
  }
  validateSettings(settings);
  return settings;
}

export function validateSettings(settings) {
  for (const [section, values] of Object.entries(settings)) {
    if (!Object.hasOwn(defaults, section)) fail('CONFIG_INVALID', 'Unknown settings section.');
    for (const [key, value] of Object.entries(values)) {
      if (!Object.hasOwn(defaults[section], key)) fail('CONFIG_INVALID', `Unknown setting ${section}.${key}.`);
      if (key === 'repeatDelaysMs' || key === 'failureDelaysMs') {
        if (!Array.isArray(value) || value.length < 1 || value.length > 16 || value.some((delay, index) => !Number.isInteger(delay) || delay < 100 || delay > 86400000 || (index > 0 && delay < value[index - 1]))) fail('CONFIG_INVALID', `Invalid ${key}.`);
        continue;
      }
      const range = settingsRanges[section][key];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < range[0] || value > range[1] || (key !== 'jitterMinimumRatio' && !Number.isInteger(value))) fail('CONFIG_INVALID', `Invalid ${section}.${key}.`);
    }
  }
  if (settings.limits.pageSize > settings.limits.pageSizeMax) fail('CONFIG_INVALID', 'Page size exceeds the page maximum.');
  if (settings.delivery.retryBaseMs > settings.delivery.retryMaximumMs) fail('CONFIG_INVALID', 'Delivery retry base exceeds its maximum.');
  return settings;
}

export function getEffectiveSchedule(state, route) {
  return { ...state.instance.settings.schedule, ...route?.scheduleOverrides };
}
