export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface Notice {
  version: 1;
  instanceId: string;
  mailboxId: string;
  noticeId: string;
  effectId?: string;
  createdAt: string;
  deadlineAt: string;
  eligibleCount: number;
  focusBypass: boolean;
  text: string;
}

export interface CommandNotice extends Notice {
  inspectionCommand: {
    executable: string;
    arguments: [
      "inbox", "list", "--instance", string,
      "--mailbox", string, "--notice-id", string,
      "--read-state", "unread", "--placement", "inbox",
    ];
  };
}

export interface ActionResult {
  version: 1;
  outcome: "submitted" | "temporaryFailure" | "busy" | "uncertain" | "blocked";
  code?: string;
  message?: string;
}

export type HandlerResult = Omit<ActionResult, "version"> & { version?: 1 };

export interface HttpAcknowledgment extends ActionResult {
  noticeId: string;
}

export function validateNotice(value: unknown): Notice;
export function validateCommandNotice(value: unknown): CommandNotice;
export function validateActionResult(value: unknown): ActionResult;
export function validateHandlerResult(value: unknown): HandlerResult;
export function validateHttpAcknowledgment(value: unknown): HttpAcknowledgment;

export type NotificationAction =
  | { kind: "command"; executableFilePath: string; arguments: string[]; workingDirPath: string; environment?: Record<string, string> }
  | { kind: "http"; url: string; allowInsecureLoopback?: boolean; credentialRef?: string }
  | { kind: "handler"; name: string; input?: JsonValue };

export interface AttemptContext {
  signal: AbortSignal;
  deadlineMs: number;
}

export interface HandlerContext extends AttemptContext {
  input: JsonValue | undefined;
}

export type NotificationHandler = (notice: Notice, context: HandlerContext) => HandlerResult | Promise<HandlerResult>;
export type CredentialProvider = (context: AttemptContext) => string | null | Promise<string | null>;

export interface EngineOptions {
  handlers?: Record<string, NotificationHandler>;
  credentialProviders?: Record<string, CredentialProvider>;
}

export interface EngineInput {
  inspectionExecutableFilePath?: string;
}

export interface StepInput extends EngineInput {
  maxAttempts?: number;
}

export interface SkippedRoute {
  mailboxId: string;
  routeRevision: string;
  reason: "missingHandler" | "missingCredentialProvider" | "missingInspectionExecutable";
}

export interface EngineObservation {
  status: "running" | "stopped" | "unknown";
  observedAt: string;
  ownerId: string | null;
  ownerEpoch: string | null;
  lastHeartbeatAt: string | null;
  lastReconciliationAt: string | null;
  lastReconciliationOwnerEpoch: string | null;
  activeAttemptCount: number | null;
  outboxActiveAttemptCount: number;
  blockedRouteCount: number | null;
  inspectionExecutableFilePath: string | null;
  skippedRoutes: SkippedRoute[];
}

export interface EngineStep {
  reconciled: boolean;
  attemptsStarted: number;
  attemptsSettled: number;
  outboxAttemptsStarted: number;
  outboxAttemptsSettled: number;
  uncertainAttemptIds: string[];
  remainingDue: boolean | null;
  nextEvaluationAt: string | null;
  stoppedReason: "idle" | "waiting" | "attemptLimit" | "budget";
  engineObservation: EngineObservation;
}

interface EngineStopped {
  event: "stopped";
  reason: "requested" | "signal" | "failure";
  uncertainAttemptIds: string[];
  engineObservation: EngineObservation;
}

export interface EngineHandle {
  started: EngineObservation;
  stop(reason?: "requested" | "signal"): Promise<Result<EngineStopped>>;
  completion: Promise<Result<EngineStopped>>;
}

export interface Schedule {
  eventTargetMs: number;
  reconcileIntervalMs: number;
  minimumIntervalMs: number;
  actionDeadlineMs: number;
  repeatDelaysMs: number[];
  failureDelaysMs: number[];
  jitterMinimumRatio: number;
}

export interface ConfigureRouteInput {
  requestId: string;
  mailboxId: string;
  expectedRevision?: string;
  action: NotificationAction;
  includeEffectId?: boolean;
  uncertainOutcomePolicy?: "retry" | "hold";
  scheduleOverrides?: Partial<Schedule>;
}

export interface Route extends Required<Omit<ConfigureRouteInput, "requestId" | "expectedRevision">> {
  enabled: boolean;
  revision: string;
  effectiveSchedule: Schedule;
  blocked: { code: string; message: string; since: string; routeRevision: string } | null;
  lastBlockEvidence?: { code: string; message: string; since: string; routeRevision: string; attemptId: string; position: string } | null;
  uncertainHold: { attemptId: string; routeRevision: string; since: string; code: string } | null;
  readiness: { attemptId: string; routeRevision: string; signaledAt: string | null } | null;
  progress: {
    lastAdmissionAt: string | null;
    retryNotBefore: string | null;
    consecutiveFailures: number;
    activeAttemptId: string | null;
    nextDueAt: string | null;
  };
}

export interface NotificationAttempt {
  attemptId: string;
  effectId?: string;
  mailboxId: string;
  position: string;
  routeRevision: string;
  ownerEpoch: string;
  admittedAt: string;
  deadlineAt: string;
  settledAt: string | null;
  outcome: ActionResult["outcome"] | "canceledBeforeInvocation" | null;
  code: string | null;
  diagnostic: string | null;
  diagnosticTruncated: boolean;
  coveredCount: number;
  staleResult: boolean;
}

export type NotificationMode = { mode: "active" | "muted" } | { mode: "snoozed"; until: string };

export interface MessageNotificationStatus {
  originInstanceId: string;
  messageId: string;
  retained: boolean;
  readState: "read" | "unread" | null;
  placement: "inbox" | "archived" | null;
  configuredMode: NotificationMode | null;
  effectiveMode: NotificationMode | null;
  eligible: boolean;
  dueAt: string | null;
  gateReasons: string[];
  generation: string | null;
  repeatStage: number | null;
}

export interface NotificationStatus {
  mailboxId: string;
  evaluatedAt: string;
  configuredMode: NotificationMode;
  effectiveMode: NotificationMode;
  focus: { enabled: boolean; allowBypass: boolean };
  route: Route | null;
  engineObservation: EngineObservation;
  counts: { unreadInbox: number | null; eligible: number | null; due: number | null };
  countsComplete: boolean;
  gateReasons: string[];
  nextEvaluationAt: string | null;
  retryNotBefore: string | null;
  activeAttempt: NotificationAttempt | null;
  messages: MessageNotificationStatus[] | null;
}

export interface Receipt {
  requestId: string;
  operation: string;
  recordedAt: string;
  changed: boolean;
  resources: {
    kind: "instance" | "mailbox" | "inboxMessage" | "route" | "outboxMessage" | "peer";
    originInstanceId?: string;
    id: string;
    mailboxId: string | null;
    revision: string;
    changedFields: Record<string, unknown> & { action?: NotificationAction };
    deleted: boolean;
  }[];
}

export interface InstanceContext {
  instanceManifestFilePath: string;
  defaultMailboxId?: string | null;
  deadlineMs?: number;
}

export interface Store {
  context: InstanceContext;
  instanceId: string;
  storageFilePath: string;
  changeSignalFilePath: string;
  read<Value>(callback: (state: Record<string, unknown>) => Value, options?: object): Value;
  transact<Value>(callback: (state: Record<string, unknown>) => Value, options?: object): Value;
  signalChanges(): void;
  close(): void;
}

export type Context = InstanceContext | Store;
export type ErrorOutcome = "noEffect" | "unknown" | "partial";

export class AgentMailError extends Error {
  constructor(code: string, message: string, details?: Record<string, unknown>, retryable?: boolean, outcome?: ErrorOutcome);
  code: string;
  details: Record<string, unknown>;
  retryable: boolean;
  outcome: ErrorOutcome;
}

export type Result<Data = Record<string, unknown>> = {
  version: 2;
  operation: string;
  instanceId: string | null;
  requestId: string | null;
  replayed: boolean;
} & (
  | { ok: true; data: Data; error: null }
  | { ok: false; data: null; error: Pick<AgentMailError, "code" | "message" | "retryable" | "outcome" | "details"> }
);

type JsonSchema = Record<string, unknown>;
export interface SchemaDocument {
  apiVersion: 2;
  operations: Record<string, { input: JsonSchema; result: JsonSchema }>;
  storageDrivers: Record<string, JsonSchema>;
  notifications: Record<"notice" | "commandNotice" | "actionResult" | "handlerResult" | "httpAcknowledgment", JsonSchema>;
}

interface Page<Item> {
  items: Item[];
  nextCursor: string | null;
  upperPosition: string;
  evaluatedAt: string;
}

interface AttemptPage extends Page<NotificationAttempt> {
  earliestRetainedPosition: string | null;
  historyTruncated: boolean;
}

export interface Address {
  instanceId: string;
  mailboxId: string;
}

export interface Mailbox {
  mailboxId: string;
  createdAt: string;
  registrationPosition: string;
  revision: string;
  notificationMode: NotificationMode;
  focus: { enabled: boolean; allowBypass: boolean };
}

export interface SendMessageInput {
  messageId: string;
  senderMailboxId?: string;
  recipientAddresses: Address[];
  replyAddress?: Address | null;
  inReplyToMessageId?: string | null;
  inReplyToOriginInstanceId?: string;
  quiet?: boolean;
  bypassFocus?: boolean;
  body: JsonValue;
}

type DispatchState = "scheduled" | "inFlight" | "blocked" | "cancelled" | "complete";

export interface RecipientOutcome extends Address {
  status: "accepted" | "rejected" | "unresolved";
  code: string | null;
  evidence: "terminal" | "notAccepted" | "unknown";
  acceptedAt: string | null;
  position: string | null;
  dispatchState: DispatchState;
  nextAttemptAt: string | null;
  attemptCount: number;
  lastAttemptAt: string | null;
  lastError: { code: string; message: string; observedAt?: string } | null;
  expectedRecoveryGeneration: string | null;
}

export interface SendResult {
  originInstanceId: string;
  messageId: string;
  overall: "accepted" | "rejected" | "partial" | "unresolved";
  dispatchState: DispatchState;
  recipients: RecipientOutcome[];
  recordedAt: string;
}

export interface OutboxMetadata extends SendResult {
  senderMailboxId: string;
  position: string;
  revision: string;
  senderAddress: Address;
  recipientAddresses: Address[];
  replyAddress: Address | null;
  inReplyTo: { originInstanceId: string; messageId: string } | null;
  quiet: boolean;
  bypassFocus: boolean;
  bodyBytes: number;
  contentAvailable: boolean;
  cancelledAt: string | null;
  prunedAt: string | null;
}

export interface MessageMetadata {
  originInstanceId: string;
  messageId: string;
  mailboxId: string;
  senderInstanceId: string;
  senderMailboxId: string;
  replyInstanceId: string | null;
  replyMailboxId: string | null;
  inReplyToOriginInstanceId: string | null;
  inReplyToMessageId: string | null;
  recipientCount: number;
  acceptedAt: string;
  position: string;
  bodyBytes: number;
  readState: "read" | "unread";
  placement: "inbox" | "archived";
  quiet: boolean;
  bypassFocus: boolean;
  notificationMode: NotificationMode;
  revision: string;
  updatedAt: string;
}

export interface Message {
  metadata: MessageMetadata;
  body: JsonValue;
  recipientAddresses: Address[];
}

type PageInput = { cursor?: string; limit?: number };
type InboxSelection = { mailboxId: string; messageIds: string[]; originInstanceId?: string };
type InboxMutation = InboxSelection & { requestId: string; expectedRevisions?: Record<string, string> };
type OutboxMutation = { mailboxId: string; messageId: string; requestId: string; expectedRevision?: string };
type NotificationSelection =
  | { scope: { kind: "mailbox"; mailboxId: string }; expectedRevision?: string }
  | { scope: { kind: "messages" } & InboxSelection; expectedRevisions?: Record<string, string> };

interface OperationInputs {
  configureRoute: ConfigureRouteInput;
  stepEngine: StepInput;
  createMailbox: { mailboxId: string };
  getMailbox: { mailboxId: string };
  listMailboxes: PageInput;
  sendMessage: SendMessageInput;
  getSendStatus: { messageId: string };
  getInboxMessage: { mailboxId: string; messageId: string; originInstanceId?: string };
  listInboxMessages: PageInput & {
    mailboxId: string; originInstanceId?: string; noticeId?: string;
    readState?: "any" | "read" | "unread"; placement?: "any" | "inbox" | "archived";
  };
  resolveReply: OperationInputs["getInboxMessage"];
  setReadState: InboxMutation & { readState: "read" | "unread" };
  setPlacement: InboxMutation & { placement: "inbox" | "archived" };
  deleteInboxMessages: InboxMutation;
  listOutboxMessages: PageInput & {
    mailboxId: string; destination?: Address; outcome?: SendResult["overall"]; dispatchState?: DispatchState;
  };
  getOutboxMessage: { mailboxId: string; messageId: string };
  cancelOutboxMessage: OutboxMutation;
  pruneOutboxMessage: OutboxMutation;
  setNotificationMode: NotificationSelection & { requestId: string; notificationMode: NotificationMode };
  setFocus: { mailboxId: string; requestId: string; enabled: boolean; allowBypass?: boolean; expectedRevision?: string };
  listNotificationAttempts: PageInput & { mailboxId: string; messageId?: string; originInstanceId?: string };
}

interface OperationData {
  createMailbox: { mailbox: Mailbox; created: boolean };
  getMailbox: Mailbox & { effectiveNotificationMode: NotificationMode; evaluatedAt: string };
  listMailboxes: Page<Mailbox>;
  sendMessage: SendResult;
  getSendStatus: { found: boolean; sendResult: SendResult | null };
  listInboxMessages: Page<MessageMetadata>;
  getInboxMessage: Message;
  resolveReply: { recipientAddresses: Address[]; inReplyToMessageId: string; inReplyToOriginInstanceId: string };
  setReadState: Receipt;
  setPlacement: Receipt;
  deleteInboxMessages: Receipt;
  listOutboxMessages: Page<OutboxMetadata>;
  getOutboxMessage: { metadata: OutboxMetadata; body: JsonValue; contentAvailable: boolean };
  cancelOutboxMessage: Receipt;
  pruneOutboxMessage: Receipt;
  setNotificationMode: Receipt;
  setFocus: Receipt;
  configureRoute: Receipt;
  setRouteEnabled: Receipt;
  retryNotifications: Receipt;
  signalNotificationReady: Receipt;
  resolveNotificationHold: Receipt;
  getMutationStatus: { found: boolean; receipt: Receipt | null; error: Result["error"] };
  getRoute: { configured: boolean; route: Route | null };
  getSchema: SchemaDocument;
  getEngineStatus: EngineObservation;
  getNotificationStatus: NotificationStatus;
  listNotificationAttempts: AttemptPage;
  stepEngine: EngineStep;
}

type OperationResult<Name extends string> = Result<Name extends keyof OperationData ? OperationData[Name] : Record<string, unknown>>;
type OperationInput<Name extends string> = Name extends keyof OperationInputs ? OperationInputs[Name] : object;
type PageOperation = "listMailboxes" | "listInboxMessages" | "listNotificationAttempts" | "listOutboxMessages";
type MailOperation<Name extends keyof OperationInputs> = (context: Context, input: OperationInputs[Name]) => Promise<OperationResult<Name>>;
type BoundedOperation = (context: Context, input: object) => Promise<Result>;

export function parseJson(content: string): JsonValue;
export function openStore(context: InstanceContext, options?: object): Store;
export function getSchemaDocument(input?: { operation?: string }): SchemaDocument;
export function getSchema(input?: { operation?: string }): Promise<Result<SchemaDocument>>;
export function execute<Name extends string>(operation: Name, input?: OperationInput<Name>, context?: Context, options?: EngineOptions): Promise<OperationResult<Name>>;
export function startEngine(context: Context, input?: EngineInput, options?: EngineOptions): Promise<EngineHandle>;
export function stepEngine(context: Context, input?: StepInput, options?: EngineOptions): Promise<Result<EngineStep>>;
export function getEngineStatus(context: Context, input?: object): Promise<Result<EngineObservation>>;
export function configureRoute(context: Context, input: ConfigureRouteInput): Promise<Result<Receipt>>;
export function getRoute(context: Context, input: { mailboxId: string }): Promise<OperationResult<"getRoute">>;
export function setRouteEnabled(context: Context, input: { requestId: string; mailboxId: string; enabled: boolean; expectedRevision?: string }): Promise<Result<Receipt>>;
export function retryNotifications(context: Context, input: { requestId: string; mailboxId: string; expectedRevision?: string }): Promise<Result<Receipt>>;
export function signalNotificationReady(context: Context, input: { requestId: string; mailboxId: string; attemptId: string; expectedRevision?: string }): Promise<Result<Receipt>>;
export function resolveNotificationHold(context: Context, input: { requestId: string; mailboxId: string; attemptId: string; routeRevision: string; expectedRevision: string }): Promise<Result<Receipt>>;
export function getNotificationStatus(context: Context, input: { mailboxId: string; originInstanceId?: string; messageIds?: string[] }): Promise<Result<NotificationStatus>>;
export const listNotificationAttempts: MailOperation<"listNotificationAttempts">;
export const listInboxMessages: MailOperation<"listInboxMessages">;
export const getInboxMessage: MailOperation<"getInboxMessage">;

// Other operations expose the common envelope. See getSchemaDocument for their full request and result schemas.
export function iteratePages<Name extends PageOperation>(operation: Name, input: OperationInputs[Name], context: Context, options?: { maxPages?: number }): AsyncIterable<OperationResult<Name>>;
export function generateId(input?: object): Promise<Result<{ id: string }>>;
export function getVersion(input?: object): Promise<Result<{ productVersion: string; apiVersion: 2; schemaVersions: number[]; storageDrivers: string[] }>>;
export function resolveContext(selectors?: object, options?: object): Promise<Result>;
export function resolveClientContext(selectors?: object, options?: object): Record<string, unknown>;
export function createInstance(input: object, options?: object): Promise<Result>;
export function restoreInstance(input: object): Promise<Result>;
export function getInstance(context: Context, input?: object): Promise<Result>;
export function listMailboxes(context: Context, input?: PageInput): Promise<OperationResult<"listMailboxes">>;
export const setInstanceSettings: BoundedOperation;
export function getMutationStatus(context: Context, input: { requestId: string }): Promise<OperationResult<"getMutationStatus">>;
export const createMailbox: MailOperation<"createMailbox">;
export const getMailbox: MailOperation<"getMailbox">;
export const sendMessage: MailOperation<"sendMessage">;
export const listOutboxMessages: MailOperation<"listOutboxMessages">;
export const getOutboxMessage: MailOperation<"getOutboxMessage">;
export const cancelOutboxMessage: MailOperation<"cancelOutboxMessage">;
export const pruneOutboxMessage: MailOperation<"pruneOutboxMessage">;
export const configurePeer: BoundedOperation;
export const getPeer: BoundedOperation;
export const getSendStatus: MailOperation<"getSendStatus">;
export const resolveReply: MailOperation<"resolveReply">;
export const setReadState: MailOperation<"setReadState">;
export const setPlacement: MailOperation<"setPlacement">;
export const deleteInboxMessages: MailOperation<"deleteInboxMessages">;
export const setNotificationMode: MailOperation<"setNotificationMode">;
export const setFocus: MailOperation<"setFocus">;

interface TransportStopped {
  event: "stopped";
  reason: "requested" | "signal";
}

export function startTransportServer(context: Context, input: object, options?: object): Promise<{
  started: { endpointUrl: string; instanceId: string; recoveryGeneration: string };
  stop(reason?: "requested" | "signal"): Promise<TransportStopped>;
  completion: Promise<TransportStopped>;
}>;
