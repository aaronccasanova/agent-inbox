import * as assert from "node:assert/strict";
import * as sqlite from "node:sqlite";
import * as test from "node:test";

import { createFixture } from "../../../tests/helpers.mjs";

import { execute } from "../src/index.mjs";
import { AgentMailError } from "../src/errors.mjs";
import { openStore } from "../src/storage.mjs";

test.test("Escaped read and transaction snapshots retain captured rows after later writes and store closure", async (testContext) => {
  const fixture = await createSnapshotFixture(testContext);

  for (const messageId of ["first", "second"]) requireSuccess(await fixture.call("sendMessage", {
    messageId, recipientAddresses: [{ instanceId: "test-instance", mailboxId: "receiver" }], body: { messageId, nested: [1, false, null] },
  }));

  const readSnapshot = fixture.store.read((state) => state);
  const transactionSnapshot = fixture.store.transact((state) => {
    state.engine.clockAnomalyCount = 1;
    return state;
  });

  requireSuccess(await fixture.call("setReadState", { requestId: "read-first", mailboxId: "receiver", messageIds: ["first"], readState: "read" }));
  requireSuccess(await fixture.call("deleteInboxMessages", { requestId: "delete-second", mailboxId: "receiver", messageIds: ["second"] }));
  requireSuccess(await fixture.call("pruneOutboxMessage", { requestId: "prune-second", mailboxId: "sender", messageId: "second" }));
  requireSuccess(await fixture.call("sendMessage", { messageId: "later", recipientAddresses: [{ instanceId: "test-instance", mailboxId: "receiver" }], body: "later arrival" }));
  fixture.close();

  for (const snapshot of [readSnapshot, transactionSnapshot]) {
    assert.deepEqual(Object.keys(snapshot.messages.receiver).sort(), ["first", "second"]);
    assert.equal(snapshot.messages.receiver.first.metadata.readState, "unread");
    assert.equal(snapshot.messages.receiver.second.deleted, false);
    assert.equal(snapshot.messages.receiver.second.metadata.messageId, "second");
    assert.equal(snapshot.sends.second.prunedAt, null);
    assert.equal(typeof snapshot.sends.second.intent.bodyRef, "string");
    assert.equal(Object.hasOwn(snapshot.sends, "later"), false);
  }

  assert.equal(readSnapshot.engine.clockAnomalyCount ?? 0, 0);
  assert.equal(transactionSnapshot.engine.clockAnomalyCount, 1);
  assert.equal(requireSuccess(await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "first" })).metadata.readState, "read");
  assert.equal((await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "second" })).error.code, "MESSAGE_NOT_FOUND");
});

test.test("Closed-store snapshots remain cloneable and cloned nested records are independent", async (testContext) => {
  const fixture = await createSnapshotFixture(testContext);
  const body = { text: "detached body", nested: [{ value: 42 }] };

  requireSuccess(await fixture.call("sendMessage", { messageId: "message", recipientAddresses: [{ instanceId: "test-instance", mailboxId: "receiver" }], body }));
  const snapshot = fixture.store.read((state) => state);
  const message = requireSuccess(await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "message" }));
  fixture.close();

  const clone = structuredClone(snapshot);

  assert.deepEqual(clone, JSON.parse(JSON.stringify(snapshot)));
  assert.equal(Object.hasOwn(clone, "loadBody"), false);
  clone.messages.receiver.message.metadata.readState = "read";
  clone.sends.message.intent.recipientAddresses[0].mailboxId = "changed";
  delete clone.mailboxes.receiver;
  message.body.nested[0].value = 99;

  assert.equal(snapshot.messages.receiver.message.metadata.readState, "unread");
  assert.equal(snapshot.sends.message.intent.recipientAddresses[0].mailboxId, "receiver");
  assert.equal(snapshot.mailboxes.receiver.mailboxId, "receiver");
  assert.deepEqual(requireSuccess(await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "message" })).body, body);
  assert.equal(requireSuccess(await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "message" })).metadata.readState, "unread");
});

test.test("Prototype-like identifiers survive SQLite snapshots, scoped mutations, and cloned history as own keys", async (testContext) => {
  const fixture = await createSnapshotFixture(testContext);
  const messageIds = ["constructor", "toString", "valueOf", "hasOwnProperty"];
  const body = JSON.parse('{"__proto__":{"literal":true},"constructor":"body value"}');

  requireSuccess(await fixture.call("createMailbox", { mailboxId: "constructor" }));
  for (const messageId of messageIds) requireSuccess(await fixture.call("sendMessage", {
    messageId, recipientAddresses: [{ instanceId: "test-instance", mailboxId: "constructor" }], body,
  }));

  const mutation = { requestId: "constructor", mailboxId: "constructor", messageIds: ["constructor", "toString"], readState: "read" };
  requireSuccess(await fixture.call("setReadState", mutation));
  assert.equal((await fixture.call("setReadState", mutation)).replayed, true);
  assert.equal(requireSuccess(await fixture.call("getSendStatus", { messageId: "propertyIsEnumerable" })).found, false);
  assert.equal((await fixture.call("getMailbox", { mailboxId: "hasOwnProperty" })).error.code, "MAILBOX_NOT_FOUND");

  const snapshot = fixture.store.read((state) => state);
  fixture.close();
  const clone = structuredClone(snapshot);

  for (const state of [snapshot, clone]) {
    assert.equal(Object.hasOwn(state.mailboxes, "constructor"), true);
    assert.equal(Object.hasOwn(state.mutations, "constructor"), true);
    assert.deepEqual(Object.keys(state.messages.constructor).sort(), [...messageIds].sort());

    for (const messageId of messageIds) {
      assert.equal(Object.hasOwn(state.sends, messageId), true);
      assert.equal(Object.hasOwn(state.messages.constructor, messageId), true);
      assert.equal(state.messages.constructor[messageId].metadata.messageId, messageId);
      assert.equal(state.messages.constructor[messageId].metadata.readState, ["constructor", "toString"].includes(messageId) ? "read" : "unread");
    }
  }

  for (const messageId of messageIds) assert.deepEqual(requireSuccess(await fixture.call("getInboxMessage", { mailboxId: "constructor", messageId })).body, body);
});

test.test("A failed scoped mutation rolls back selected rows and its receipt while escaped snapshots stay unchanged", async (testContext) => {
  const fixture = await createSnapshotFixture(testContext);

  for (const messageId of ["first", "second", "untouched"]) requireSuccess(await fixture.call("sendMessage", { messageId, recipientAddresses: [{ instanceId: "test-instance", mailboxId: "receiver" }], body: messageId }));

  const before = fixture.store.read((state) => state);
  const input = { requestId: "interrupted", mailboxId: "receiver", messageIds: ["first", "second"], readState: "read" };
  let interrupted = false;
  const failure = await execute("setReadState", input, fixture.store, {
    fault(phase) {
      if (phase !== "beforeMutationCommit") return;
      interrupted = true;
      throw new AgentMailError("STORAGE_UNAVAILABLE", "Injected failure before commit", { sqliteCode: 10 }, true, "noEffect");
    },
  });

  assert.equal(interrupted, true);
  assert.equal(failure.ok, false);
  assert.equal(failure.error.outcome, "noEffect");
  const afterFailure = fixture.store.read((state) => state);

  requireSuccess(await execute("setReadState", input, fixture.store));
  const afterSuccess = fixture.store.read((state) => state);
  fixture.close();

  for (const snapshot of [before, afterFailure]) {
    assert.equal(Object.hasOwn(snapshot.mutations, "interrupted"), false);
    for (const messageId of ["first", "second", "untouched"]) {
      assert.equal(snapshot.messages.receiver[messageId].metadata.readState, "unread");
      assert.equal(snapshot.messages.receiver[messageId].metadata.revision, "0");
    }
  }

  assert.equal(Object.hasOwn(afterSuccess.mutations, "interrupted"), true);
  assert.equal(afterSuccess.messages.receiver.first.metadata.readState, "read");
  assert.equal(afterSuccess.messages.receiver.second.metadata.readState, "read");
  assert.equal(afterSuccess.messages.receiver.untouched.metadata.readState, "unread");
  assert.equal((await fixture.call("setReadState", input)).replayed, true);
});

test.test("Shared content survives staggered deletion and pruning until the last real reference disappears", async (testContext) => {
  const fixture = await createSnapshotFixture(testContext);
  const body = { text: "one shared body", nested: [false, 2] };
  const database = new sqlite.DatabaseSync(fixture.databaseFilePath, { readOnly: true });
  testContext.after(() => database.close());

  for (const messageId of ["first", "second"]) requireSuccess(await fixture.call("sendMessage", { messageId, recipientAddresses: [{ instanceId: "test-instance", mailboxId: "receiver" }], body }));
  assert.equal(database.prepare("SELECT count(*) AS count FROM bodies").get().count, 1);

  requireSuccess(await fixture.call("deleteInboxMessages", { requestId: "delete-first", mailboxId: "receiver", messageIds: ["first"] }));
  requireSuccess(await fixture.call("pruneOutboxMessage", { requestId: "prune-first", mailboxId: "sender", messageId: "first" }));
  requireSuccess(await fixture.call("setFocus", { requestId: "unrelated-focus", mailboxId: "receiver", enabled: true }));
  assert.equal(database.prepare("SELECT count(*) AS count FROM bodies").get().count, 1);
  assert.deepEqual(requireSuccess(await fixture.call("getOutboxMessage", { mailboxId: "sender", messageId: "second" })).body, body);
  assert.deepEqual(requireSuccess(await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "second" })).body, body);

  requireSuccess(await fixture.call("pruneOutboxMessage", { requestId: "prune-second", mailboxId: "sender", messageId: "second" }));
  assert.equal(database.prepare("SELECT count(*) AS count FROM bodies").get().count, 1);
  assert.deepEqual(requireSuccess(await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId: "second" })).body, body);
  requireSuccess(await fixture.call("deleteInboxMessages", { requestId: "delete-second", mailboxId: "receiver", messageIds: ["second"] }));
  assert.equal(database.prepare("SELECT count(*) AS count FROM bodies").get().count, 0);

  for (const messageId of ["first", "second"]) {
    assert.equal(requireSuccess(await fixture.call("getOutboxMessage", { mailboxId: "sender", messageId })).contentAvailable, false);
    assert.equal(requireSuccess(await fixture.call("sendMessage", { messageId, recipientAddresses: [{ instanceId: "test-instance", mailboxId: "receiver" }], body })).overall, "accepted");
    assert.equal((await fixture.call("getInboxMessage", { mailboxId: "receiver", messageId })).error.code, "MESSAGE_NOT_FOUND");
  }
  assert.equal(database.prepare("SELECT count(*) AS count FROM bodies").get().count, 0);
});

async function createSnapshotFixture(testContext) {
  const fixture = await createFixture(testContext);
  const store = openStore(fixture.context);
  let closed = false;

  function close() {
    if (closed) return;
    store.close();
    closed = true;
  }

  testContext.after(close);
  requireSuccess(await fixture.call("createMailbox", { mailboxId: "sender" }));
  requireSuccess(await fixture.call("createMailbox", { mailboxId: "receiver" }));
  return { ...fixture, store, close };
}

function requireSuccess(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.data;
}
