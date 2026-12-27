import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";

import { execute } from "../src/index.mjs";
import { canonicalize } from "../src/json.mjs";
import { getSchema, operationSchemas, validateSchema } from "../src/schema.mjs";
import { executeOperation, getEffectiveMode, getPublicRoute } from "../src/operations.mjs";
import { defaults } from "../src/settings.mjs";

const initialNow = "2026-01-01T00:00:00.000Z";

// Pure transition cases isolate operation behavior. The final SQLite cases
// verify durable request replay through the public API and fresh store opens.
test.test("A04/A08: mailbox creation preserves controls and sends deduplicate recipient IDs", () => {
  const fixture = createFixture();

  fixture.call("setFocus", { requestId: "focus", mailboxId: "recipient", enabled: true, allowBypass: true });

  const mailboxBefore = fixture.call("getMailbox", { mailboxId: "recipient" });
  const creation = fixture.call("createMailbox", { mailboxId: "recipient" });

  assert.equal(creation.created, false);
  assert.equal(creation.mailbox.registrationPosition, mailboxBefore.registrationPosition);
  assert.deepEqual(creation.mailbox.focus, { enabled: true, allowBypass: true });

  const sendResult = fixture.send("message", { recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }, { instanceId: "instance", mailboxId: "recipient" }] });

  assert.equal(sendResult.recipients.length, 1);
  assert.equal(sendResult.recipients[0].position, "1");
  assert.equal(Object.keys(fixture.state.messages.recipient).length, 1);
});

test.test("A06: creating a rejected destination cannot make the old send deliver", () => {
  const fixture = createFixture();

  const sendResult = fixture.send("message", { recipientAddresses: [{ instanceId: "instance", mailboxId: "missing" }, { instanceId: "instance", mailboxId: "recipient" }] });

  assert.equal(sendResult.overall, "partial");
  assert.equal(sendResult.recipients[0].code, "MAILBOX_NOT_FOUND");

  fixture.call("createMailbox", { mailboxId: "missing" });

  assert.deepEqual(fixture.send("message", { recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }, { instanceId: "instance", mailboxId: "missing" }] }), sendResult);
  assert.equal(fixture.call("listInboxMessages", { mailboxId: "missing" }).items.length, 0);
  assert.equal(fixture.send("new-message", { recipientAddresses: [{ instanceId: "instance", mailboxId: "missing" }] }).overall, "accepted");
});

test.test("S05/S06: independent terminal outcomes survive partial-send recovery", () => {
  const fixture = createFixture(["recipient", "recovering"]);

  fixture.context.recipientAvailability = (mailboxId) => mailboxId === "recovering"
    ? { code: "STORAGE_UNAVAILABLE", evidence: "notAccepted" }
    : null;

  const sendResult = fixture.send("message", { recipientAddresses: [{ instanceId: "instance", mailboxId: "missing" }, { instanceId: "instance", mailboxId: "recovering" }, { instanceId: "instance", mailboxId: "recipient" }] });

  assert.equal(sendResult.overall, "unresolved");
  assert.deepEqual(sendResult.recipients.map((recipient) => recipient.status), ["rejected", "accepted", "unresolved"]);

  fixture.call("deleteInboxMessages", { requestId: "delete", mailboxId: "recipient", messageIds: ["message"] });
  fixture.call("createMailbox", { mailboxId: "missing" });

  fixture.context.recipientAvailability = undefined;
  fixture.context.now = "2026-01-01T00:01:00.000Z";

  const sendRecovered = fixture.send("message", { recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }, { instanceId: "instance", mailboxId: "missing" }, { instanceId: "instance", mailboxId: "recovering" }] });

  assert.equal(sendRecovered.overall, "partial");
  assert.deepEqual(sendRecovered.recipients.slice(0, 2), sendResult.recipients.slice(0, 2));
  assert.equal(sendRecovered.recipients[2].status, "accepted");
  assert.equal(sendRecovered.recipients[2].acceptedAt, fixture.context.now);
  assert.equal(fixture.state.messages.recipient.message.deleted, true);
  assert.equal(Object.keys(fixture.state.messages.missing).length, 0);
});

test.test("S12/S13: tightened limits preserve send replay and block only unresolved progress", () => {
  const fixture = createFixture(["recipient", "recovering"]);

  const sendAccepted = fixture.send("accepted", { body: "Long retained content" });

  fixture.context.recipientAvailability = (mailboxId) => mailboxId === "recovering" ? {} : null;

  const sendPartial = fixture.send("partial", {
    body: "Long retained content",
    recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }, { instanceId: "instance", mailboxId: "recovering" }],
  });

  fixture.call("setInstanceSettings", { requestId: "limits", settings: { limits: { bodyBytes: 1, recipientCount: 1 } } });
  fixture.context.recipientAvailability = undefined;

  assert.deepEqual(fixture.send("accepted", { body: "Long retained content" }), sendAccepted);

  const sendStillPartial = fixture.send("partial", {
    body: "Long retained content",
    recipientAddresses: [{ instanceId: "instance", mailboxId: "recovering" }, { instanceId: "instance", mailboxId: "recipient" }],
  });

  assert.equal(sendStillPartial.overall, "unresolved");
  assert.deepEqual(sendStillPartial.recipients[0], sendPartial.recipients[0]);
  assert.equal(sendStillPartial.recipients[1].code, "LIMIT_EXCEEDED");
  assert.equal(sendStillPartial.recipients[1].evidence, "notAccepted");

  assert.throws(() => fixture.send("new", { body: "Long retained content" }), { code: "LIMIT_EXCEEDED" });
  assert.equal(Object.hasOwn(fixture.state.sends, "new"), false);
});

test.test("S07/S08/S24: replay cannot resurrect content or reset recipient state", () => {
  const fixture = createFixture(["recipient", "second"]);

  const sendInput = { body: { secretContent: "unique-body-marker" }, recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }, { instanceId: "instance", mailboxId: "second" }] };
  const sendResult = fixture.send("message", sendInput);

  fixture.call("setReadState", { requestId: "read", mailboxId: "second", messageIds: ["message"], readState: "read" });
  fixture.call("setPlacement", { requestId: "archive", mailboxId: "second", messageIds: ["message"], placement: "archived" });
  fixture.call("setNotificationMode", {
    requestId: "mute", scope: { kind: "messages", mailboxId: "second", messageIds: ["message"] },
    notificationMode: { mode: "muted" },
  });

  const secondBefore = fixture.call("getInboxMessage", { mailboxId: "second", messageId: "message" });
  const deletion = fixture.call("deleteInboxMessages", { requestId: "delete", mailboxId: "recipient", messageIds: ["message"] });

  assert.deepEqual(fixture.send("message", sendInput), sendResult);
  assert.deepEqual(fixture.call("getInboxMessage", { mailboxId: "second", messageId: "message" }), secondBefore);
  assert.throws(() => fixture.call("getInboxMessage", { mailboxId: "recipient", messageId: "message" }), { code: "MESSAGE_NOT_FOUND" });
  assert.deepEqual(Object.keys(fixture.state.messages.recipient.message).sort(), ["deleted", "metadata"]);
  assert.deepEqual(Object.keys(fixture.state.messages.recipient.message.metadata).sort(), ["mailboxId", "messageId", "originInstanceId", "position", "revision"]);
  assert.equal(JSON.stringify(deletion).includes("unique-body-marker"), false);
  assert.equal(JSON.stringify(fixture.call("getSendStatus", { messageId: "message" })).includes("unique-body-marker"), false);

  fixture.call("deleteInboxMessages", { requestId: "delete-second", mailboxId: "second", messageIds: ["message"] });

  assert.equal(JSON.stringify(fixture.state.messages).includes("unique-body-marker"), false);
  assert.equal(JSON.stringify(fixture.call("getOutboxMessage", { mailboxId: "recipient", messageId: "message" })).includes("unique-body-marker"), true);
});

test.test("S14/S15/S17: canonical intent ignores key/recipient ordering and preserves body array ordering", () => {
  const fixture = createFixture(["recipient", "second"]);

  const sendResult = fixture.send("message", {
    body: { number: -0, entries: [1, 2] }, recipientAddresses: [{ instanceId: "instance", mailboxId: "second" }, { instanceId: "instance", mailboxId: "recipient" }],
  });

  assert.deepEqual(fixture.send("message", {
    body: { entries: [1, 2], number: 0 }, recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }, { instanceId: "instance", mailboxId: "second" }, { instanceId: "instance", mailboxId: "recipient" }],
  }), sendResult);

  for (const patch of [
    { body: { entries: [2, 1], number: 0 } },
    { body: { entries: [1, 2], number: 0 }, bypassFocus: true },
    { body: { entries: [1, 2], number: 0 }, replyAddress: { instanceId: "instance", mailboxId: "return" } },
  ]) {
    assert.throws(() => fixture.send("message", { ...patch, recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }, { instanceId: "instance", mailboxId: "second" }] }), {
      code: "INTENT_CONFLICT",
    });
  }

  assert.equal(fixture.state.mailboxes.recipient.messagePosition, "1");
});

test.test("S19-S23: reply resolution is explicit, does not reply-all, and changes no state", () => {
  const fixture = createFixture(["recipient", "second", "sender"]);

  fixture.send("default-return");
  fixture.send("sender-return", { senderMailboxId: "sender" });
  fixture.send("explicit-return", { senderMailboxId: "sender", replyAddress: { instanceId: "instance", mailboxId: "return" }, recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }, { instanceId: "instance", mailboxId: "second" }] });

  assert.deepEqual(fixture.call("resolveReply", { mailboxId: "recipient", messageId: "default-return" }), {
    recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }], inReplyToMessageId: "default-return", inReplyToOriginInstanceId: "instance",
  });

  assert.deepEqual(fixture.call("resolveReply", { mailboxId: "recipient", messageId: "sender-return" }), {
    recipientAddresses: [{ instanceId: "instance", mailboxId: "sender" }], inReplyToMessageId: "sender-return", inReplyToOriginInstanceId: "instance",
  });

  assert.deepEqual(fixture.call("resolveReply", { mailboxId: "recipient", messageId: "explicit-return" }), {
    recipientAddresses: [{ instanceId: "instance", mailboxId: "return" }], inReplyToMessageId: "explicit-return", inReplyToOriginInstanceId: "instance",
  });

  const reply = fixture.send("reply", {
    recipientAddresses: [{ instanceId: "instance", mailboxId: "return" }], inReplyToMessageId: "explicit-return",
  });

  assert.equal(reply.overall, "rejected");
  assert.equal(fixture.call("getInboxMessage", { mailboxId: "recipient", messageId: "explicit-return" }).metadata.readState, "unread");
});

test.test("I01/I03/I05: reads are observational and independent state fields survive updates", () => {
  const fixture = createFixture();

  fixture.send("message");

  const itemBefore = structuredClone(fixture.state.messages.recipient.message);

  fixture.call("getInboxMessage", { mailboxId: "recipient", messageId: "message" });
  fixture.call("listInboxMessages", { mailboxId: "recipient" });

  assert.deepEqual(fixture.state.messages.recipient.message, itemBefore);

  fixture.call("setReadState", { requestId: "read", mailboxId: "recipient", messageIds: ["message"], readState: "read" });
  fixture.call("setPlacement", { requestId: "archive", mailboxId: "recipient", messageIds: ["message"], placement: "archived" });
  fixture.call("setPlacement", { requestId: "restore", mailboxId: "recipient", messageIds: ["message"], placement: "inbox" });

  const message = fixture.call("getInboxMessage", { mailboxId: "recipient", messageId: "message" });

  assert.equal(message.metadata.readState, "read");
  assert.equal(message.metadata.placement, "inbox");
  assert.equal(message.body, "content");
  assert.equal(fixture.state.messages.recipient.message.generation, "1");
});

test.test("I10/I11: selected-set validation and revisions are atomic before field changes", () => {
  const fixture = createFixture();

  fixture.send("first");
  fixture.send("second");

  assert.throws(() => fixture.call("setReadState", {
    requestId: "missing", mailboxId: "recipient", messageIds: ["first", "missing"], readState: "read",
  }), { code: "MESSAGE_NOT_FOUND" });

  assert.equal(fixture.state.messages.recipient.first.metadata.readState, "unread");

  assert.throws(() => fixture.call("setReadState", {
    requestId: "stale", mailboxId: "recipient", messageIds: ["first", "second"], readState: "read",
    expectedRevisions: { first: "0", second: "1" },
  }), { code: "REVISION_CONFLICT" });

  assert.equal(fixture.state.messages.recipient.first.metadata.revision, "0");
  assert.equal(fixture.state.messages.recipient.second.metadata.revision, "0");
});

test.test("I12/I14: no-op controls and repeated deletion preserve terminal revisions", () => {
  const fixture = createFixture();

  fixture.send("message");

  const unchanged = fixture.call("setReadState", {
    requestId: "unread", mailboxId: "recipient", messageIds: ["message"], readState: "unread",
  });

  assert.equal(unchanged.changed, false);
  assert.deepEqual(unchanged.resources[0].changedFields, {});
  assert.equal(fixture.state.messages.recipient.message.generation, "1");

  const deletion = fixture.call("deleteInboxMessages", { requestId: "delete", mailboxId: "recipient", messageIds: ["message"] });
  const deletionRepeated = fixture.call("deleteInboxMessages", {
    requestId: "delete-again", mailboxId: "recipient", messageIds: ["message"],
    expectedRevisions: { message: deletion.resources[0].revision },
  });

  assert.equal(deletion.changed, true);
  assert.equal(deletionRepeated.changed, false);
  assert.equal(deletionRepeated.resources[0].deleted, true);
  assert.equal(deletionRepeated.resources[0].revision, deletion.resources[0].revision);

  assert.throws(() => fixture.call("deleteInboxMessages", {
    requestId: "delete-stale", mailboxId: "recipient", messageIds: ["message"], expectedRevisions: { message: "0" },
  }), { code: "REVISION_CONFLICT" });

  assert.throws(() => fixture.call("deleteInboxMessages", {
    requestId: "delete-unknown", mailboxId: "recipient", messageIds: ["unknown"],
  }), { code: "MESSAGE_NOT_FOUND" });
});

test.test("N04/N07-N12: item and mailbox controls are independent and expiry is observational", () => {
  const fixture = createFixture();

  fixture.send("quiet", { quiet: true });
  fixture.send("ordinary");

  const generationBefore = fixture.state.messages.recipient.quiet.generation;

  fixture.call("setNotificationMode", {
    requestId: "mailbox-mute", scope: { kind: "mailbox", mailboxId: "recipient" }, notificationMode: { mode: "muted" },
  });
  fixture.call("setNotificationMode", {
    requestId: "message-resume", scope: { kind: "messages", mailboxId: "recipient", messageIds: ["quiet"] }, notificationMode: { mode: "active" },
  });

  assert.equal(fixture.state.mailboxes.recipient.notificationMode.mode, "muted");
  assert.equal(fixture.state.messages.recipient.quiet.metadata.notificationMode.mode, "active");
  assert.equal(fixture.state.messages.recipient.quiet.metadata.readState, "unread");
  assert.equal(fixture.state.messages.recipient.quiet.generation, generationBefore);

  fixture.call("setNotificationMode", {
    requestId: "snooze", scope: { kind: "mailbox", mailboxId: "recipient" },
    notificationMode: { mode: "snoozed", until: "2026-01-01T00:01:00.000Z" },
  });

  fixture.context.now = "2026-01-01T00:02:00.000Z";

  const mailbox = fixture.call("getMailbox", { mailboxId: "recipient" });

  assert.equal(mailbox.notificationMode.mode, "snoozed");
  assert.equal(mailbox.effectiveNotificationMode.mode, "active");

  fixture.call("setNotificationMode", {
    requestId: "new-mute", scope: { kind: "mailbox", mailboxId: "recipient" }, notificationMode: { mode: "muted" },
  });

  assert.equal(getEffectiveMode(fixture.state.mailboxes.recipient.notificationMode, "2027-01-01T00:00:00.000Z").mode, "muted");
  assert.throws(() => fixture.call("setNotificationMode", {
    requestId: "past", scope: { kind: "mailbox", mailboxId: "recipient" },
    notificationMode: { mode: "snoozed", until: "2026-01-01T00:01:00.000Z" },
  }), { code: "INVALID_INPUT" });
});

test.test("N14/N15/N22-N24: only base availability transitions rearm work", () => {
  const fixture = createFixture();

  fixture.send("message");

  const item = fixture.state.messages.recipient.message;

  item.repeatStage = 2;
  item.dueAt = "2026-01-01T00:03:00.000Z";

  fixture.call("setFocus", { requestId: "focus", mailboxId: "recipient", enabled: true, allowBypass: true });
  fixture.call("setFocus", { requestId: "unfocus", mailboxId: "recipient", enabled: false });

  assert.deepEqual(fixture.state.mailboxes.recipient.focus, { enabled: false, allowBypass: true });
  assert.equal(item.repeatStage, 2);
  assert.equal(item.dueAt, "2026-01-01T00:03:00.000Z");

  fixture.call("setPlacement", { requestId: "archive", mailboxId: "recipient", messageIds: ["message"], placement: "archived" });
  fixture.call("setReadState", { requestId: "read", mailboxId: "recipient", messageIds: ["message"], readState: "read" });
  fixture.call("setReadState", { requestId: "unread", mailboxId: "recipient", messageIds: ["message"], readState: "unread" });

  assert.equal(item.generation, "1");
  assert.equal(item.repeatStage, 2);

  fixture.context.now = "2026-01-01T00:02:00.000Z";
  fixture.call("setPlacement", { requestId: "restore", mailboxId: "recipient", messageIds: ["message"], placement: "inbox" });

  assert.equal(item.generation, "2");
  assert.equal(item.metadata.readState, "unread");
  assert.equal(item.repeatStage, 0);
  assert.equal(item.dueAt, fixture.context.now);

  fixture.call("setPlacement", { requestId: "restore-noop", mailboxId: "recipient", messageIds: ["message"], placement: "inbox" });

  assert.equal(item.generation, "2");
});

test.test("L01-L05: pagination bounds arrivals, permits empty pages, and advances through live filters", () => {
  const fixture = createFixture();

  for (const messageId of ["first", "second", "third", "fourth"]) fixture.send(messageId);

  fixture.call("setReadState", { requestId: "read", mailboxId: "recipient", messageIds: ["first", "second"], readState: "read" });

  const firstPage = fixture.call("listInboxMessages", { mailboxId: "recipient", readState: "unread", limit: 2 });

  assert.deepEqual(firstPage.items, []);
  assert.equal(firstPage.upperPosition, "4");
  assert.equal(typeof firstPage.nextCursor, "string");

  fixture.send("later");
  fixture.call("setPlacement", { requestId: "archive", mailboxId: "recipient", messageIds: ["third"], placement: "archived" });

  const secondPage = fixture.call("listInboxMessages", { mailboxId: "recipient", cursor: firstPage.nextCursor });

  assert.deepEqual(secondPage.items.map((metadata) => metadata.messageId), ["fourth"]);
  assert.equal(secondPage.nextCursor, null);
  assert.equal(secondPage.upperPosition, "4");

  fixture.call("setPlacement", { requestId: "restore", mailboxId: "recipient", messageIds: ["third"], placement: "inbox" });

  assert.deepEqual(fixture.call("listInboxMessages", { mailboxId: "recipient", readState: "unread" }).items.map((metadata) => metadata.messageId), ["third", "fourth", "later"]);
});

test.test("L06/L07: cursors bind scope, filters, and size without exposing bodies", () => {
  const fixture = createFixture(["recipient", "second"]);

  fixture.send("first", { body: "private-body-marker".repeat(16384) });
  fixture.send("second");

  const firstPage = fixture.call("listInboxMessages", { mailboxId: "recipient", limit: 1, readState: "unread" });

  assert.equal(JSON.stringify(firstPage).includes("private-body-marker"), false);
  assert.equal(Object.hasOwn(firstPage.items[0], "body"), false);

  for (const patch of [
    { mailboxId: "second" }, { mailboxId: "missing" }, { readState: "any" }, { placement: "archived" }, { limit: 2 },
    { cursor: `${firstPage.nextCursor}a` }, { noticeId: "unknown" },
  ]) {
    assert.throws(() => fixture.call("listInboxMessages", {
      mailboxId: "recipient", cursor: firstPage.nextCursor, ...patch,
    }), { code: "CURSOR_INVALID" });
  }

  const otherFixture = createFixture();

  assert.throws(() => otherFixture.call("listInboxMessages", { mailboxId: "recipient", cursor: firstPage.nextCursor }), {
    code: "CURSOR_INVALID",
  });

  fixture.call("setInstanceSettings", {
    requestId: "page-limit", settings: { limits: { pageSize: 1, pageSizeMax: 1 } },
  });

  assert.throws(() => fixture.call("listInboxMessages", { mailboxId: "recipient", limit: 2 }), { code: "LIMIT_EXCEEDED" });
});

test.test("L09/L10/N18: notice membership excludes older quiet, older not-due, and later arrivals", () => {
  const fixture = createFixture();

  for (let index = 0; index < 150; index += 1) fixture.send(`quiet-${index}`, { quiet: true });

  fixture.send("older-bypass", { bypassFocus: true });
  fixture.send("ordinary");
  fixture.send("due-bypass", { bypassFocus: true });
  fixture.addNotice("notice", ["due-bypass"]);
  fixture.send("later-bypass", { bypassFocus: true });

  fixture.state.messages.recipient["older-bypass"].dueAt = "2026-01-01T01:00:00.000Z";
  fixture.state.messages.recipient["due-bypass"].dueAt = "2026-01-01T00:01:00.000Z";

  const page = fixture.call("listInboxMessages", {
    mailboxId: "recipient", noticeId: "notice", readState: "unread", placement: "inbox",
  });

  assert.deepEqual(page.items.map((metadata) => metadata.messageId), ["due-bypass"]);
  assert.equal(page.upperPosition, "153");
  assert.equal(page.nextCursor, null);
  assert.equal(fixture.state.messages.recipient["due-bypass"].metadata.readState, "unread");
});

test.test("L11/L12: notice inspection uses current metadata without rechecking generation or eligibility", () => {
  const fixture = createFixture();

  fixture.send("message");
  fixture.addNotice("notice", ["message"]);
  fixture.call("setReadState", { requestId: "read", mailboxId: "recipient", messageIds: ["message"], readState: "read" });
  fixture.call("setPlacement", { requestId: "archive", mailboxId: "recipient", messageIds: ["message"], placement: "archived" });
  fixture.call("setNotificationMode", {
    requestId: "mute", scope: { kind: "messages", mailboxId: "recipient", messageIds: ["message"] }, notificationMode: { mode: "muted" },
  });

  assert.equal(fixture.call("listInboxMessages", { mailboxId: "recipient", noticeId: "notice", readState: "unread" }).items.length, 0);

  const pageAll = fixture.call("listInboxMessages", { mailboxId: "recipient", noticeId: "notice", readState: "any", placement: "any" });

  assert.equal(pageAll.items[0].readState, "read");
  assert.equal(pageAll.items[0].placement, "archived");
  assert.equal(pageAll.items[0].notificationMode.mode, "muted");

  fixture.call("setReadState", { requestId: "unread", mailboxId: "recipient", messageIds: ["message"], readState: "unread" });
  fixture.call("setPlacement", { requestId: "restore", mailboxId: "recipient", messageIds: ["message"], placement: "inbox" });

  assert.equal(fixture.state.messages.recipient.message.generation, "2");
  assert.equal(fixture.call("listInboxMessages", { mailboxId: "recipient", noticeId: "notice" }).items.length, 1);
  assert.equal(fixture.state.attempts.notice.coverage[0].generation, "1");

  fixture.call("deleteInboxMessages", { requestId: "delete", mailboxId: "recipient", messageIds: ["message"] });

  const pageDeleted = fixture.call("listInboxMessages", { mailboxId: "recipient", noticeId: "notice", placement: "any" });

  assert.deepEqual(pageDeleted.items, []);
  assert.equal(pageDeleted.nextCursor, null);
  assert.equal(fixture.state.attempts.notice.coveredCount, 1);
});

test.test("L13-L15: notice pagination inherits selection and fails if membership is pruned", () => {
  const fixture = createFixture(["recipient", "second"]);

  for (const messageId of ["first", "second", "third"]) fixture.send(messageId);

  fixture.addNotice("notice", ["first", "second", "third"]);

  fixture.call("setInstanceSettings", { requestId: "page-default", settings: { limits: { pageSize: 1 } } });

  const largerPage = fixture.call("listInboxMessages", { mailboxId: "recipient", noticeId: "notice", limit: 2 });

  assert.deepEqual(largerPage.items.map((metadata) => metadata.messageId), ["first", "second"]);

  const firstPage = fixture.call("listInboxMessages", { mailboxId: "recipient", noticeId: "notice" });
  const secondPage = fixture.call("listInboxMessages", { mailboxId: "recipient", cursor: firstPage.nextCursor });

  assert.deepEqual(firstPage.items.map((metadata) => metadata.messageId), ["first"]);
  assert.deepEqual(secondPage.items.map((metadata) => metadata.messageId), ["second"]);
  assert.equal(secondPage.upperPosition, "3");

  assert.throws(() => fixture.call("listInboxMessages", { mailboxId: "recipient", noticeId: "other", cursor: secondPage.nextCursor }), {
    code: "CURSOR_INVALID",
  });
  assert.throws(() => fixture.call("listInboxMessages", { mailboxId: "second", noticeId: "notice" }), {
    code: "NOTICE_UNAVAILABLE",
  });

  fixture.call("deleteInboxMessages", { requestId: "delete", mailboxId: "recipient", messageIds: ["third"] });
  delete fixture.state.attempts.notice;

  assert.throws(() => fixture.call("listInboxMessages", { mailboxId: "recipient", cursor: secondPage.nextCursor }), {
    code: "NOTICE_UNAVAILABLE",
  });
  assert.throws(() => fixture.call("listInboxMessages", { mailboxId: "recipient", noticeId: "notice" }), {
    code: "NOTICE_UNAVAILABLE",
  });

  assert.equal(fixture.call("listInboxMessages", { mailboxId: "recipient", limit: 10 }).items.length, 2);
});

test.test("L06: lowering a page maximum invalidates an existing larger cursor", () => {
  const fixture = createFixture();

  for (const messageId of ["first", "second", "third"]) fixture.send(messageId);

  const page = fixture.call("listInboxMessages", { mailboxId: "recipient", limit: 2 });

  fixture.call("setInstanceSettings", { requestId: "limit", settings: { limits: { pageSize: 1, pageSizeMax: 1 } } });

  assert.throws(() => fixture.call("listInboxMessages", { mailboxId: "recipient", cursor: page.nextCursor }), {
    code: "CURSOR_INVALID",
  });
});

test.test("N02/E13/E19/E21: route replacement preserves cooldown and slot, and secrets are redacted", () => {
  const fixture = createFixture();

  const action = { kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.exit(0)"], workingDirPath: process.cwd(), environment: { TOKEN: "secret-marker" } };
  const receipt = fixture.call("configureRoute", { requestId: "configure", mailboxId: "recipient", action });
  const route = fixture.state.routes.recipient;

  assert.equal(route.enabled, false);
  assert.equal(JSON.stringify(receipt).includes("secret-marker"), false);
  assert.equal(fixture.call("getRoute", { mailboxId: "recipient" }).route.action.environment.TOKEN, "[REDACTED]");

  fixture.call("setRouteEnabled", { requestId: "enable", mailboxId: "recipient", enabled: true });
  fixture.send("message");

  route.progress.retryNotBefore = "2026-01-01T00:05:00.000Z";
  route.progress.activeAttemptId = "active";
  route.progress.consecutiveFailures = 3;
  route.blocked = { code: "BLOCKED", message: "Repair required", since: initialNow, routeRevision: route.revision };

  const progressBefore = structuredClone(route.progress);

  fixture.call("configureRoute", {
    requestId: "replace", mailboxId: "recipient", action: { ...action, arguments: ["-e", "process.exit(1)"] },
    scheduleOverrides: { minimumIntervalMs: 10000 },
  });

  assert.equal(route.enabled, true);
  assert.deepEqual(route.progress, progressBefore);
  assert.equal(route.blocked, null);
  assert.equal(getPublicRoute(fixture.state, route, initialNow).effectiveSchedule.minimumIntervalMs, 10000);
  assert.equal(fixture.state.messages.recipient.message.dueAt, initialNow);

  route.blocked = { code: "BLOCKED", message: "Repair required", since: initialNow, routeRevision: route.revision };

  fixture.call("retryNotifications", { requestId: "retry", mailboxId: "recipient" });

  assert.equal(route.blocked, null);
  assert.deepEqual(route.progress, progressBefore);

  const routeBeforeInvalid = structuredClone(route);

  assert.throws(() => fixture.call("configureRoute", {
    requestId: "invalid", mailboxId: "recipient", action, scheduleOverrides: { minimumIntervalMs: 1 },
  }), { code: "CONFIG_INVALID" });

  assert.deepEqual(route, routeBeforeInvalid);
});

test.test("opaque IDs including constructor have no object-prototype behavior", () => {
  const fixture = createFixture(["constructor"]);

  fixture.send("constructor", { recipientAddresses: [{ instanceId: "instance", mailboxId: "constructor" }] });

  assert.equal(fixture.call("getInboxMessage", { mailboxId: "constructor", messageId: "constructor" }).body, "content");
  assert.equal(fixture.call("getSendStatus", { messageId: "toString" }).found, false);
  assert.throws(() => fixture.call("getMailbox", { mailboxId: "toString" }), { code: "MAILBOX_NOT_FOUND" });
});


test.test("I07-I09: SQLite replays historical control receipts without changing newer fields", async (testContext) => {
  const fixture = await createDurableFixture(testContext);

  await fixture.call("setReadState", {
    requestId: "read-first", mailboxId: "recipient", messageIds: ["message"], readState: "read",
  });

  const unreadInput = { requestId: "unread", mailboxId: "recipient", messageIds: ["message"], readState: "unread" };
  const unread = await fixture.call("setReadState", unreadInput);

  await fixture.call("setReadState", {
    requestId: "read-later", mailboxId: "recipient", messageIds: ["message"], readState: "read",
  });

  const unreadReplay = await fixture.call("setReadState", { ...unreadInput, messageIds: ["message", "message"] });

  assert.equal(unreadReplay.replayed, true);
  assert.equal(canonicalize(unreadReplay.data), canonicalize(unread.data));
  assert.equal((await fixture.call("getInboxMessage", { mailboxId: "recipient", messageId: "message" })).data.metadata.readState, "read");

  const muteInput = {
    requestId: "mute", scope: { kind: "messages", mailboxId: "recipient", messageIds: ["message"] },
    notificationMode: { mode: "muted" },
  };

  await fixture.call("setNotificationMode", muteInput);
  await fixture.call("setNotificationMode", {
    ...muteInput, requestId: "resume", notificationMode: { mode: "active" },
  });

  assert.equal((await fixture.call("setNotificationMode", muteInput)).replayed, true);
  assert.equal((await fixture.call("getInboxMessage", { mailboxId: "recipient", messageId: "message" })).data.metadata.notificationMode.mode, "active");

  const conflict = await fixture.call("setReadState", { ...unreadInput, readState: "read" });

  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, "INTENT_CONFLICT");

  await fixture.call("sendMessage", { messageId: "other", recipientAddresses: [{ instanceId: "durable-instance", mailboxId: "recipient" }], body: "other" });

  const selectionConflict = await fixture.call("setReadState", { ...unreadInput, messageIds: ["other"] });

  assert.equal(selectionConflict.error.code, "INTENT_CONFLICT");
  assert.equal((await fixture.call("getInboxMessage", { mailboxId: "recipient", messageId: "other" })).data.metadata.readState, "unread");

  const status = await fixture.call("getMutationStatus", { requestId: "unread" });

  assert.equal(status.data.found, true);
  assert.deepEqual(status.data.receipt, unread.data);
  assert.equal(status.data.error, null);
});

test.test("I08/I10: SQLite preserves omitted patch intent and terminal revision-conflict evidence", async (testContext) => {
  const fixture = await createDurableFixture(testContext);

  const focusInput = { requestId: "focus", mailboxId: "recipient", enabled: true };
  const focus = await fixture.call("setFocus", focusInput);

  await fixture.call("setFocus", {
    requestId: "bypass", mailboxId: "recipient", enabled: true, allowBypass: true,
  });

  const focusReplay = await fixture.call("setFocus", focusInput);

  assert.equal(focusReplay.replayed, true);
  assert.equal(canonicalize(focusReplay.data), canonicalize(focus.data));
  assert.deepEqual((await fixture.call("getMailbox", { mailboxId: "recipient" })).data.focus, {
    enabled: true, allowBypass: true,
  });

  const conditionalInput = {
    requestId: "conditional", mailboxId: "recipient", messageIds: ["message"], readState: "read",
    expectedRevisions: { message: "1" },
  };

  const conditional = await fixture.call("setReadState", conditionalInput);

  assert.equal(conditional.error.code, "REVISION_CONFLICT");

  await fixture.call("setPlacement", {
    requestId: "archive", mailboxId: "recipient", messageIds: ["message"], placement: "archived",
  });

  const conditionalReplay = await fixture.call("setReadState", conditionalInput);

  assert.equal(conditionalReplay.replayed, true);
  assert.equal(canonicalize(conditionalReplay.error), canonicalize(conditional.error));
  assert.equal((await fixture.call("getInboxMessage", { mailboxId: "recipient", messageId: "message" })).data.metadata.readState, "unread");

  const conditionalStatus = await fixture.call("getMutationStatus", { requestId: "conditional" });

  assert.equal(conditionalStatus.data.receipt, null);
  assert.deepEqual(conditionalStatus.data.error, conditional.error);
  assert.equal((await fixture.call("getMutationStatus", { requestId: "absent" })).data.found, false);
});

test.test("I15/S24: SQLite replays expired snooze and deletion after content is gone", async (testContext) => {
  const fixture = await createDurableFixture(testContext);

  const snoozeInput = {
    requestId: "snooze", scope: { kind: "messages", mailboxId: "recipient", messageIds: ["message"] },
    notificationMode: { mode: "snoozed", until: "2026-01-01T00:01:00.000Z" },
  };

  const snooze = await fixture.call("setNotificationMode", snoozeInput);

  fixture.now = "2026-01-01T01:00:00.000Z";

  const deletionInput = { requestId: "delete", mailboxId: "recipient", messageIds: ["message"] };
  const deletion = await fixture.call("deleteInboxMessages", deletionInput);
  const snoozeReplay = await fixture.call("setNotificationMode", snoozeInput);
  const deletionReplay = await fixture.call("deleteInboxMessages", deletionInput);

  assert.equal(snoozeReplay.replayed, true);
  assert.equal(canonicalize(snoozeReplay.data), canonicalize(snooze.data));
  assert.equal(deletionReplay.replayed, true);
  assert.equal(canonicalize(deletionReplay.data), canonicalize(deletion.data));
  assert.equal((await fixture.call("getInboxMessage", { mailboxId: "recipient", messageId: "message" })).error.code, "MESSAGE_NOT_FOUND");

  for (const observation of [
    await fixture.call("getSendStatus", { messageId: "message" }),
    await fixture.call("getMutationStatus", { requestId: "delete" }),
    await fixture.call("getMutationStatus", { requestId: "snooze" }),
  ]) {
    assert.equal(JSON.stringify(observation).includes("durable-private-body-marker"), false);
    assert.equal(JSON.stringify(observation).includes('"body"'), false);
  }
});


test.test("A09: bounded mailbox inventory captures recipients without including later registrations", () => {
  const fixture = createFixture(["first", "second"]);

  const firstPage = fixture.call("listMailboxes", { limit: 1 });

  fixture.call("createMailbox", { mailboxId: "later" });

  const secondPage = fixture.call("listMailboxes", { cursor: firstPage.nextCursor });
  const recipientAddresses = [...firstPage.items, ...secondPage.items].map(({ mailboxId }) => ({ instanceId: "instance", mailboxId }));

  assert.deepEqual(recipientAddresses.map((address) => address.mailboxId), ["first", "second"]);
  assert.equal(secondPage.upperPosition, "2");
  assert.equal(secondPage.nextCursor, null);
  assert.equal(fixture.send("announcement", { recipientAddresses }).recipients.length, 2);
  assert.equal(fixture.call("listInboxMessages", { mailboxId: "later" }).items.length, 0);
  assert.equal(fixture.call("listMailboxes", {}).items.length, 3);
});

test.test("S18/S21/I13: new IDs preserve intentional repeats and deletion never cascades", () => {
  const fixture = createFixture(["recipient", "second", "sender"]);

  fixture.send("original", { senderMailboxId: "sender", recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }, { instanceId: "instance", mailboxId: "second" }] });
  fixture.send("same-content-new-id", { senderMailboxId: "sender", recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }, { instanceId: "instance", mailboxId: "second" }] });

  const replyRoute = fixture.call("resolveReply", { mailboxId: "recipient", messageId: "original" });

  fixture.send("reply", { ...replyRoute, body: "reply content" });

  const listBefore = fixture.call("listInboxMessages", { mailboxId: "recipient" });

  assert.equal(listBefore.items.length, 2);

  fixture.call("deleteInboxMessages", { requestId: "delete", mailboxId: "recipient", messageIds: ["original"] });

  assert.equal(listBefore.items[0].messageId, "original");
  assert.throws(() => fixture.call("getInboxMessage", { mailboxId: "recipient", messageId: "original" }), { code: "MESSAGE_NOT_FOUND" });
  assert.equal(fixture.call("getInboxMessage", { mailboxId: "second", messageId: "original" }).body, "content");
  assert.equal(fixture.call("getInboxMessage", { mailboxId: "sender", messageId: "reply" }).body, "reply content");
  assert.equal(fixture.call("getInboxMessage", { mailboxId: "recipient", messageId: "same-content-new-id" }).body, "content");
  assert.equal(fixture.call("getInboxMessage", { mailboxId: "second", messageId: "original" }).metadata.readState, "unread");
});

test.test("N07/N08/N10/N23: scope replacements preserve other controls and pending progress", () => {
  const fixture = createFixture();

  fixture.send("selected");

  const item = fixture.state.messages.recipient.selected;

  item.repeatStage = 2;
  item.dueAt = "2026-01-01T00:05:00.000Z";

  fixture.call("setNotificationMode", {
    requestId: "item-mute", scope: { kind: "messages", mailboxId: "recipient", messageIds: ["selected"] },
    notificationMode: { mode: "muted" },
  });
  fixture.call("setNotificationMode", {
    requestId: "mailbox-mute", scope: { kind: "mailbox", mailboxId: "recipient" }, notificationMode: { mode: "muted" },
  });
  fixture.send("later");
  fixture.call("setNotificationMode", {
    requestId: "mailbox-resume", scope: { kind: "mailbox", mailboxId: "recipient" }, notificationMode: { mode: "active" },
  });

  assert.equal(item.metadata.notificationMode.mode, "muted");
  assert.equal(fixture.state.messages.recipient.later.metadata.notificationMode.mode, "active");
  assert.equal(item.repeatStage, 2);
  assert.equal(item.dueAt, "2026-01-01T00:05:00.000Z");
  assert.equal(item.generation, "1");

  fixture.call("setNotificationMode", {
    requestId: "item-snooze", scope: { kind: "messages", mailboxId: "recipient", messageIds: ["selected"] },
    notificationMode: { mode: "snoozed", until: "2026-01-01T00:10:00.000Z" },
  });
  fixture.call("setNotificationMode", {
    requestId: "item-resume", scope: { kind: "messages", mailboxId: "recipient", messageIds: ["selected"] }, notificationMode: { mode: "active" },
  });

  assert.equal(item.repeatStage, 2);
  assert.equal(item.dueAt, "2026-01-01T00:05:00.000Z");
  assert.equal(item.controlRevision, "3");
});

test.test("A10: independent SQLite instances isolate identical mailbox and message IDs", async (testContext) => {
  const first = await createDurableFixture(testContext);
  const second = await createDurableFixture(testContext);

  await first.call("sendMessage", { messageId: "isolation", recipientAddresses: [{ instanceId: "durable-instance", mailboxId: "recipient" }], body: "first instance" });
  await second.call("sendMessage", { messageId: "isolation", recipientAddresses: [{ instanceId: "durable-instance", mailboxId: "recipient" }], body: "second instance" });

  assert.equal((await first.call("getInboxMessage", { mailboxId: "recipient", messageId: "isolation" })).data.body, "first instance");
  assert.equal((await second.call("getInboxMessage", { mailboxId: "recipient", messageId: "isolation" })).data.body, "second instance");

  await first.call("deleteInboxMessages", { requestId: "delete", mailboxId: "recipient", messageIds: ["isolation"] });

  assert.equal((await first.call("getInboxMessage", { mailboxId: "recipient", messageId: "isolation" })).error.code, "MESSAGE_NOT_FOUND");
  assert.equal((await second.call("getInboxMessage", { mailboxId: "recipient", messageId: "isolation" })).data.body, "second instance");
});

test.test("I08: SQLite configure and settings replays cannot restore obsolete configuration", async (testContext) => {
  const fixture = await createDurableFixture(testContext);

  const configuration = {
    requestId: "configure", mailboxId: "recipient",
    action: { kind: "command", executableFilePath: process.execPath, arguments: ["-e", "process.exit(0)"], workingDirPath: process.cwd() },
    scheduleOverrides: { minimumIntervalMs: 1000 },
  };

  assert.equal((await fixture.call("configureRoute", configuration)).ok, true);
  assert.equal((await fixture.call("configureRoute", {
    ...configuration, requestId: "replacement", action: { ...configuration.action, arguments: ["-e", "process.exit(1)"] },
    scheduleOverrides: { minimumIntervalMs: 2000 },
  })).ok, true);
  assert.equal((await fixture.call("configureRoute", configuration)).replayed, true);

  const route = await fixture.call("getRoute", { mailboxId: "recipient" });

  assert.deepEqual(route.data.route.action.arguments, ["-e", "process.exit(1)"]);
  assert.equal(route.data.route.scheduleOverrides.minimumIntervalMs, 2000);

  const settingsInput = { requestId: "settings", settings: { limits: { bodyBytes: 100 } } };

  await fixture.call("setInstanceSettings", settingsInput);
  await fixture.call("setInstanceSettings", { requestId: "settings-new", settings: { limits: { bodyBytes: 200 } } });

  assert.equal((await fixture.call("setInstanceSettings", settingsInput)).replayed, true);
  assert.equal((await fixture.call("getInstance", {})).data.settings.limits.bodyBytes, 200);
});


test.test("L02/L03: scans terminate while arrivals continue and live read/deletion removes unscanned items", () => {
  const fixture = createFixture();

  for (let index = 0; index < 6; index += 1) fixture.send(`original-${index}`);

  const seen = [];
  let cursor;
  let pageNumber = 0;

  do {
    const page = fixture.call("listInboxMessages", {
      mailboxId: "recipient", readState: "unread", limit: 2, ...(cursor ? { cursor } : {}),
    });

    assert.equal(page.upperPosition, "6");
    seen.push(...page.items.map((metadata) => metadata.messageId));
    cursor = page.nextCursor;
    fixture.send(`arrival-${pageNumber}`);

    if (pageNumber === 0) {
      fixture.call("setReadState", { requestId: "read", mailboxId: "recipient", messageIds: ["original-2"], readState: "read" });
      fixture.call("deleteInboxMessages", { requestId: "delete", mailboxId: "recipient", messageIds: ["original-3"] });
    }

    pageNumber += 1;
    assert.ok(pageNumber <= 3);
  } while (cursor);

  assert.deepEqual(seen, ["original-0", "original-1", "original-4", "original-5"]);
  assert.equal(new Set(seen).size, seen.length);
  assert.equal(fixture.call("listInboxMessages", { mailboxId: "recipient", readState: "unread" }).items.length, 7);
});

async function createDurableFixture(testContext) {
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-operations-"));

  testContext.after(() => fs.rmSync(temporaryDirPath, { recursive: true, force: true }));

  const context = { instanceManifestFilePath: path.join(temporaryDirPath, "instance.json"), defaultMailboxId: "recipient" };

  const fixture = {
    now: initialNow,
    async call(operation, input) {
      const result = await execute(operation, input, context, { clock: () => Date.parse(fixture.now) });

      validateSchema(result, getSchema({ operation }).operations[operation].result, "result");

      return result;
    },
  };

  const creation = await fixture.call("createInstance", {
    instanceId: "durable-instance",
    manifestFilePath: context.instanceManifestFilePath,
    storage: { driver: "sqlite", options: { databaseFilePath: path.join(temporaryDirPath, "instance.sqlite") } },
  });

  assert.equal(creation.ok, true, JSON.stringify(creation.error));
  assert.equal((await fixture.call("createMailbox", { mailboxId: "recipient" })).ok, true);
  assert.equal((await fixture.call("sendMessage", {
    messageId: "message", recipientAddresses: [{ instanceId: "durable-instance", mailboxId: "recipient" }], body: "durable-private-body-marker",
  })).ok, true);

  return fixture;
}

function createFixture(mailboxIds = ["recipient"]) {
  const state = {
    instance: { instanceId: "instance", schemaVersion: 1, recoveryGeneration: "generation", recoveryBlocked: false, createdAt: initialNow, revision: "0", storageDriver: "sqlite", settings: structuredClone(defaults) },
    acceptances: {}, peers: {}, bodies: {}, bodySizes: {}, bodyBytesTotal: 0,
    cursorSecret: crypto.randomBytes(32).toString("hex"),
    mailboxes: Object.create(null),
    messages: Object.create(null),
    sends: Object.create(null),
    mutations: Object.create(null),
    routes: Object.create(null),
    attempts: Object.create(null),
    mailboxPosition: "0",
  };

  const context = { now: initialNow, defaultMailboxId: mailboxIds[0], instanceManifestFilePath: "/tmp/agent-mail-test-manifest.json" };

  const fixture = {
    state,
    context,
    call(operation, input) {
      const data = executeOperation(state, operation, input, context);

      validateSchema(data, operationSchemas[operation][1], "data");

      return data;
    },
    send(messageId, input = {}) {
      return fixture.call("sendMessage", { messageId, recipientAddresses: [{ instanceId: "instance", mailboxId: "recipient" }], body: "content", ...input });
    },
    addNotice(noticeId, messageIds, mailboxId = "recipient") {
      state.attempts[noticeId] = {
        attemptId: noticeId,
        mailboxId,
        coveredCount: messageIds.length,
        coverage: messageIds.map((messageId) => ({
          originInstanceId: state.instance.instanceId,
          messageId,
          position: state.messages[mailboxId][messageId].metadata.position,
          generation: state.messages[mailboxId][messageId].generation,
          controlRevision: state.messages[mailboxId][messageId].controlRevision,
          mailboxControlRevision: state.mailboxes[mailboxId].controlRevision,
        })),
      };
    },
  };

  for (const mailboxId of mailboxIds) fixture.call("createMailbox", { mailboxId });

  return fixture;
}
