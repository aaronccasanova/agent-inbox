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
  assert.equal(Object.keys(schema.operations).length, 40);
  for (const operation of ['signalNotificationReady', 'resolveNotificationHold', 'startEngine', 'stepEngine', 'listNotificationAttempts', 'listOutboxMessages', 'getOutboxMessage', 'cancelOutboxMessage', 'pruneOutboxMessage', 'configurePeer', 'getPeer', 'startTransportServer', 'restoreInstance']) assert.ok(schema.operations[operation], operation);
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
  await fixture.call('createMailbox', { mailboxId: 'recipient' });
  for (const input of [
    { body: NaN }, { body: Infinity }, { body: undefined }, { body: 'x', quiet: true, bypassFocus: true },
    { body: 'x', unknown: true }, { body: 'x', recipientAddresses: [] }, { body: 'x', senderMailboxId: 42 },
  ]) {
    const result = await fixture.call('sendMessage', { messageId: 'message', recipientAddresses: [{ instanceId: 'test-instance', mailboxId: 'recipient' }], ...input });
    assert.equal(result.ok, false);
  }
  assert.equal((await fixture.call('getSendStatus', { messageId: 'message' })).data.found, false);
  assert.equal((await fixture.call('listInboxMessages', { mailboxId: 'recipient' })).data.items.length, 0);
  assert.equal((await fixture.call('setFocus', { requestId: 'focus', mailboxId: 'recipient', enabled: null })).error.code, 'INVALID_INPUT');
  assert.equal((await fixture.call('setNotificationMode', { requestId: 'mode', scope: { kind: 'mailbox', mailboxId: 'recipient' }, notificationMode: { mode: 'active' }, expectedRevisions: {} })).error.code, 'INVALID_INPUT');
});

test.test('Engine observations require a nullable reconciliation epoch', async (testContext) => {
  const fixture = await createFixture(testContext);
  const status = await fixture.call('getEngineStatus');
  const schema = getSchema().operations.getEngineStatus.result;

  assert.equal(status.data.lastReconciliationOwnerEpoch, null);
  validateSchema(status, schema);

  delete status.data.lastReconciliationOwnerEpoch;
  assert.throws(() => validateSchema(status, schema), { code: 'INVALID_INPUT' });

  status.data.lastReconciliationOwnerEpoch = '9007199254740993';
  validateSchema(status, schema);

  status.data.lastReconciliationOwnerEpoch = 1;
  assert.throws(() => validateSchema(status, schema), { code: 'INVALID_INPUT' });
});

test.test('Core sends take qualified recipient and reply addresses and preserve opaque body fields', async (testContext) => {
  const fixture = await createFixture(testContext);
  const mailboxId = 'inbox';
  const address = { instanceId: fixture.input.instanceId, mailboxId };
  const body = { inbox: 'outbox', message: 'mailbox', messageId: 'private' };
  const input = { messageId: 'mail', body };
  const created = await fixture.call('createMailbox', { mailboxId });

  assert.equal(created.data.mailbox.mailboxId, mailboxId);
  for (const selection of [
    {}, { recipientAddresses: [mailboxId] }, { recipientAddresses: [{ mailboxId }] },
    { recipientAddresses: [address], replyAddress: mailboxId },
    { recipientAddresses: [address], replyMailboxId: mailboxId },
  ]) {
    const rejected = await fixture.call('sendMessage', { ...input, ...selection });
    assert.equal(rejected.error.code, 'INVALID_INPUT');
  }

  const sent = await fixture.call('sendMessage', { ...input, recipientAddresses: [address], replyAddress: address });
  assert.equal(sent.data.overall, 'accepted');
  const received = await fixture.call('getInboxMessage', { mailboxId, messageId: input.messageId });
  assert.equal(received.data.metadata.senderMailboxId, mailboxId);
  assert.equal(received.data.metadata.replyMailboxId, mailboxId);
  assert.deepEqual(received.data.body, body);
});
