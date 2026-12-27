// Run with tsc --noEmit --strict --target es2022 --module nodenext packages/core/test/notification-contracts.test.mts
import {
  configureRoute, execute, getSchemaDocument, parseJson, startEngine, stepEngine,
  validateActionResult, validateCommandNotice, validateHandlerResult, validateHttpAcknowledgment, validateNotice,
  type ActionResult, type CommandNotice, type EngineOptions, type HandlerResult,
  type HttpAcknowledgment, type Notice, type NotificationAction, type NotificationHandler,
} from "../src/index.mjs";

// Compile only. No engine or storage operation runs when a test runner loads this file.
async function checkNotificationTypes(payload: unknown) {
  const notice: Notice = validateNotice(payload);
  const commandNotice: CommandNotice = validateCommandNotice(payload);
  const actionResult: ActionResult = validateActionResult(payload);
  const handlerResult: HandlerResult = validateHandlerResult(payload);
  const acknowledgment: HttpAcknowledgment = validateHttpAcknowledgment(payload);

  const command: NotificationAction = {
    kind: "command", executableFilePath: commandNotice.inspectionCommand.executable,
    workingDirPath: "/tmp", arguments: [],
  };
  const http: NotificationAction = { kind: "http", url: "https://receiver.example/", credentialRef: "endpoint" };
  const handler: NotificationAction = { kind: "handler", name: "publish", input: { channel: "builds" } };

  const options: EngineOptions = {
    handlers: {
      async publish(notice, { signal, deadlineMs, input }) {
        if (signal.aborted || deadlineMs <= 0) return { outcome: "uncertain" };
        if (!input || notice.eligibleCount < 1) return { outcome: "blocked" };
        return { outcome: "submitted" };
      },
    },
    credentialProviders: { endpoint: ({ signal }) => signal.aborted ? null : "test" },
  };

  const context = { instanceManifestFilePath: "/tmp/instance.json" };

  for (const action of [command, http, handler]) {
    const result = await configureRoute(context, { requestId: action.kind, mailboxId: notice.mailboxId, action });
    if (result.ok) result.data.resources[0].changedFields.action?.kind;
  }

  const handle = await startEngine(context, {}, options);
  handle.started.skippedRoutes.map((route) => route.reason);
  await handle.stop();
  const step = await stepEngine(context, { maxAttempts: 3 }, options);
  if (step.ok) step.data.engineObservation.skippedRoutes.map((route) => route.routeRevision);

  await execute("stepEngine", {}, context, options);
  getSchemaDocument().notifications.httpAcknowledgment;
  validateHttpAcknowledgment(parseJson(JSON.stringify(acknowledgment)));

  const unversioned: HandlerResult = { outcome: "busy" };
  const versioned: ActionResult = acknowledgment;
  const validAcknowledgment: HttpAcknowledgment = { ...actionResult, noticeId: notice.noticeId };

  // @ts-expect-error Commands use the versioned action result.
  const missingVersion: ActionResult = unversioned;
  // @ts-expect-error Acknowledgments require the notice ID.
  const missingNoticeId: HttpAcknowledgment = versioned;
  // @ts-expect-error Only the engine can establish that invocation never began.
  const invalidHandler: NotificationHandler = () => ({ outcome: "canceledBeforeInvocation" });
  // @ts-expect-error Portable notices have no local command.
  notice.inspectionCommand;
  // @ts-expect-error Diagnostics must be strings.
  const invalidResult: HandlerResult = { outcome: "blocked", message: 2 };
  // @ts-expect-error A stored route cannot contain a callback.
  const invalidBinding: NotificationAction = { kind: "handler", name: "publish", input: () => {} };
  // @ts-expect-error HTTP actions store a credential reference.
  const invalidHttp: NotificationAction = { kind: "http", url: "https://receiver.example/", token: "secret" };
  // @ts-expect-error A handler result may omit the version.
  const requiredVersion: 1 = handlerResult.version;
  // @ts-expect-error The ID is present only when enabled.
  const requiredId: string = notice.effectId;
  // @ts-expect-error The type of the notice ID is independent of its presence in a validated receipt.
  const numericId: number = validAcknowledgment.noticeId;
}
