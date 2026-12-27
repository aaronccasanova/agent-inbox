import * as assert from 'node:assert/strict';
import * as sqlite from 'node:sqlite';
import * as test from 'node:test';

import { createFixture } from '../../../tests/helpers.mjs';

import { execute } from '../src/index.mjs';
import { fingerprint } from '../src/json.mjs';
import { recordOutboxMessage, stageBody } from '../src/outbox.mjs';
import { openStore } from '../src/storage.mjs';

test.test('Point reads and hot writes leave unrelated retained record JSON unprocessed', async (testContext) => {
  const fixture = await createHistory(testContext);
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const prepare = sqlite.DatabaseSync.prototype.prepare;
  const parsedMessageIds = [];
  const serializedMessageIds = [];
  let bodyOwnershipScans = 0;

  testContext.mock.method(JSON, 'parse', function (content, ...argumentsRest) {
    const match = typeof content === 'string' && content.match(/"messageId":"(history-\d+)"/);

    if (match) parsedMessageIds.push(match[1]);
    return parse.call(this, content, ...argumentsRest);
  });
  testContext.mock.method(JSON, 'stringify', function (value, ...argumentsRest) {
    const messageId = value?.metadata?.messageId ?? (value?.intent ? value.messageId : null);

    if (messageId?.startsWith('history-')) serializedMessageIds.push(messageId);
    return stringify.call(this, value, ...argumentsRest);
  });
  testContext.mock.method(sqlite.DatabaseSync.prototype, 'prepare', function (sql, ...argumentsRest) {
    if (sql.includes('json_extract') && sql.includes('bodyRef')) bodyOwnershipScans += 1;
    return prepare.call(this, sql, ...argumentsRest);
  });

  for (const [operation, input] of [
    ['getInboxMessage', { mailboxId: 'receiver', messageId: 'history-0' }],
    ['sendMessage', { messageId: 'new-message', senderMailboxId: 'sender', recipientAddresses: [{ instanceId: 'test-instance', mailboxId: 'receiver' }], body: 'new body' }],
    ['setReadState', { requestId: 'read-one', mailboxId: 'receiver', messageIds: ['history-0'], readState: 'read' }],
  ]) {
    parsedMessageIds.length = 0;
    serializedMessageIds.length = 0;

    const result = await execute(operation, input, fixture.store);

    assert.equal(result.ok, true, stringify(result.error));
    assert.deepEqual(parsedMessageIds.filter((messageId) => messageId !== 'history-0'), [], `${operation} decoded unrelated retained records`);
    assert.deepEqual(serializedMessageIds.filter((messageId) => messageId !== 'history-0'), [], `${operation} serialized unrelated retained records`);
    assert.equal(bodyOwnershipScans, 0, `${operation} scanned retained body ownership`);
  }

  assert.equal((await execute('getInboxMessage', { mailboxId: 'receiver', messageId: 'history-0' }, fixture.store)).data.metadata.readState, 'read');
  assert.equal((await execute('getSendStatus', { messageId: 'new-message' }, fixture.store)).data.sendResult.overall, 'accepted');
});

test.test('Storage persists nested changes, unread record replacement, deletion, and collection replacement', async (testContext) => {
  const fixture = await createHistory(testContext, 4);
  let callbackCount = 0;

  fixture.store.transact((state) => {
    callbackCount += 1;
    state.messages.receiver['history-0'].metadata.readState = 'read';
    state.messages.receiver['history-1'] = { metadata: { messageId: 'history-1', mailboxId: 'receiver', position: '2', revision: '1' }, deleted: true };
    delete state.messages.receiver['history-2'];
    delete state.sends['history-2'];
    state.peers = Object.assign(Object.create(null), { replacement: { revision: '7' } });
    state.routes.receiver = { revision: '1', marker: 'replaced without reading' };
  });

  assert.equal(callbackCount, 1);
  fixture.store.read((state) => {
    assert.equal(state.messages.receiver['history-0'].metadata.readState, 'read');
    assert.equal(state.messages.receiver['history-1'].deleted, true);
    assert.equal(Object.hasOwn(state.messages.receiver, 'history-2'), false);
    assert.equal(Object.hasOwn(state.sends, 'history-2'), false);
    assert.deepEqual(Object.keys(state.peers), ['replacement']);
    assert.equal(state.routes.receiver.marker, 'replaced without reading');
    assert.equal(state.messages.receiver['history-3'].metadata.readState, 'unread');
  });

  fixture.store.transact((state) => {
    delete state.routes.receiver;
    state.routes.receiver = { revision: '2', marker: 'deleted then restored' };
    Object.defineProperty(state.peers, 'replacement', { enumerable: true, configurable: true, get: () => ({ revision: '8' }) });
  });

  fixture.store.read((state) => {
    assert.equal(state.routes.receiver.marker, 'deleted then restored');
    assert.equal(state.peers.replacement.revision, '8');
  });
});

test.test('Body collection evaluates the complete committed ownership patch and discards unowned staged content', async (testContext) => {
  const fixture = await createHistory(testContext, 2);
  const firstBodyRef = fingerprint('body-0');
  const secondBodyRef = fingerprint('body-1');
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath, { readOnly: true });

  testContext.after(() => database.close());

  fixture.store.transact((state) => {
    delete state.sends['history-0'];
    delete state.messages.receiver['history-0'];
    state.messages.receiver['history-1'].bodyRef = firstBodyRef;
    delete state.sends['history-1'];
    stageBody(state, 'unowned staged body');
  });

  assert.deepEqual(database.prepare('SELECT body_ref FROM bodies').all().map((row) => row.body_ref), [firstBodyRef]);
  assert.equal(database.prepare('SELECT body_ref FROM bodies WHERE body_ref=?').get(secondBodyRef), undefined);
  assert.equal((await execute('getInboxMessage', { mailboxId: 'receiver', messageId: 'history-1' }, fixture.store)).data.body, 'body-0');

  assert.throws(() => fixture.store.transact((state) => {
    delete state.messages.receiver['history-1'];
    stageBody(state, 'rolled back body');
    throw new Error('rollback after reference removal');
  }), { code: 'STORAGE_UNAVAILABLE', outcome: 'noEffect' });

  assert.equal(database.prepare('SELECT count(*) AS count FROM bodies').get().count, 1);
  fixture.store.read((state) => {
    assert.equal(state.bodyBytesTotal, Buffer.byteLength(JSON.stringify('body-0')));
    assert.deepEqual(Object.keys(state.bodySizes), [firstBodyRef]);
    assert.equal(state.messages.receiver['history-1'].bodyRef, firstBodyRef);
  });

  fixture.store.transact((state) => { state.messages = Object.create(null); });

  assert.equal(database.prepare('SELECT count(*) AS count FROM bodies').get().count, 0);
  assert.equal(fixture.store.read((state) => state.bodyBytesTotal), 0);
});

async function createHistory(testContext, count = 80) {
  const fixture = await createFixture(testContext);

  assert.equal((await fixture.call('createMailbox', { mailboxId: 'sender' })).ok, true);
  assert.equal((await fixture.call('createMailbox', { mailboxId: 'receiver' })).ok, true);

  const store = openStore(fixture.context);

  testContext.after(() => store.close());
  store.transact((state) => {
    for (let index = 0; index < count; index += 1) {
      recordOutboxMessage(state, { messageId: `history-${index}`, senderMailboxId: 'sender', recipientAddresses: [{ instanceId: 'test-instance', mailboxId: 'receiver' }], body: `body-${index}` }, { ...fixture.context, now: '2026-01-01T00:00:00.000Z' });
    }
    state.routes.receiver = { revision: '0' };
    state.peers.original = { revision: '0' };
  });

  return { ...fixture, store };
}
