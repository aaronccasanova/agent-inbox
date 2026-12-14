import * as assert from "node:assert/strict";
import * as sqlite from "node:sqlite";
import * as test from "node:test";

import { createFixture } from "../../../tests/helpers.mjs";

import { execute } from "../src/index.mjs";
import { InboxError } from "../src/errors.mjs";
import { openStore } from "../src/storage.mjs";

test.test("Escaped read and transaction snapshots retain captured rows after later writes and store closure", async (testContext) => {
  const fixture = await createSnapshotFixture(testContext);

  for (const messageId of ["first", "second"]) requireSuccess(await fixture.call("sendMessage", {
    messageId, recipientInboxIds: ["receiver"], body: { messageId, nested: [1, false, null] },
  }));

  const readSnapshot = fixture.store.read((state) => state);
  const transactionSnapshot = fixture.store.transact((state) => {
    state.engine.clockAnomalyCount = 1;
    return state;
  });

  requireSuccess(await fixture.call("setReadState", { requestId: "read-first", inboxId: "receiver", messageIds: ["first"], readState: "read" }));
  requireSuccess(await fixture.call("deleteMessages", { requestId: "delete-second", inboxId: "receiver", messageIds: ["second"] }));
  requireSuccess(await fixture.call("pruneOutgoingMessage", { requestId: "prune-second", inboxId: "sender", messageId: "second" }));
  requireSuccess(await fixture.call("sendMessage", { messageId: "later", recipientInboxIds: ["receiver"], body: "later arrival" }));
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
  assert.equal(requireSuccess(await fixture.call("getMessage", { inboxId: "receiver", messageId: "first" })).metadata.readState, "read");
  assert.equal((await fixture.call("getMessage", { inboxId: "receiver", messageId: "second" })).error.code, "MESSAGE_NOT_FOUND");
});

test.test("Closed-store snapshots remain cloneable and cloned nested records are independent", async (testContext) => {
  const fixture = await createSnapshotFixture(testContext);
  const body = { text: "detached body", nested: [{ value: 42 }] };

  requireSuccess(await fixture.call("sendMessage", { messageId: "message", recipientInboxIds: ["receiver"], body }));
  const snapshot = fixture.store.read((state) => state);
  const message = requireSuccess(await fixture.call("getMessage", { inboxId: "receiver", messageId: "message" }));
  fixture.close();

  const clone = structuredClone(snapshot);

  assert.deepEqual(clone, JSON.parse(JSON.stringify(snapshot)));
  assert.equal(Object.hasOwn(clone, "loadBody"), false);
  clone.messages.receiver.message.metadata.readState = "read";
  clone.sends.message.intent.recipientAddresses[0].inboxId = "changed";
  delete clone.inboxes.receiver;
  message.body.nested[0].value = 99;

  assert.equal(snapshot.messages.receiver.message.metadata.readState, "unread");
  assert.equal(snapshot.sends.message.intent.recipientAddresses[0].inboxId, "receiver");
  assert.equal(snapshot.inboxes.receiver.inboxId, "receiver");
  assert.deepEqual(requireSuccess(await fixture.call("getMessage", { inboxId: "receiver", messageId: "message" })).body, body);
  assert.equal(requireSuccess(await fixture.call("getMessage", { inboxId: "receiver", messageId: "message" })).metadata.readState, "unread");
});

test.test("Prototype-like identifiers survive SQLite snapshots, scoped mutations, and cloned history as own keys", async (testContext) => {
  const fixture = await createSnapshotFixture(testContext);
  const messageIds = ["constructor", "toString", "valueOf", "hasOwnProperty"];
  const body = JSON.parse('{"__proto__":{"literal":true},"constructor":"body value"}');

  requireSuccess(await fixture.call("createInbox", { inboxId: "constructor" }));
  for (const messageId of messageIds) requireSuccess(await fixture.call("sendMessage", {
    messageId, recipientInboxIds: ["constructor"], body,
  }));

  const mutation = { requestId: "constructor", inboxId: "constructor", messageIds: ["constructor", "toString"], readState: "read" };
  requireSuccess(await fixture.call("setReadState", mutation));
  assert.equal((await fixture.call("setReadState", mutation)).replayed, true);
  assert.equal(requireSuccess(await fixture.call("getSendStatus", { messageId: "propertyIsEnumerable" })).found, false);
  assert.equal((await fixture.call("getInbox", { inboxId: "hasOwnProperty" })).error.code, "INBOX_NOT_FOUND");

  const snapshot = fixture.store.read((state) => state);
  fixture.close();
  const clone = structuredClone(snapshot);

  for (const state of [snapshot, clone]) {
    assert.equal(Object.hasOwn(state.inboxes, "constructor"), true);
    assert.equal(Object.hasOwn(state.mutations, "constructor"), true);
    assert.deepEqual(Object.keys(state.messages.constructor).sort(), [...messageIds].sort());

    for (const messageId of messageIds) {
      assert.equal(Object.hasOwn(state.sends, messageId), true);
      assert.equal(Object.hasOwn(state.messages.constructor, messageId), true);
      assert.equal(state.messages.constructor[messageId].metadata.messageId, messageId);
      assert.equal(state.messages.constructor[messageId].metadata.readState, ["constructor", "toString"].includes(messageId) ? "read" : "unread");
    }
  }

  for (const messageId of messageIds) assert.deepEqual(requireSuccess(await fixture.call("getMessage", { inboxId: "constructor", messageId })).body, body);
});

test.test("A failed scoped mutation rolls back selected rows and its receipt while escaped snapshots stay unchanged", async (testContext) => {
  const fixture = await createSnapshotFixture(testContext);

  for (const messageId of ["first", "second", "untouched"]) requireSuccess(await fixture.call("sendMessage", { messageId, recipientInboxIds: ["receiver"], body: messageId }));

  const before = fixture.store.read((state) => state);
  const input = { requestId: "interrupted", inboxId: "receiver", messageIds: ["first", "second"], readState: "read" };
  let interrupted = false;
  const failure = await execute("setReadState", input, fixture.store, {
    fault(phase) {
      if (phase !== "beforeMutationCommit") return;
      interrupted = true;
      throw new InboxError("STORAGE_UNAVAILABLE", "Injected failure before commit", { sqliteCode: 10 }, true, "noEffect");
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

  for (const messageId of ["first", "second"]) requireSuccess(await fixture.call("sendMessage", { messageId, recipientInboxIds: ["receiver"], body }));
  assert.equal(database.prepare("SELECT count(*) AS count FROM bodies").get().count, 1);

  requireSuccess(await fixture.call("deleteMessages", { requestId: "delete-first", inboxId: "receiver", messageIds: ["first"] }));
  requireSuccess(await fixture.call("pruneOutgoingMessage", { requestId: "prune-first", inboxId: "sender", messageId: "first" }));
  requireSuccess(await fixture.call("setFocus", { requestId: "unrelated-focus", inboxId: "receiver", enabled: true }));
  assert.equal(database.prepare("SELECT count(*) AS count FROM bodies").get().count, 1);
  assert.deepEqual(requireSuccess(await fixture.call("getOutgoingMessage", { inboxId: "sender", messageId: "second" })).body, body);
  assert.deepEqual(requireSuccess(await fixture.call("getMessage", { inboxId: "receiver", messageId: "second" })).body, body);

  requireSuccess(await fixture.call("pruneOutgoingMessage", { requestId: "prune-second", inboxId: "sender", messageId: "second" }));
  assert.equal(database.prepare("SELECT count(*) AS count FROM bodies").get().count, 1);
  assert.deepEqual(requireSuccess(await fixture.call("getMessage", { inboxId: "receiver", messageId: "second" })).body, body);
  requireSuccess(await fixture.call("deleteMessages", { requestId: "delete-second", inboxId: "receiver", messageIds: ["second"] }));
  assert.equal(database.prepare("SELECT count(*) AS count FROM bodies").get().count, 0);

  for (const messageId of ["first", "second"]) {
    assert.equal(requireSuccess(await fixture.call("getOutgoingMessage", { inboxId: "sender", messageId })).contentAvailable, false);
    assert.equal(requireSuccess(await fixture.call("sendMessage", { messageId, recipientInboxIds: ["receiver"], body })).overall, "accepted");
    assert.equal((await fixture.call("getMessage", { inboxId: "receiver", messageId })).error.code, "MESSAGE_NOT_FOUND");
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
  requireSuccess(await fixture.call("createInbox", { inboxId: "sender" }));
  requireSuccess(await fixture.call("createInbox", { inboxId: "receiver" }));
  return { ...fixture, store, close };
}

function requireSuccess(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.data;
}
