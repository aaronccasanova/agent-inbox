import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as performanceHooks from "node:perf_hooks";
import * as test from "node:test";

import { execute } from "../src/index.mjs";
import { normalizeInput } from "../src/schema.mjs";
import { openStore } from "../src/storage.mjs";

function createLocation(testContext) {
  const fixtureDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-foundation-review-"));

  testContext.after(() => fs.rmSync(fixtureDirPath, { recursive: true, force: true }));

  return {
    fixtureDirPath,
    databaseFilePath: path.join(fixtureDirPath, "state.sqlite"),
    manifestFilePath: path.join(fixtureDirPath, "manifest.json"),
  };
}

function getCreationInput(location) {
  return {
    instanceId: "review-instance",
    manifestFilePath: location.manifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath: location.databaseFilePath } },
  };
}

test.test("A01/A02: manifest cannot overlap the database or its reserved artifacts", async (testContext) => {
  const location = createLocation(testContext);

  for (const suffix of ["", ".init", ".signal", "-wal", "-shm", "-journal"]) {
    const creation = await execute("createInstance", getCreationInput({
      ...location,
      manifestFilePath: location.databaseFilePath + suffix,
    }));

    assert.equal(creation.ok, false, `Reserved suffix ${JSON.stringify(suffix)} was accepted.`);
    assert.equal(creation.error.code, "CONFIG_INVALID");
    assert.equal(fs.existsSync(location.databaseFilePath), false);
    assert.equal(fs.existsSync(`${location.databaseFilePath}.init`), false);
  }
});

test.test("A01/A02: symlinked parent paths cannot hide a reserved manifest collision", async (testContext) => {
  const location = createLocation(testContext);
  const targetDirPath = path.join(location.fixtureDirPath, "target");
  const aliasDirPath = path.join(location.fixtureDirPath, "alias");

  fs.mkdirSync(targetDirPath);
  fs.symlinkSync(targetDirPath, aliasDirPath, "dir");

  const creation = await execute("createInstance", getCreationInput({
    ...location,
    databaseFilePath: path.join(targetDirPath, "state.sqlite"),
    manifestFilePath: path.join(aliasDirPath, "state.sqlite.signal"),
  }));

  assert.equal(creation.ok, false);
  assert.equal(creation.error.code, "CONFIG_INVALID");
  assert.equal(fs.existsSync(path.join(targetDirPath, "state.sqlite")), false);
});

test.test("A02: new initialization preserves unrelated existing adapter artifact files", async (testContext) => {
  const location = createLocation(testContext);

  for (const [index, suffix] of [".signal", "-wal", "-shm", "-journal"].entries()) {
    const databaseFilePath = path.join(location.fixtureDirPath, `state-${index}.sqlite`);
    const artifactFilePath = databaseFilePath + suffix;
    const sentinel = `Existing unrelated content for ${suffix}`;

    fs.writeFileSync(artifactFilePath, sentinel);

    const creation = await execute("createInstance", getCreationInput({
      ...location,
      databaseFilePath,
      manifestFilePath: path.join(location.fixtureDirPath, `manifest-${index}.json`),
    }));

    assert.equal(creation.ok, false, `Creation overwrote an existing ${suffix} artifact.`);
    assert.equal(fs.readFileSync(artifactFilePath, "utf8"), sentinel);
    assert.equal(fs.existsSync(databaseFilePath), false);
  }
});

test.test("C05: expired mutation budget cannot commit acceptance or bind send identity", async (testContext) => {
  const location = createLocation(testContext);
  const context = { instanceManifestFilePath: location.manifestFilePath, defaultMailboxId: "recipient" };

  assert.equal((await execute("createInstance", getCreationInput(location))).ok, true);
  assert.equal((await execute("createMailbox", { mailboxId: "recipient" }, context)).ok, true);

  const store = openStore({ ...context, deadlineMs: 100 });
  const storeWithExpiredTransactionBudget = {
    ...store,
    transact(callback) {
      return store.transact(callback, { deadlineAtMonotonic: performanceHooks.performance.now() - 1 });
    },
  };
  const sendInput = { messageId: "budget-send", recipientAddresses: [{ instanceId: "review-instance", mailboxId: "recipient" }], body: "Retain the retry identity." };

  try {
    const result = await execute("sendMessage", sendInput, storeWithExpiredTransactionBudget);

    assert.equal(result.ok, false);
    assert.equal(result.error.code, "DEADLINE_EXCEEDED");
    assert.equal(result.error.outcome, "noEffect");
  } finally {
    store.close();
  }

  const status = await execute("getSendStatus", { messageId: sendInput.messageId }, context);

  assert.equal(status.data.found, false);
  assert.equal((await execute("sendMessage", sendInput, context)).data.overall, "accepted");
});

test.test("R06: a budget exhausted inside the transaction rolls back its candidate state", async (testContext) => {
  const location = createLocation(testContext);
  const context = { instanceManifestFilePath: location.manifestFilePath, defaultMailboxId: "recipient" };

  assert.equal((await execute("createInstance", getCreationInput(location))).ok, true);

  const store = openStore({ ...context, deadlineMs: 100 }, {
    deadlineAtMonotonic: performanceHooks.performance.now() + 200,
  });

  try {
    assert.throws(() => store.transact((state) => {
      state.instance.revision = "900";
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    }), { code: "DEADLINE_EXCEEDED", outcome: "noEffect" });
  } finally {
    store.close();
  }

  assert.equal((await execute("getInstance", {}, context)).data.revision, "0");
});

test.test("I15: timestamp validation rejects impossible civil dates before normalization", () => {
  for (const until of [
    "2030-02-30T12:00:00Z",
    "2030-02-29T12:00:00Z",
    "2100-02-29T12:00:00Z",
    "2030-04-31T12:00:00Z",
    "2030-01-01T24:00:00Z",
    "2030-01-01T12:60:00Z",
  ]) {
    assert.throws(() => normalizeInput("setNotificationMode", {
      requestId: "invalid-until", scope: { kind: "mailbox", mailboxId: "recipient" },
      notificationMode: { mode: "snoozed", until },
    }), { code: "INVALID_INPUT" }, until);
  }

  const normalizedInput = normalizeInput("setNotificationMode", {
    requestId: "valid-until", scope: { kind: "mailbox", mailboxId: "recipient" },
    notificationMode: { mode: "snoozed", until: "2032-02-29T12:00:00-08:00" },
  });

  assert.equal(normalizedInput.notificationMode.until, "2032-02-29T20:00:00.000Z");
});

test.test("C05: explicit expired adapter call budgets reject both reads and transactions", async (testContext) => {
  const location = createLocation(testContext);
  const context = { instanceManifestFilePath: location.manifestFilePath, defaultMailboxId: "recipient" };

  assert.equal((await execute("createInstance", getCreationInput(location))).ok, true);

  const store = openStore(context);
  const callOptions = { deadlineAtMonotonic: performanceHooks.performance.now() - 1 };
  let callbackInvoked = false;

  try {
    assert.throws(() => store.read(() => { callbackInvoked = true; }, callOptions), {
      code: "DEADLINE_EXCEEDED", outcome: "noEffect",
    });
    assert.throws(() => store.transact(() => { callbackInvoked = true; }, callOptions), {
      code: "DEADLINE_EXCEEDED", outcome: "noEffect",
    });
    assert.equal(callbackInvoked, false);
  } finally {
    store.close();
  }
});

test.test("C05: public dispatch enforces the deadline carried by a reused open handle", async (testContext) => {
  const location = createLocation(testContext);
  const context = { instanceManifestFilePath: location.manifestFilePath, defaultMailboxId: "recipient" };

  assert.equal((await execute("createInstance", getCreationInput(location))).ok, true);
  assert.equal((await execute("createMailbox", { mailboxId: "recipient" }, context)).ok, true);

  const store = openStore({ ...context, deadlineMs: 100 });
  const sendInput = { messageId: "handle-budget-send", recipientAddresses: [{ instanceId: "review-instance", mailboxId: "recipient" }], body: "No acceptance beyond the budget." };

  try {
    const result = await execute("sendMessage", sendInput, store, {
      recipientAvailability() {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.error.code, "DEADLINE_EXCEEDED");
    assert.equal(result.error.outcome, "noEffect");
  } finally {
    store.close();
  }

  assert.equal((await execute("getSendStatus", { messageId: sendInput.messageId }, context)).data.found, false);
  assert.equal((await execute("sendMessage", sendInput, context)).data.overall, "accepted");
});

test.test("S16: invalid UTF-8 in a manifest cannot silently resolve to a replacement-character path", async (testContext) => {
  const location = createLocation(testContext);

  location.databaseFilePath = path.join(location.fixtureDirPath, "state-\ufffd.sqlite");

  assert.equal((await execute("createInstance", getCreationInput(location))).ok, true);

  const manifestBytes = fs.readFileSync(location.manifestFilePath);
  const replacementBytes = Buffer.from("\ufffd");
  const replacementOffset = manifestBytes.indexOf(replacementBytes);

  assert.ok(replacementOffset >= 0);

  fs.writeFileSync(location.manifestFilePath, Buffer.concat([
    manifestBytes.subarray(0, replacementOffset), Buffer.from([0xff]),
    manifestBytes.subarray(replacementOffset + replacementBytes.length),
  ]));

  const opened = await execute("getInstance", {}, { instanceManifestFilePath: location.manifestFilePath });

  assert.equal(opened.ok, false);
  assert.equal(opened.error.outcome, "noEffect");
});
