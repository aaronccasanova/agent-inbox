import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as test from 'node:test';

import { execute, iteratePages, openStore } from '../src/index.mjs';
import { acceptIncomingMessage, getIncomingReceipt, getOutboxEnvelope } from '../src/outbox.mjs';
import { getSchema, validateSchema } from '../src/schema.mjs';

const mutations = new Set(['setReadState', 'deleteInboxMessages', 'cancelOutboxMessage', 'pruneOutboxMessage', 'configurePeer', 'setInstanceSettings']);

test.test('Every new send requires an existing explicit or default sender and reports acceptance separately', async (testContext) => {
  const fixture = await createFixture(testContext);
  const input = { messageId: 'message', recipientAddresses: [{ instanceId: 'outbox-instance', mailboxId: 'receiver' }], body: 'content' };
  const noDefault = { instanceManifestFilePath: fixture.context.instanceManifestFilePath };

  assert.equal((await execute('sendMessage', input, noDefault)).error.code, 'SENDER_REQUIRED');
  assert.equal((await execute('sendMessage', { ...input, senderMailboxId: null }, fixture.context)).error.code, 'INVALID_INPUT');
  assert.equal((await execute('sendMessage', { ...input, senderMailboxId: 'absent' }, fixture.context)).error.code, 'MAILBOX_NOT_FOUND');
  assert.equal((await fixture.call('getSendStatus', { messageId: input.messageId })).found, false);

  const accepted = await fixture.call('sendMessage', input);

  assert.equal(accepted.overall, 'accepted');
  assert.equal(accepted.dispatchState, 'complete');
  assert.deepEqual(Object.keys(accepted).sort(), ['dispatchState', 'messageId', 'originInstanceId', 'overall', 'recipients', 'recordedAt']);

  const rejected = await fixture.call('sendMessage', { ...input, messageId: 'refused', recipientAddresses: [{ instanceId: 'outbox-instance', mailboxId: 'missing' }] });

  assert.equal(rejected.overall, 'rejected');
  assert.equal(rejected.dispatchState, 'complete');
  assert.equal(rejected.recipients[0].code, 'MAILBOX_NOT_FOUND');
});

test.test('Outbox content survives recipient deletion, reopen, and caller-independent discovery', async (testContext) => {
  const fixture = await createFixture(testContext);
  const body = { exact: ['first', null, { value: 17 }], text: 'retained outbox content' };
  const input = { messageId: 'message', recipientAddresses: [{ instanceId: 'outbox-instance', mailboxId: 'receiver' }, { instanceId: 'outbox-instance', mailboxId: 'sender' }], body, replyAddress: { instanceId: 'reply-instance', mailboxId: 'reply-mailbox' }, inReplyToMessageId: 'earlier', inReplyToOriginInstanceId: 'earlier-origin', quiet: true };

  const accepted = await fixture.call('sendMessage', input);

  await fixture.call('deleteInboxMessages', { mailboxId: 'receiver', messageIds: ['message'] });

  const status = await fixture.call('getSendStatus', { messageId: 'message' });
  const discovered = await fixture.call('listOutboxMessages', { mailboxId: 'sender' });

  assert.deepEqual(status.sendResult, accepted);
  assert.equal(JSON.stringify(status).includes(body.text), false);
  assert.equal(discovered.items.length, 1);
  assert.equal(discovered.items[0].messageId, 'message');
  assert.equal(Object.hasOwn(discovered.items[0], 'body'), false);

  const reopened = await execute('getOutboxMessage', { mailboxId: 'sender', messageId: 'message' }, fixture.context);

  assert.equal(reopened.ok, true);
  assert.deepEqual(reopened.data.body, body);
  assert.deepEqual(reopened.data.metadata.recipientAddresses, [{ instanceId: fixture.instanceId, mailboxId: 'receiver' }, { instanceId: fixture.instanceId, mailboxId: 'sender' }]);
  assert.deepEqual(reopened.data.metadata.replyAddress, input.replyAddress);
  assert.deepEqual(reopened.data.metadata.inReplyTo, { originInstanceId: 'earlier-origin', messageId: 'earlier' });
  assert.equal(reopened.data.metadata.quiet, true);
  assert.deepEqual(await fixture.call('sendMessage', input), accepted);
  assert.equal((await fixture.result('getInboxMessage', { mailboxId: 'receiver', messageId: 'message' })).error.code, 'MESSAGE_NOT_FOUND');
  assert.deepEqual((await fixture.call('getInboxMessage', { mailboxId: 'sender', messageId: 'message' })).body, body);
});

test.test('Unresolved outbox intent is complete and status queries cannot advance acceptance', async (testContext) => {
  const fixture = await createFixture(testContext);
  const input = { messageId: 'pending', recipientAddresses: [{ instanceId: 'outbox-instance', mailboxId: 'receiver' }, { instanceId: 'outbox-instance', mailboxId: 'missing' }], body: { recovery: 'without a recipient copy' } };
  const result = await execute('sendMessage', input, fixture.context, {
    recipientAvailability: (mailboxId) => mailboxId === 'receiver' ? { code: 'STORAGE_UNAVAILABLE', evidence: 'notAccepted' } : null,
  });

  assert.equal(result.ok, true);
  assert.equal(result.data.overall, 'unresolved');
  assert.equal(result.data.dispatchState, 'scheduled');
  assert.equal((await fixture.call('listInboxMessages', { mailboxId: 'receiver' })).items.length, 0);
  assert.deepEqual((await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'pending' })).body, input.body);

  await fixture.call('createMailbox', { mailboxId: 'missing' });

  for (let index = 0; index < 3; index += 1) assert.deepEqual((await fixture.call('getSendStatus', { messageId: 'pending' })).sendResult, result.data);
  assert.equal((await fixture.call('listInboxMessages', { mailboxId: 'receiver' })).items.length, 0);
  assert.equal((await fixture.result('pruneOutboxMessage', { mailboxId: 'sender', messageId: 'pending' })).error.code, 'OUTBOX_MESSAGE_ACTIVE');
  assert.equal((await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'pending' })).contentAvailable, true);
});

test.test('Cancellation is irreversible, revision checked, replayable, and permits metadata-only pruning', async (testContext) => {
  const fixture = await createFixture(testContext);
  const input = { messageId: 'pending', recipientAddresses: [{ instanceId: 'remote', mailboxId: 'receiver' }], body: 'cancelled content' };

  await fixture.call('sendMessage', input);

  const before = await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'pending' });
  const conflict = await fixture.result('cancelOutboxMessage', { mailboxId: 'sender', messageId: 'pending', expectedRevision: '999' });

  assert.equal(conflict.error.code, 'REVISION_CONFLICT');

  const cancellationInput = { requestId: 'cancel-once', mailboxId: 'sender', messageId: 'pending', expectedRevision: before.metadata.revision };
  const cancellation = await fixture.call('cancelOutboxMessage', cancellationInput);
  const pruned = await fixture.call('pruneOutboxMessage', { mailboxId: 'sender', messageId: 'pending' });
  const cancellationReplay = await fixture.result('cancelOutboxMessage', cancellationInput);

  assert.equal(cancellation.changed, true);
  assert.equal(cancellation.resources[0].kind, 'outboxMessage');
  assert.equal(pruned.changed, true);
  assert.equal(cancellationReplay.replayed, true);
  assert.deepEqual(cancellationReplay.data, cancellation);

  const history = await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'pending' });

  assert.equal(history.contentAvailable, false);
  assert.equal(history.body, null);
  assert.equal(history.metadata.dispatchState, 'cancelled');
  assert.equal(history.metadata.recipients[0].evidence, 'notAccepted');
  assert.equal(history.metadata.recipients[0].nextAttemptAt, null);

  const replay = await fixture.call('sendMessage', input);

  assert.equal(replay.dispatchState, 'cancelled');
  assert.equal((await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'pending' })).contentAvailable, false);
  assert.equal((await fixture.result('sendMessage', { ...input, body: 'different' })).error.code, 'INTENT_CONFLICT');
  assert.equal((await fixture.call('pruneOutboxMessage', { mailboxId: 'sender', messageId: 'pending' })).changed, false);
});

test.test('Pruning sender content preserves independent recipient content and duplicate prevention', async (testContext) => {
  const fixture = await createFixture(testContext);
  const input = { messageId: 'accepted', recipientAddresses: [{ instanceId: 'outbox-instance', mailboxId: 'receiver' }], body: 'independent retention' };

  await fixture.call('sendMessage', input);
  await fixture.call('pruneOutboxMessage', { mailboxId: 'sender', messageId: 'accepted' });

  assert.equal((await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'accepted' })).contentAvailable, false);
  assert.equal((await fixture.call('getInboxMessage', { mailboxId: 'receiver', messageId: 'accepted' })).body, input.body);

  await fixture.call('deleteInboxMessages', { mailboxId: 'receiver', messageIds: ['accepted'] });

  assert.equal((await fixture.call('sendMessage', input)).overall, 'accepted');
  assert.equal((await fixture.result('getInboxMessage', { mailboxId: 'receiver', messageId: 'accepted' })).error.code, 'MESSAGE_NOT_FOUND');
  assert.equal(fixture.store.read((state) => state.bodyBytesTotal), 0);
});

test.test('Outbox filters bind cursors, preserve empty pages, and exclude later sends', async (testContext) => {
  const fixture = await createFixture(testContext);

  await fixture.call('sendMessage', { messageId: 'first', recipientAddresses: [{ instanceId: 'outbox-instance', mailboxId: 'receiver' }], body: 'first' });
  await fixture.call('sendMessage', { messageId: 'second', recipientAddresses: [{ instanceId: 'remote', mailboxId: 'receiver' }], body: 'second' });

  const iterator = iteratePages('listOutboxMessages', { mailboxId: 'sender', dispatchState: 'blocked', limit: 1 }, fixture.context);
  const first = (await iterator.next()).value;

  assert.equal(first.ok, true);
  assert.deepEqual(first.data.items, []);
  assert.ok(first.data.nextCursor);
  assert.equal(first.data.upperPosition, '2');

  await fixture.call('sendMessage', { messageId: 'later', recipientAddresses: [{ instanceId: 'remote', mailboxId: 'receiver' }], body: 'later' });

  const changed = await fixture.result('listOutboxMessages', { mailboxId: 'sender', dispatchState: 'complete', cursor: first.data.nextCursor });

  assert.equal(changed.error.code, 'CURSOR_INVALID');
  assert.equal((await fixture.result('listOutboxMessages', { mailboxId: 'missing', cursor: first.data.nextCursor })).error.code, 'CURSOR_INVALID');
  assert.equal((await fixture.result('listOutboxMessages', { mailboxId: 'receiver', cursor: first.data.nextCursor })).error.code, 'CURSOR_INVALID');
  assert.equal((await fixture.result('listOutboxMessages', { mailboxId: 'missing', limit: 1000 })).error.code, 'MAILBOX_NOT_FOUND');

  const second = (await iterator.next()).value;

  assert.deepEqual(second.data.items.map((item) => item.messageId), ['second']);
  assert.equal(second.data.nextCursor, null);
  assert.equal(second.data.upperPosition, '2');
  assert.equal((await iterator.next()).done, true);
  assert.deepEqual((await fixture.call('listOutboxMessages', { mailboxId: 'sender', destination: { instanceId: 'remote', mailboxId: 'receiver' } })).items.map((item) => item.messageId), ['second', 'later']);
});

test.test('Qualified origin identity disambiguates lookup, controls, replies, notice membership, and receipt replay', async (testContext) => {
  const receiver = await createFixture(testContext, {}, 'receiver-instance');
  const first = await createFixture(testContext, {}, 'first-origin');
  const second = await createFixture(testContext, {}, 'second-origin');
  const firstEnvelope = await createRemoteEnvelope(first, receiver, 'same-id', 'first body');
  const secondEnvelope = await createRemoteEnvelope(second, receiver, 'same-id', 'second body');

  for (const envelope of [firstEnvelope, secondEnvelope]) receiver.store.transact((state) => acceptIncomingMessage(state, envelope, { now: '2030-01-01T00:00:00.000Z', authenticatedOriginInstanceId: envelope.originInstanceId }));

  const mailbox = await receiver.call('listInboxMessages', { mailboxId: 'receiver' });

  assert.deepEqual(mailbox.items.map((item) => item.originInstanceId), ['first-origin', 'second-origin']);
  assert.equal((await receiver.result('getInboxMessage', { mailboxId: 'receiver', messageId: 'same-id' })).error.code, 'MESSAGE_NOT_FOUND');
  assert.equal((await receiver.call('getInboxMessage', { mailboxId: 'receiver', originInstanceId: 'first-origin', messageId: 'same-id' })).body, 'first body');

  await receiver.call('setReadState', { mailboxId: 'receiver', originInstanceId: 'first-origin', messageIds: ['same-id'], readState: 'read' });

  assert.equal((await receiver.call('getInboxMessage', { mailboxId: 'receiver', originInstanceId: 'second-origin', messageId: 'same-id' })).metadata.readState, 'unread');
  assert.deepEqual(await receiver.call('resolveReply', { mailboxId: 'receiver', originInstanceId: 'first-origin', messageId: 'same-id' }), {
    recipientAddresses: [{ instanceId: 'first-origin', mailboxId: 'sender' }], inReplyToMessageId: 'same-id', inReplyToOriginInstanceId: 'first-origin',
  });

  receiver.store.transact((state) => { state.attempts.notice = { mailboxId: 'receiver', coverage: [{ originInstanceId: 'second-origin', messageId: 'same-id', position: '2' }] }; });

  assert.deepEqual((await receiver.call('listInboxMessages', { mailboxId: 'receiver', noticeId: 'notice' })).items.map((item) => item.originInstanceId), ['second-origin']);

  await receiver.call('deleteInboxMessages', { mailboxId: 'receiver', originInstanceId: 'first-origin', messageIds: ['same-id'] });

  const receipt = receiver.store.transact((state) => acceptIncomingMessage(state, firstEnvelope, { now: '2031-01-01T00:00:00.000Z' }));

  assert.equal(receipt.acceptedAt, '2030-01-01T00:00:00.000Z');
  assert.equal((await receiver.result('getInboxMessage', { mailboxId: 'receiver', originInstanceId: 'first-origin', messageId: 'same-id' })).error.code, 'MESSAGE_NOT_FOUND');
  assert.equal((await receiver.call('getInboxMessage', { mailboxId: 'receiver', originInstanceId: 'second-origin', messageId: 'same-id' })).body, 'second body');
});

test.test('Receiver stores definitive refusals, rejects changed origin intent, and validates envelope boundaries', async (testContext) => {
  const sender = await createFixture(testContext, {}, 'origin');
  const receiver = await createFixture(testContext, {}, 'destination');
  const envelope = await createRemoteEnvelope(sender, receiver, 'refused', 'body', 'missing');
  const receipt = receiver.store.transact((state) => acceptIncomingMessage(state, envelope, { now: '2030-01-01T00:00:00.000Z' }));

  assert.equal(receipt.status, 'rejected');
  await receiver.call('createMailbox', { mailboxId: 'missing' });
  assert.deepEqual(receiver.store.transact((state) => acceptIncomingMessage(state, envelope, { now: '2031-01-01T00:00:00.000Z' })), receipt);
  assert.equal((await receiver.call('listInboxMessages', { mailboxId: 'missing' })).items.length, 0);
  assert.deepEqual(receiver.store.read((state) => getIncomingReceipt(state, { originInstanceId: 'origin', messageId: 'refused', mailboxId: 'missing', digest: envelope.digest })), receipt);
  assert.throws(() => receiver.store.read((state) => getIncomingReceipt(state, { originInstanceId: 'origin', messageId: 'refused', mailboxId: 'receiver', digest: 'changed' })), { code: 'INTENT_CONFLICT' });
  assert.throws(() => receiver.store.transact((state) => acceptIncomingMessage(state, { ...envelope, digest: 'changed' }, { now: '2030-01-01T00:00:00.000Z' })), { code: 'INTENT_CONFLICT' });
  assert.throws(() => receiver.store.transact((state) => acceptIncomingMessage(state, envelope, { now: '2030-01-01T00:00:00.000Z', authenticatedOriginInstanceId: 'wrong' })), { code: 'ORIGIN_MISMATCH' });
});

test.test('Capacity refuses new commitments atomically while preserving bodies, receipts, and same-ID replay', async (testContext) => {
  const fixture = await createFixture(testContext, { limits: { retainedBodyBytes: 8, messageIdentityCount: 2 } });
  const input = { messageId: 'first', recipientAddresses: [{ instanceId: 'outbox-instance', mailboxId: 'receiver' }], body: '123456' };

  const accepted = await fixture.call('sendMessage', input);

  assert.equal(fixture.store.read((state) => state.bodyBytesTotal), 8);
  const refused = await fixture.result('sendMessage', { ...input, messageId: 'too-large', body: 'other' });

  assert.equal(refused.error.code, 'CAPACITY_EXCEEDED');
  assert.equal((await fixture.call('getSendStatus', { messageId: 'too-large' })).found, false);
  assert.deepEqual(await fixture.call('sendMessage', input), accepted);

  const sameBody = await fixture.call('sendMessage', { ...input, messageId: 'second' });

  assert.equal(sameBody.overall, 'accepted');
  assert.equal(sameBody.overall, 'accepted');
  assert.equal(sameBody.recipients[0].code, null);
  assert.equal(fixture.store.read((state) => state.bodyBytesTotal), 8);
  assert.equal((await fixture.result('sendMessage', { ...input, messageId: 'third' })).error.code, 'CAPACITY_EXCEEDED');
  assert.equal((await fixture.call('getInboxMessage', { mailboxId: 'receiver', messageId: 'first' })).body, input.body);
});

test.test('Identity quota counts one qualified message across outbox and multiple recipient facts', async (testContext) => {
  const fixture = await createFixture(testContext, { limits: { messageIdentityCount: 1 } });
  const input = { messageId: 'one-identity', recipientAddresses: [{ instanceId: 'outbox-instance', mailboxId: 'sender' }, { instanceId: 'outbox-instance', mailboxId: 'receiver' }], body: 'one identity, two copies' };
  const accepted = await fixture.call('sendMessage', input);

  assert.equal(accepted.overall, 'accepted');
  assert.equal(accepted.recipients.length, 2);
  assert.ok(accepted.recipients.every((recipient) => recipient.status === 'accepted'));
  assert.deepEqual(await fixture.call('sendMessage', input), accepted);
  assert.equal((await fixture.result('sendMessage', { ...input, messageId: 'second-identity' })).error.code, 'CAPACITY_EXCEEDED');
  assert.equal((await fixture.call('getSendStatus', { messageId: 'second-identity' })).found, false);

  const receiver = await createFixture(testContext, { limits: { messageIdentityCount: 1 } }, 'quota-receiver');
  const sender = await createFixture(testContext, {}, 'quota-origin');
  const recoveryGeneration = receiver.store.read((state) => state.instance.recoveryGeneration);

  await sender.call('configurePeer', { instanceId: receiver.instanceId, recoveryGeneration, endpointUrl: 'http://127.0.0.1:12345', credentialFilePath: '/tmp/quota-test-credential' });
  await sender.call('sendMessage', { messageId: 'remote-identity', recipientAddresses: ['sender', 'receiver'].map((mailboxId) => ({ instanceId: receiver.instanceId, mailboxId })), body: 'retained at each destination' });

  const envelopes = sender.store.read((state) => state.sends['remote-identity'].recipients.map((recipient) => getOutboxEnvelope(state, state.sends['remote-identity'], recipient)));

  for (const envelope of envelopes) {
    const receipt = receiver.store.transact((state) => acceptIncomingMessage(state, envelope, { now: '2030-01-01T00:00:00.000Z' }));

    assert.equal(receipt.status, 'accepted');
  }

  const anotherEnvelope = await createRemoteEnvelope(sender, receiver, 'another-identity', 'new identity');

  assert.throws(() => receiver.store.transact((state) => acceptIncomingMessage(state, anotherEnvelope, { now: '2030-01-01T00:00:00.000Z' })), { code: 'CAPACITY_EXCEEDED' });
  assert.deepEqual((await receiver.call('listInboxMessages', { mailboxId: 'receiver' })).items.map((item) => item.messageId), ['remote-identity']);
});

test.test('Peer revisions do not retarget a committed generation and restoration blocks new commitments', async (testContext) => {
  const fixture = await createFixture(testContext);
  const peerInput = { instanceId: 'remote', recoveryGeneration: 'generation-one', endpointUrl: 'http://127.0.0.1:12345', credentialFilePath: path.join(fixture.directoryPath, 'credential') };

  await fixture.call('configurePeer', peerInput);
  await fixture.call('sendMessage', { messageId: 'remote-message', recipientAddresses: [{ instanceId: 'remote', mailboxId: 'receiver' }], body: 'retained' });
  await fixture.call('configurePeer', { ...peerInput, recoveryGeneration: 'generation-two', endpointUrl: 'http://127.0.0.1:23456' });

  assert.equal((await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'remote-message' })).metadata.recipients[0].expectedRecoveryGeneration, 'generation-one');
  assert.equal((await fixture.call('getPeer', { instanceId: 'remote' })).peer.recoveryGeneration, 'generation-two');
  assert.equal((await fixture.result('configurePeer', { ...peerInput, endpointUrl: 'http://example.com' })).error.code, 'CONFIG_INVALID');

  fixture.store.transact((state) => { state.instance.recoveryBlocked = true; });

  assert.equal((await fixture.result('sendMessage', { messageId: 'new', recipientAddresses: [{ instanceId: 'outbox-instance', mailboxId: 'receiver' }], body: 'new' })).error.code, 'RECOVERY_BLOCKED');
  assert.equal((await fixture.call('getSendStatus', { messageId: 'new' })).found, false);
  assert.equal((await fixture.call('getOutboxMessage', { mailboxId: 'sender', messageId: 'remote-message' })).body, 'retained');
  assert.equal((await fixture.call('cancelOutboxMessage', { mailboxId: 'sender', messageId: 'remote-message' })).changed, true);
});

test.test('Scoped mutation candidates isolate partial changes and preserve terminal error receipts', async (testContext) => {
  const fixture = await createFixture(testContext);

  for (const messageId of ['first', 'second']) await fixture.call('sendMessage', { messageId, recipientAddresses: [{ instanceId: 'outbox-instance', mailboxId: 'receiver' }], body: messageId });

  const state = fixture.store.read((state) => state);
  const storeWithoutRollback = {
    instanceId: fixture.instanceId, context: fixture.context,
    read(callback) { return callback(state); },
    transact(callback) { return callback(state); },
  };

  state.messages.receiver.second.metadata.revision = 'corrupt-revision';

  const interrupted = await execute('setReadState', {
    requestId: 'partial-transition', mailboxId: 'receiver', messageIds: ['first', 'second'], readState: 'read',
  }, storeWithoutRollback);

  assert.equal(interrupted.error.code, 'INTERNAL_ERROR');
  assert.equal(state.messages.receiver.first.metadata.readState, 'unread');
  assert.equal(state.messages.receiver.first.metadata.revision, '0');
  assert.equal(state.messages.receiver.second.metadata.readState, 'unread');
  assert.equal(Object.hasOwn(state.mutations, 'partial-transition'), false);

  state.messages.receiver.second.metadata.revision = '0';

  const rejectedInput = {
    requestId: 'revision-failure', mailboxId: 'receiver', messageIds: ['first', 'second'], readState: 'read',
    expectedRevisions: { first: '0', second: '99' },
  };
  const rejected = await execute('setReadState', rejectedInput, storeWithoutRollback);
  const replay = await execute('setReadState', rejectedInput, storeWithoutRollback);

  assert.equal(rejected.error.code, 'REVISION_CONFLICT');
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.error, rejected.error);
  assert.equal(state.messages.receiver.first.metadata.readState, 'unread');
  assert.equal(state.messages.receiver.second.metadata.readState, 'unread');
});

async function createFixture(testContext, settings = {}, instanceId = 'outbox-instance') {
  const directoryPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mail-outbox-'));
  const context = { instanceManifestFilePath: path.join(directoryPath, 'instance.json'), defaultMailboxId: 'sender' };
  const creation = await execute('createInstance', {
    instanceId, manifestFilePath: context.instanceManifestFilePath,
    storage: { driver: 'sqlite', options: { databaseFilePath: path.join(directoryPath, 'state.sqlite') } }, settings,
  });

  assert.equal(creation.ok, true, JSON.stringify(creation.error));

  const store = openStore(context);
  let requestNumber = 0;

  testContext.after(() => { store.close(); fs.rmSync(directoryPath, { recursive: true, force: true }); });

  const fixture = {
    instanceId, directoryPath, context, store,
    async result(operation, input) {
      requestNumber += 1;
      const operationInput = mutations.has(operation) ? { requestId: `request-${requestNumber}`, ...input } : input;
      const result = await execute(operation, operationInput, store);

      validateSchema(result, getSchema({ operation }).operations[operation].result);
      return result;
    },
    async call(operation, input) {
      const result = await fixture.result(operation, input);

      assert.equal(result.ok, true, JSON.stringify(result.error));
      return result.data;
    },
  };

  await fixture.call('createMailbox', { mailboxId: 'sender' });
  await fixture.call('createMailbox', { mailboxId: 'receiver' });
  return fixture;
}

async function createRemoteEnvelope(sender, receiver, messageId, body, mailboxId = 'receiver') {
  const recoveryGeneration = receiver.store.read((state) => state.instance.recoveryGeneration);

  await sender.call('configurePeer', {
    instanceId: receiver.instanceId, recoveryGeneration, endpointUrl: 'http://127.0.0.1:12345', credentialFilePath: path.join(sender.directoryPath, 'credential'),
  });
  await sender.call('sendMessage', { messageId, recipientAddresses: [{ instanceId: receiver.instanceId, mailboxId }], body });
  return sender.store.read((state) => getOutboxEnvelope(state, state.sends[messageId], state.sends[messageId].recipients[0]));
}
