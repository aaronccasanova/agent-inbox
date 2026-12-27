import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as sqlite from "node:sqlite";
import * as test from "node:test";
import * as timers from "node:timers/promises";

import * as core from "../packages/core/src/index.mjs";

import { createFixture } from "./helpers.mjs";

const mailboxId = "receiver";
const message = { messageId: "retained", senderMailboxId: mailboxId, recipientAddresses: [{ instanceId: "test-instance", mailboxId }], body: "hello" };

test.test("Idle reconciliation renews the lease without rebuilding settled history", async (testContext) => {
  const fixture = await createIdleFixture(testContext, null);
  const selection = { mailboxId, messageIds: [message.messageId] };

  requireSuccess(await core.sendMessage(fixture.context, message));
  requireSuccess(await core.setReadState(fixture.context, { ...selection, requestId: "read", readState: "read" }));
  requireSuccess(await core.setPlacement(fixture.context, { ...selection, requestId: "archive", placement: "archived" }));

  await observeEngine(testContext, fixture, async (engine) => {
    const startupSnapshots = engine.workSnapshots;
    const initialHeartbeat = engine.handle.started.lastHeartbeatAt;

    for (let sweep = 0; sweep < 3; sweep += 1) {
      await engine.advanceToWake(5000);

      const status = requireSuccess(await core.getEngineStatus(fixture.context));

      assert.equal(status.status, "running");
      assert.equal(status.ownerId, engine.handle.started.ownerId);
      assert.equal(status.lastReconciliationOwnerEpoch, engine.handle.started.ownerEpoch);
      assert.equal(status.lastReconciliationAt, new Date().toISOString());
      assert.ok(status.lastHeartbeatAt > initialHeartbeat);
    }

    assert.equal(engine.workSnapshots, startupSnapshots, "An unchanged sweep reloaded keyed records");
  });
});

test.test("An active notification refreshes changed keys without rescanning archived messages or body sizes", async (testContext) => {
  const fixture = await createIdleFixture(testContext);
  const selection = { mailboxId, messageIds: [message.messageId] };

  requireSuccess(await core.sendMessage(fixture.context, message));
  requireSuccess(await core.setReadState(fixture.context, { ...selection, requestId: "read", readState: "read" }));
  requireSuccess(await core.setPlacement(fixture.context, { ...selection, requestId: "archive", placement: "archived" }));

  await observeEngine(testContext, fixture, async (engine) => {
    const startupSnapshots = engine.fullSnapshots;

    requireSuccess(await core.sendMessage(fixture.context, { ...message, messageId: "active" }));

    const prepare = testContext.mock.method(sqlite.DatabaseSync.prototype, "prepare");

    await engine.advanceToWake(5000);
    await engine.advanceToWake(5000);
    prepare.mock.restore();

    const queries = prepare.mock.calls.map((call) => call.arguments[0]);

    assert.equal(engine.notices.length, 1);
    assert.equal(engine.notices[0].eligibleCount, 1);
    assert.equal(engine.fullSnapshots, startupSnapshots);
    assert.ok(queries.some((query) => query.includes("record_change_events") && query.includes("JOIN main.records")));
    assert.ok(!queries.some((query) => /FROM (?:main\.)?(?:records|bodies)\s*$/i.test(query)), "Engine rescanned retained rows");

    engine.store.read((state) => {
      const retained = state.messages[mailboxId].retained;

      assert.equal(retained.metadata.placement, "archived");
      assert.equal(retained.metadata.readState, "read");
      assert.equal(state.loadBody(retained.bodyRef), message.body);
      assert.equal(state.sends.retained.recipients[0].status, "accepted");
      assert.equal(Object.values(state.attempts)[0].outcome, "submitted");
    });
  });
});

for (const scenario of [
  { description: "on the engine connection", sameConnection: true },
  { description: "from a separate SQLite connection", sameConnection: false },
  { description: "without adapter change tokens", sameConnection: true, supportsChangeTracking: false },
]) {
  test.test(`R02 Reconciliation discovers unsignaled work ${scenario.description}`, async (testContext) => {
    const fixture = await createIdleFixture(testContext);

    await observeEngine(testContext, fixture, async (engine) => {
      await engine.advanceToWake(5000);

      const writer = scenario.sameConnection ? engine.store : core.openStore(fixture.context);

      try {
        requireSuccess(await core.sendMessage({ ...writer, signalChanges: undefined }, message));
      } finally {
        if (writer !== engine.store) writer.close();
      }

      assert.equal(engine.notices.length, 0);
      await engine.advanceToWake(5000);

      assert.equal(engine.notices.length, 1);
      assert.equal(engine.notices[0].mailboxId, mailboxId);
      assert.equal(engine.notices[0].eligibleCount, 1);
    }, scenario);

    const attempts = requireSuccess(await core.listNotificationAttempts(fixture.context, { mailboxId }));

    assert.deepEqual(attempts.items.map((attempt) => attempt.outcome), ["submitted"]);
  });
}

test.test("R02 A write overlapping idle reconciliation is picked up before the next sleep even without a hint", async (testContext) => {
  const fixture = await createIdleFixture(testContext);
  let inject = false;
  let send;

  await observeEngine(testContext, fixture, async (engine) => {
    inject = true;
    await engine.advanceToWake(5000);

    requireSuccess(await send);
    assert.equal(engine.notices.length, 1);
    assert.equal(engine.notices[0].createdAt, new Date().toISOString());
  }, {
    afterSettingsRead() {
      if (inject) send ??= core.sendMessage(fixture.context, message);
    },
  });
});

test.test("R02 A snoozed notification wakes between unchanged sweeps without a signal", async (testContext) => {
  const fixture = await createIdleFixture(testContext);
  const until = new Date(Date.now() + 12500).toISOString();

  requireSuccess(await core.sendMessage(fixture.context, message));
  requireSuccess(await core.setNotificationMode(fixture.context, {
    requestId: "snooze", scope: { kind: "mailbox", mailboxId }, notificationMode: { mode: "snoozed", until },
  }));

  await observeEngine(testContext, fixture, async (engine) => {
    const startupSnapshots = engine.workSnapshots;

    await engine.advanceToWake(5000);
    await engine.advanceToWake(5000);

    assert.equal(engine.notices.length, 0);
    assert.equal(engine.workSnapshots, startupSnapshots);

    await engine.advanceToWake(2500);

    assert.equal(engine.notices.length, 1);
    assert.equal(engine.notices[0].createdAt, until);
  });
});

test.test("An unconfigured outbox destination is checked again at its deadline", async (testContext) => {
  const fixture = await createIdleFixture(testContext, null);

  requireSuccess(await core.setInstanceSettings(fixture.context, {
    requestId: "delay", settings: { delivery: { blockedCheckMs: 12500 } },
  }));
  requireSuccess(await core.sendMessage(fixture.context, {
    messageId: "remote", senderMailboxId: mailboxId, body: "waiting",
    recipientAddresses: [{ instanceId: "missing", mailboxId }],
  }));

  await observeEngine(testContext, fixture, async (engine) => {
    const startupSnapshots = engine.workSnapshots;
    const firstCheckAt = new Date(Date.now() + 12500).toISOString();

    await engine.advanceToWake(5000);
    await engine.advanceToWake(5000);

    assert.equal(engine.workSnapshots, startupSnapshots);
    assert.equal(await getNextAttemptAt(), firstCheckAt);

    await engine.advanceToWake(2500);

    assert.equal(await getNextAttemptAt(), new Date(Date.now() + 12500).toISOString());
  });

  async function getNextAttemptAt() {
    const status = requireSuccess(await core.getSendStatus(fixture.context, { messageId: "remote" }));

    return status.sendResult.recipients[0].nextAttemptAt;
  }
});

test.test("A history limit changed after pruning still applies on the next sweep", async (testContext) => {
  const fixture = await createIdleFixture(testContext);
  const handlers = { publish: () => ({ outcome: "submitted" }) };

  requireSuccess(await core.sendMessage(fixture.context, message));

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const step = requireSuccess(await core.stepEngine(fixture.context, {}, { handlers }));

    assert.equal(step.attemptsSettled, 1);
    testContext.mock.timers.tick(30000);
  }

  requireSuccess(await core.setReadState(fixture.context, {
    requestId: "read", mailboxId, messageIds: [message.messageId], readState: "read",
  }));

  let settingsChange;

  await observeEngine(testContext, fixture, async (engine) => {
    requireSuccess(await settingsChange);

    const before = requireSuccess(await core.listNotificationAttempts(fixture.context, { mailboxId }));

    assert.equal(before.items.length, 2);
    await engine.advanceToWake(5000);

    const after = requireSuccess(await core.listNotificationAttempts(fixture.context, { mailboxId }));

    assert.equal(after.items.length, 1);
    assert.equal(after.historyTruncated, true);
  }, {
    beforeWorkRead() {
      settingsChange ??= core.setInstanceSettings(fixture.context, {
        requestId: "limit", settings: { engine: { attemptHistoryCount: 1 } },
      });
    },
  });
});

test.test("Reconciliation follows inspection executable availability without a database change", async (testContext) => {
  const fixture = await createIdleFixture(testContext, {
    kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.stdin.resume()"], workingDirPath: process.cwd(),
  });
  const inspectionExecutableFilePath = path.join(fixture.directoryPath, "inspect");

  await observeEngine(testContext, fixture, async (engine) => {
    const skipped = [{ mailboxId, routeRevision: "2", reason: "missingInspectionExecutable" }];

    assert.deepEqual(engine.handle.started.skippedRoutes, skipped);

    fs.symlinkSync(process.execPath, inspectionExecutableFilePath);
    await engine.advanceToWake(5000);
    assert.deepEqual(requireSuccess(await core.getEngineStatus(fixture.context)).skippedRoutes, []);

    fs.unlinkSync(inspectionExecutableFilePath);
    await engine.advanceToWake(5000);
    assert.deepEqual(requireSuccess(await core.getEngineStatus(fixture.context)).skippedRoutes, skipped);
  }, { input: { inspectionExecutableFilePath } });
});

async function createIdleFixture(testContext, action = { kind: "handler", name: "publish" }) {
  testContext.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });

  const fixture = await createFixture(testContext);

  requireSuccess(await core.createMailbox(fixture.context, { mailboxId }));

  if (action) {
    requireSuccess(await core.configureRoute(fixture.context, { requestId: "route", mailboxId, action }));
    requireSuccess(await core.setRouteEnabled(fixture.context, { requestId: "enable", mailboxId, enabled: true }));
  }

  return fixture;
}

async function observeEngine(testContext, fixture, check, { input = {}, supportsChangeTracking = true, beforeWorkRead, afterSettingsRead } = {}) {
  const scheduleTimeout = testContext.mock.method(globalThis, "setTimeout");
  const store = core.openStore(fixture.context);
  let fullSnapshots = 0;
  let workSnapshots = 0;

  function countSnapshots(callback) {
    return (state, ...parameters) => {
      if (Object.hasOwn(state, "messages")) workSnapshots += 1;
      if (Object.hasOwn(state, "bodySizes")) fullSnapshots += 1;

      if (!supportsChangeTracking) return callback(state);

      return callback(state, ...parameters);
    };
  }

  const observedStore = {
    ...store,
    changeSignalFilePath: null,
    read(callback, options) {
      if (!options.metadataOnly) beforeWorkRead?.();

      const result = store.read(countSnapshots(callback), options);

      if (options.metadataOnly && options.trackChanges) afterSettingsRead?.();

      return result;
    },
    transact(callback, options) {
      return store.transact(countSnapshots(callback), options);
    },
  };

  const notices = [];
  const handle = await core.startEngine(observedStore, input, {
    clock: { now: Date.now, monotonic: Date.now },
    handlers: {
      publish(notice) {
        notices.push(notice);
        return { outcome: "submitted" };
      },
    },
  });

  try {
    await waitForWake();

    await check({
      handle,
      notices,
      store,
      get fullSnapshots() { return fullSnapshots; },
      get workSnapshots() { return workSnapshots; },
      async advanceToWake(milliseconds) {
        scheduleTimeout.mock.resetCalls();
        testContext.mock.timers.tick(milliseconds);

        await waitForWake();
      },
    });
  } finally {
    const completion = await handle.stop();
    store.close();

    requireSuccess(completion);
  }

  async function waitForWake() {
    // Let the engine finish its asynchronous SQLite operations before advancing time.
    for (let turn = 0; turn < 100; turn += 1) {
      // The 30-second action deadline is separate from the five-second reconciliation timer.
      if (scheduleTimeout.mock.calls.some((call) => call.arguments[1] <= 5000)) return;

      await timers.setImmediate();
    }

    assert.fail("The engine did not schedule another wake");
  }
}

function requireSuccess(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error));

  return result.data;
}
