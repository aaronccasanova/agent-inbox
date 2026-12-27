import * as assert from 'node:assert/strict';
import * as test from 'node:test';

import { createFixture } from '../../../tests/helpers.mjs';

import { stepEngine } from '../src/engine.mjs';
import { AgentMailError } from '../src/errors.mjs';
import { openStore } from '../src/storage.mjs';

const inspection = { inspectionExecutableFilePath: process.execPath };

test.test('A worker yields and retries a bounded snapshot conflict before invoking the transaction callback', async (testContext) => {
  const fixture = await createWorkerFixture(testContext);
  let conflicts = 0;
  let callbackCount = 0;
  let pendingCallback;
  let yielded = false;
  const store = {
    ...fixture.store,
    transact(callback, callOptions) {
      pendingCallback ??= callback;

      if (callback === pendingCallback && conflicts < 2) {
        conflicts += 1;
        setImmediate(() => { yielded = true; });
        throw createSnapshotConflict();
      }

      assert.equal(callOptions.maxSnapshotAttempts, 1);
      if (callback === pendingCallback) assert.equal(yielded, true);

      return fixture.store.transact((state) => {
        if (callback === pendingCallback) callbackCount += 1;
        return callback(state);
      }, callOptions);
    },
  };
  const result = await stepEngine(store, inspection);

  assert.equal(conflicts, 2);
  assert.equal(callbackCount, 1);
  assert.equal(result.engineObservation.status, 'stopped');
  assert.equal(result.engineObservation.ownerEpoch, '1');
});

test.test('Snapshot contention leaves room for ownership renewal before another full transaction attempt', async (testContext) => {
  const fixture = await createWorkerFixture(testContext);
  const startedAt = Date.now();
  let elapsedMs = 0;
  let acquired = false;
  let conflicts = 0;
  let renewals = 0;
  const store = {
    ...fixture.store,
    transact(callback, callOptions) {
      if (acquired && !callOptions.metadataOnly && conflicts < 2) {
        conflicts += 1;
        elapsedMs += 2500;
        throw createSnapshotConflict();
      }

      const result = fixture.store.transact(callback, callOptions);

      if (callOptions.metadataOnly) renewals += 1;
      acquired = true;
      return result;
    },
  };
  const result = await stepEngine(store, inspection, { clock: { now: () => startedAt + elapsedMs, monotonic: () => elapsedMs } });

  assert.equal(conflicts, 2);
  assert.equal(renewals, 2);
  assert.equal(result.engineObservation.status, 'stopped');
  assert.equal(result.engineObservation.ownerEpoch, '1');
  assert.equal(fixture.store.read((state) => state.engine.lastHeartbeatAt), new Date(startedAt + elapsedMs).toISOString());
});

test.test('Workers do not retry ambiguous or lookalike snapshot failures', async (testContext) => {
  const cases = [
    { name: 'unknown effect', code: 'STORAGE_UNAVAILABLE', outcome: 'unknown', retryable: true, storageCode: 'SNAPSHOT_CHANGED', sqliteCode: null },
    { name: 'not retryable', code: 'STORAGE_UNAVAILABLE', outcome: 'noEffect', retryable: false, storageCode: 'SNAPSHOT_CHANGED', sqliteCode: null },
    { name: 'different storage code', code: 'STORAGE_UNAVAILABLE', outcome: 'noEffect', retryable: true, storageCode: 'SNAPSHOT_OTHER', sqliteCode: null },
    { name: 'different domain code', code: 'STORAGE_FULL', outcome: 'noEffect', retryable: true, storageCode: 'SNAPSHOT_CHANGED', sqliteCode: null },
    { name: 'actual I/O failure', code: 'STORAGE_UNAVAILABLE', outcome: 'noEffect', retryable: true, storageCode: 'SNAPSHOT_CHANGED', sqliteCode: 10 },
  ];

  for (const failureCase of cases) {
    await testContext.test(failureCase.name, async (caseContext) => {
      const fixture = await createWorkerFixture(caseContext);
      const failure = new AgentMailError(failureCase.code, 'Injected snapshot failure', { storageCode: failureCase.storageCode, sqliteCode: failureCase.sqliteCode }, failureCase.retryable, failureCase.outcome);
      let transactions = 0;
      const store = {
        ...fixture.store,
        transact() {
          transactions += 1;
          throw failure;
        },
      };

      await assert.rejects(stepEngine(store, inspection), (error) => error === failure);
      assert.equal(transactions, 1);
      assert.equal(fixture.store.read((state) => state.engine.ownerEpoch), '0');
    });
  }
});

function createSnapshotConflict() {
  return new AgentMailError('STORAGE_UNAVAILABLE', 'The transaction snapshot changed before its callback.', { storageCode: 'SNAPSHOT_CHANGED', sqliteCode: null }, true, 'noEffect');
}

async function createWorkerFixture(testContext) {
  const fixture = await createFixture(testContext);
  const store = openStore(fixture.context);

  testContext.after(() => store.close());
  return { ...fixture, store };
}
