import * as crypto from 'node:crypto';

import { fail } from './errors.mjs';

export function parseJson(content) {
  if (typeof content !== 'string') fail('INVALID_INPUT', 'JSON input must be UTF-8 text.');

  let offset = 0;

  function skipWhitespace() {
    while (/[\x20\x09\x0a\x0d]/.test(content[offset] ?? '\0')) offset += 1;
  }

  function parseValue(depth = 0) {
    skipWhitespace();
    if (depth > 256) fail('INVALID_INPUT', 'JSON nesting exceeds 256 levels.');

    const token = content[offset];
    if (token === '"') return parseString();
    if (token === '{') {
      offset += 1;
      const value = Object.create(null);
      skipWhitespace();
      if (content[offset] === '}') { offset += 1; return value; }

      while (true) {
        skipWhitespace();
        if (content[offset] !== '"') fail('INVALID_INPUT', 'Expected a JSON object key.');
        const key = parseString();
        if (Object.hasOwn(value, key)) fail('INVALID_INPUT', 'Duplicate JSON object key.');
        skipWhitespace();
        if (content[offset++] !== ':') fail('INVALID_INPUT', 'Expected a JSON colon.');
        value[key] = parseValue(depth + 1);
        skipWhitespace();
        const separator = content[offset++];
        if (separator === '}') return value;
        if (separator !== ',') fail('INVALID_INPUT', 'Expected a JSON object separator.');
      }
    }

    if (token === '[') {
      offset += 1;
      const values = [];
      skipWhitespace();
      if (content[offset] === ']') { offset += 1; return values; }
      while (true) {
        values.push(parseValue(depth + 1));
        skipWhitespace();
        const separator = content[offset++];
        if (separator === ']') return values;
        if (separator !== ',') fail('INVALID_INPUT', 'Expected a JSON array separator.');
      }
    }

    for (const [literal, value] of [['true', true], ['false', false], ['null', null]]) {
      if (!content.startsWith(literal, offset)) continue;
      offset += literal.length;
      return value;
    }

    const numberToken = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(content.slice(offset));
    if (!numberToken) fail('INVALID_INPUT', 'Invalid JSON value.');
    offset += numberToken[0].length;
    const value = Number(numberToken[0]);
    validateNumber(value);
    return value;
  }

  function parseString() {
    const start = offset++;
    let escaped = false;
    while (offset < content.length) {
      const character = content[offset++];
      if (escaped) { escaped = false; continue; }
      if (character === '\\') { escaped = true; continue; }
      if (character !== '"') continue;
      let value;
      try { value = JSON.parse(content.slice(start, offset)); }
      catch { fail('INVALID_INPUT', 'Invalid JSON string.'); }
      validateString(value);
      return value;
    }
    fail('INVALID_INPUT', 'Unterminated JSON string.');
  }

  const value = parseValue();
  skipWhitespace();
  if (offset !== content.length) fail('INVALID_INPUT', 'JSON input must contain exactly one value.');
  return value;
}

export function canonicalize(value, ancestors = new Set(), depth = 0) {
  if (depth > 256) fail('INVALID_INPUT', 'JSON nesting exceeds 256 levels.');
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') { validateString(value); return JSON.stringify(value); }
  if (typeof value === 'number') { validateNumber(value); return JSON.stringify(value); }
  if (typeof value !== 'object') fail('INVALID_INPUT', 'Only JSON-compatible values are supported.');
  if (ancestors.has(value)) fail('INVALID_INPUT', 'Cyclic JSON values are not supported.');
  ancestors.add(value);

  try {
    if (Array.isArray(value)) {
      const values = [];
      for (let index = 0; index < value.length; index += 1) values.push(canonicalize(value[index], ancestors, depth + 1));
      return `[${values.join(',')}]`;
    }

    if (![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length) {
      fail('INVALID_INPUT', 'Only plain JSON objects are supported.');
    }

    return `{${Object.keys(value).sort().map((key) => {
      validateString(key);
      return `${JSON.stringify(key)}:${canonicalize(value[key], ancestors, depth + 1)}`;
    }).join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

export function fingerprint(value) {
  return crypto.createHash('sha256').update(canonicalize(value)).digest('hex');
}

export function cloneJson(value) {
  return parseJson(canonicalize(value));
}

function validateNumber(value) {
  if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
    fail('INVALID_INPUT', 'JSON numbers must be finite binary64 values with integers in the safe range. Encode precision-sensitive values as strings.');
  }
}

function validateString(value) {
  if (!value.isWellFormed()) fail('INVALID_INPUT', 'JSON strings must contain valid Unicode scalar values.');
}
