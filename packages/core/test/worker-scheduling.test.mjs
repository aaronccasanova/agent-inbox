import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as test from 'node:test';

import { stepEngine } from '../src/engine.mjs';
import { execute } from '../src/index.mjs';
import { openStore } from '../src/storage.mjs';

test.test('O19: bounded storage work outlasting one lease settles all admitted outbox messages under the same renewed owner', async (testContext) => {
  const fixtureDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mail-worker-scheduling-'));
  const context = { instanceManifestFilePath: path.join(fixtureDirPath, 'instance.json') };
  const startedAt = Date.parse('2030-01-01T00:00:00.000Z');
  let elapsedMs = 0;
  let store;
  const clock = { now: () => startedAt + elapsedMs, monotonic: () => elapsedMs };

  testContext.after(() => {
    store?.close();
    fs.rmSync(fixtureDirPath, { recursive: true, force: true });
  });

  assert.equal((await execute('createInstance', {
    instanceId: 'worker-scheduling', manifestFilePath: context.instanceManifestFilePath,
    storage: { driver: 'sqlite', options: { databaseFilePath: path.join(fixtureDirPath, 'state.sqlite') } },
  })).ok, true);

  store = openStore(context);

  for (const mailboxId of ['sender', 'recipient']) assert.equal((await execute('createMailbox', { mailboxId }, store)).ok, true);

  for (let index = 0; index < 8; index += 1) {
    const result = await execute('sendMessage', {
      messageId: `pending-${index}`, senderMailboxId: 'sender', recipientAddresses: [{ instanceId: 'worker-scheduling', mailboxId: 'recipient' }], body: `body-${index}`, quiet: true,
    }, store, { clock, recipientAvailability: () => ({ code: 'STORAGE_UNAVAILABLE', evidence: 'notAccepted' }) });

    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.data.overall, 'unresolved');
  }

  const observations = [];
  const boundedStore = {
    ...store,
    read(callback, options = {}) {
      elapsedMs += options.metadataOnly ? 1 : 500;
      return store.read(callback, options);
    },
    transact(callback, options = {}) {
      elapsedMs += options.metadataOnly ? 1 : 500;
      return store.transact((state) => {
        const result = callback(state);

        if (state.engine.ownerId) observations.push({ ownerId: state.engine.ownerId, ownerEpoch: state.engine.ownerEpoch, lastHeartbeatAt: state.engine.lastHeartbeatAt });

        return result;
      }, options);
    },
  };

  const result = await stepEngine(boundedStore, { inspectionExecutableFilePath: process.execPath, maxAttempts: 8 }, { clock });

  assert.ok(elapsedMs > 10000, 'The bounded operations must collectively outlast the ownership lease.');
  assert.equal(result.outboxAttemptsStarted, 8);
  assert.equal(result.outboxAttemptsSettled, 8);
  assert.equal(result.engineObservation.status, 'stopped');
  assert.equal(result.engineObservation.ownerEpoch, '1');
  assert.deepEqual(result.uncertainAttemptIds, []);
  assert.equal(new Set(observations.map((observation) => observation.ownerId)).size, 1);
  assert.deepEqual([...new Set(observations.map((observation) => observation.ownerEpoch))], ['1']);
  assert.ok(new Set(observations.map((observation) => observation.lastHeartbeatAt)).size >= 3, 'The same owner must renew repeatedly while storage work continues.');

  store.read((state) => {
    for (let index = 0; index < 8; index += 1) {
      const recipient = state.sends[`pending-${index}`].recipients[0];

      assert.equal(recipient.status, 'accepted');
      assert.equal(recipient.evidence, 'terminal');
      assert.equal(recipient.attemptId, null);
      assert.equal(recipient.position, state.messages.recipient[`pending-${index}`].metadata.position);
    }
  });
});
