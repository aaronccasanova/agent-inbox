import * as assert from 'node:assert/strict';
import * as test from 'node:test';

import { execute } from '../packages/core/src/index.mjs';
import { canonicalize, fingerprint, parseJson } from '../packages/core/src/json.mjs';
import { getSchema, normalizeInput, validateSchema } from '../packages/core/src/schema.mjs';

import { createFixture } from './helpers.mjs';

test.test('S14-S17 strict JSON profile rejects lossy or ambiguous values and preserves JCS equivalence', () => {
  for (const content of ['{"x":1,"x":2}', '{"x":{"a":0,"a":1}}', '"\\ud800"', '"\\udfff"', '9007199254740993', '9.007199254740993e15', '1e400', '[1,]', 'true false', '01', '{"a":NaN}']) assert.throws(() => parseJson(content), { code: 'INVALID_INPUT' }, content);
  for (const value of [NaN, Infinity, undefined, { value: undefined }, new Date(), 1n, [undefined], '\ud800', 9007199254740992]) assert.throws(() => canonicalize(value), { code: 'INVALID_INPUT' });
  assert.equal(canonicalize(parseJson('{"z":-0,"a":[1.0,"\ud83d\ude00",1e-7]}')), '{"a":[1,"😀",1e-7],"z":0}');
  assert.equal(fingerprint({ z: -0, a: [1] }), fingerprint({ a: [1], z: 0 }));
  assert.notEqual(fingerprint(['é']), fingerprint(['é']));
  assert.notEqual(fingerprint([1, 2]), fingerprint([2, 1]));
  const hostile = parseJson('{"__proto__":{"polluted":true},"constructor":2}');
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(hostile.constructor, 2);
});

test.test('C01 complete machine-readable schemas close request shapes and expose each required API', async () => {
  const schema = getSchema();
  assert.equal(Object.keys(schema.operations).length, 41);
  for (const operation of ['signalNotificationReady', 'resolveNotificationHold', 'runEngine', 'stepEngine', 'listNotificationAttempts', 'listOutgoingMessages', 'getOutgoingMessage', 'cancelOutgoingMessage', 'pruneOutgoingMessage', 'configurePeer', 'getPeer', 'serveTransport', 'migrateInstance', 'restoreInstance']) assert.ok(schema.operations[operation], operation);
  for (const [operation, shapes] of Object.entries(schema.operations)) {
    assert.equal(shapes.input.$schema, 'https://json-schema.org/draft/2020-12/schema');
    assert.equal(shapes.input.additionalProperties, false);
    assert.equal(shapes.result.properties.operation.const, operation);
    assert.throws(() => normalizeInput(operation, { unknown: true }), { code: 'INVALID_INPUT' });
  }
  const result = await execute('getSchema', {});
  validateSchema(result, schema.operations.getSchema.result);
  assert.equal((await execute('getSchema', { operation: 'unknown' })).error.code, 'INVALID_INPUT');
});

test.test('S16 invalid envelopes and control shapes have no recipient effects', async (testContext) => {
  const fixture = await createFixture(testContext);
  await fixture.call('createInbox', { inboxId: 'recipient' });
  for (const input of [
    { body: NaN }, { body: Infinity }, { body: undefined }, { body: 'x', quiet: true, bypassFocus: true },
    { body: 'x', unknown: true }, { body: 'x', recipientInboxIds: [] }, { body: 'x', senderInboxId: 42 },
  ]) {
    const result = await fixture.call('sendMessage', { messageId: 'message', recipientInboxIds: ['recipient'], ...input });
    assert.equal(result.ok, false);
  }
  assert.equal((await fixture.call('getSendStatus', { messageId: 'message' })).data.found, false);
  assert.equal((await fixture.call('listMessages', { inboxId: 'recipient' })).data.items.length, 0);
  assert.equal((await fixture.call('setFocus', { requestId: 'focus', inboxId: 'recipient', enabled: null })).error.code, 'INVALID_INPUT');
  assert.equal((await fixture.call('setNotificationMode', { requestId: 'mode', scope: { kind: 'inbox', inboxId: 'recipient' }, notificationMode: { mode: 'active' }, expectedRevisions: {} })).error.code, 'INVALID_INPUT');
});

test.test('Engine observations accept missing or unknown reconciliation epochs and validate recorded epochs', async (testContext) => {
  const fixture = await createFixture(testContext);
  const status = await fixture.call('getEngineStatus');
  const schema = getSchema().operations.getEngineStatus.result;

  assert.equal(status.data.lastReconciliationOwnerEpoch, null);
  validateSchema(status, schema);

  delete status.data.lastReconciliationOwnerEpoch;
  validateSchema(status, schema);

  status.data.lastReconciliationOwnerEpoch = '9007199254740993';
  validateSchema(status, schema);

  status.data.lastReconciliationOwnerEpoch = 1;
  assert.throws(() => validateSchema(status, schema), { code: 'INVALID_INPUT' });
});
