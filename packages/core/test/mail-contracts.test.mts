import {
  createMailbox, execute, getInboxMessage, getOutboxMessage, iteratePages, sendMessage, setNotificationMode,
  type Address, type Context, type Mailbox, type Message, type MessageMetadata, type SendMessageInput,
} from "../src/index.mjs";

async function checkMailTypes(context: Context, address: Address) {
  const mailboxId = address.mailboxId;
  const messageId = "review";
  const creation = await createMailbox(context, { mailboxId });
  if (!creation.ok) return;
  const mailbox: Mailbox = creation.data.mailbox;
  const input: SendMessageInput = {
    senderMailboxId: mailbox.mailboxId, recipientAddresses: [address], replyAddress: address, messageId, body: "Review",
  };
  const sent = await sendMessage(context, input);
  if (sent.ok) sent.data.recipients.map((recipient) => recipient.mailboxId);

  const received = await getInboxMessage(context, { mailboxId, messageId });
  if (!received.ok) return;
  const message: Message = received.data;
  const metadata: MessageMetadata = message.metadata;
  const reply: string = metadata.replyMailboxId ?? metadata.senderMailboxId;

  const outbox = await getOutboxMessage(context, { mailboxId, messageId });
  if (outbox.ok) outbox.data.metadata.senderAddress.instanceId;
  for await (const page of iteratePages("listInboxMessages", { mailboxId }, context)) {
    if (page.ok) page.data.items.map((item) => item.originInstanceId);
  }

  await setNotificationMode(context, {
    requestId: "mute", scope: { kind: "messages", mailboxId, messageIds: [messageId] }, notificationMode: { mode: "muted" },
  });
  // @ts-expect-error A core send requires a recipient address.
  await sendMessage(context, { messageId, body: reply });
  // @ts-expect-error Local shorthand is available only through the CLI.
  await execute("sendMessage", { ...input, recipientAddresses: [mailboxId] }, context);
  // @ts-expect-error A snooze requires a deadline.
  await setNotificationMode(context, { requestId: "later", scope: { kind: "mailbox", mailboxId }, notificationMode: { mode: "snoozed" } });
}
