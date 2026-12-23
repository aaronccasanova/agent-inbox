export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface Notice {
  version: 1;
  instanceId: string;
  inboxId: string;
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
      "message", "list", "--instance", string,
      "--inbox", string, "--notice-id", string,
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
  inboxId: string;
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
  lastReconciliationOwnerEpoch?: string | null;
  activeAttemptCount: number | null;
  outgoingActiveAttemptCount: number;
  blockedRouteCount: number | null;
  inspectionExecutableFilePath: string | null;
  skippedRoutes: SkippedRoute[];
}

export interface EngineStep {
  reconciled: boolean;
  attemptsStarted: number;
  attemptsSettled: number;
  outgoingAttemptsStarted: number;
  outgoingAttemptsSettled: number;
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
  inboxId: string;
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
  inboxId: string;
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

export type NotificationMode = { mode: "active" | "suppressed" } | { mode: "postponed"; until: string };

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
  inboxId: string;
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
    kind: string;
    id: string;
    inboxId: string | null;
    revision: string;
    changedFields: Record<string, unknown> & { action?: NotificationAction };
    deleted: boolean;
  }[];
}

export interface InstanceContext {
  instanceManifestFilePath: string;
  defaultInboxId?: string | null;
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

export class InboxError extends Error {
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
  | { ok: false; data: null; error: Pick<InboxError, "code" | "message" | "retryable" | "outcome" | "details"> }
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

interface MessageMetadata extends Record<string, unknown> {
  originInstanceId: string;
  messageId: string;
  inboxId: string;
  readState: "read" | "unread";
  placement: "inbox" | "archived";
  quiet: boolean;
}

interface OperationData {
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
  listMessages: Page<MessageMetadata>;
  getMessage: { metadata: MessageMetadata; body: JsonValue; recipientAddresses: { instanceId: string; inboxId: string }[] };
}

type OperationResult<Name extends string> = Result<Name extends keyof OperationData ? OperationData[Name] : Record<string, unknown>>;
type OperationInput<Name extends string> = Name extends "configureRoute" ? ConfigureRouteInput : Name extends "stepEngine" ? StepInput : object;
type BoundedOperation = (context: Context, input: object) => Promise<Result>;

export function parseJson(content: string): JsonValue;
export function openStore(context: InstanceContext, options?: object): Store;
export function getSchemaDocument(input?: { operation?: string }): SchemaDocument;
export function getSchema(input?: { operation?: string }): Promise<Result<SchemaDocument>>;
export function execute<Name extends string>(operation: Name, input?: OperationInput<Name>, context?: Context, options?: EngineOptions): Promise<OperationResult<Name>>;
export function startEngine(context: Context, input?: EngineInput, options?: EngineOptions): Promise<EngineHandle>;
export const runEngine: typeof startEngine;
export function stepEngine(context: Context, input?: StepInput, options?: EngineOptions): Promise<Result<EngineStep>>;
export function getEngineStatus(context: Context, input?: object): Promise<Result<EngineObservation>>;
export function configureRoute(context: Context, input: ConfigureRouteInput): Promise<Result<Receipt>>;
export function getRoute(context: Context, input: { inboxId: string }): Promise<OperationResult<"getRoute">>;
export function setRouteEnabled(context: Context, input: { requestId: string; inboxId: string; enabled: boolean; expectedRevision?: string }): Promise<Result<Receipt>>;
export function retryNotifications(context: Context, input: { requestId: string; inboxId: string; expectedRevision?: string }): Promise<Result<Receipt>>;
export function signalNotificationReady(context: Context, input: { requestId: string; inboxId: string; attemptId: string; expectedRevision?: string }): Promise<Result<Receipt>>;
export function resolveNotificationHold(context: Context, input: { requestId: string; inboxId: string; attemptId: string; routeRevision: string; expectedRevision: string }): Promise<Result<Receipt>>;
export function getNotificationStatus(context: Context, input: { inboxId: string; originInstanceId?: string; messageIds?: string[] }): Promise<Result<NotificationStatus>>;
export function listNotificationAttempts(context: Context, input: { inboxId: string; messageId?: string; originInstanceId?: string; cursor?: string; limit?: number }): Promise<Result<AttemptPage>>;
export function listMessages(context: Context, input: { inboxId: string; originInstanceId?: string; noticeId?: string; readState?: "any" | "read" | "unread"; placement?: "any" | "inbox" | "archived"; cursor?: string; limit?: number }): Promise<OperationResult<"listMessages">>;
export function getMessage(context: Context, input: { inboxId: string; originInstanceId?: string; messageId: string }): Promise<OperationResult<"getMessage">>;

// Other operations expose the common envelope. See getSchemaDocument for their full request and result schemas.
export function iteratePages(operation: "listInboxes" | "listMessages" | "listNotificationAttempts" | "listOutgoingMessages", input: object, context: Context, options?: { maxPages?: number }): AsyncIterable<Result<Page<Record<string, unknown>>>>;
export function generateId(input?: object): Promise<Result<{ id: string }>>;
export function getVersion(input?: object): Promise<Result<{ productVersion: string; apiVersion: 2; schemaVersions: number[]; storageDrivers: string[] }>>;
export function resolveContext(selectors?: object, options?: object): Promise<Result>;
export function resolveClientContext(selectors?: object, options?: object): Record<string, unknown>;
export function createInstance(input: object, options?: object): Promise<Result>;
export function migrateInstance(input: object): Promise<Result>;
export function restoreInstance(input: object): Promise<Result>;
export function getInstance(context: Context, input?: object): Promise<Result>;
export function listInboxes(context: Context, input?: object): Promise<Result>;
export const setInstanceSettings: BoundedOperation;
export function getMutationStatus(context: Context, input: { requestId: string }): Promise<OperationResult<"getMutationStatus">>;
export const createInbox: BoundedOperation;
export const getInbox: BoundedOperation;
export const sendMessage: BoundedOperation;
export const listOutgoingMessages: BoundedOperation;
export const getOutgoingMessage: BoundedOperation;
export const cancelOutgoingMessage: BoundedOperation;
export const pruneOutgoingMessage: BoundedOperation;
export const configurePeer: BoundedOperation;
export const getPeer: BoundedOperation;
export const getSendStatus: BoundedOperation;
export const resolveReply: BoundedOperation;
export const setReadState: BoundedOperation;
export const setPlacement: BoundedOperation;
export const deleteMessages: BoundedOperation;
export const setNotificationMode: BoundedOperation;
export const setFocus: BoundedOperation;

interface TransportStopped {
  event: "stopped";
  reason: "requested" | "signal";
}

export function startTransportServer(context: Context, input: object, options?: object): Promise<{
  started: { endpointUrl: string; instanceId: string; recoveryGeneration: string };
  stop(reason?: "requested" | "signal"): Promise<TransportStopped>;
  completion: Promise<TransportStopped>;
}>;
export const serveTransport: typeof startTransportServer;
