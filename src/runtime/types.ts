import type { bindChat } from "../office/bound-chat.js";
import type { NativeDelivery, NativeRecovery } from "../adapters/types.js";
import type { OfficeView } from "../office/scope.js";
import type { AdminCommandReply } from "./admin-command-reply.js";
import type { publicOfficeJobs } from "./public-job.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { TaskFence } from "../sessions/types.js";
import type { Person, BoundHostRecord } from "../identity/types.js";
import type { startTurnJournal } from "./turn-journal.js";
import type {
  RunResult,
  RunEventListener,
  SessionControls,
  TurnReply,
  TurnSubmission,
  AdmittedTools,
} from "../harness/types.js";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { CommandServices } from "../adapters/commands/types.js";
import type {
  OfficeAddress,
  PlatformName,
  DirectFacts,
  BoundSessionStorage,
  SlackBlockKitScope,
  WorkspaceProjection,
  ConversationKind,
  PublishedAttachment,
} from "../office/types.js";
import type { SessionStore } from "../sessions/session-store.js";

export type DeliveryAuthority = (
  target: Partial<Record<"platform" | "installation" | "office" | "occurrence" | "peer", unknown>>,
) => boolean;
export interface PrivateRoute {
  platform: string;
  installation: string;
  privateOfficeId: string;
  privatePeerId: string;
  replyThreadId: string | null;
}
export interface FileRoute {
  office: string;
  thread: string | null;
  occurrence: string | null;
  peer: string;
  kind: "direct" | "shared";
}
export interface FileTarget extends FileRoute {
  platform: string;
  installation: string;
}
export interface FileTransport<Target extends FileRoute = FileTarget> {
  platform: string;
  installation: string;
  locateFile?(
    target: Target,
  ): Promise<
    ((content: Uint8Array, filename: string, title?: string) => Promise<void>) | undefined
  >;
}
export type PrivateReply = string | AdminCommandReply | undefined;
export type TurnJournal = ReturnType<typeof startTurnJournal>;
export interface ReceiptInput {
  readonly text: string;
  readonly attachments: readonly PublishedAttachment[];
}
export type JournalWork = NonNullable<ReturnType<TurnJournal["start"]>>;
export interface ReplyLookup<Destination> {
  locate(
    office: string,
    thread: string | null,
    occurrence: string,
  ): Promise<Destination | undefined>;
}
export interface PrivateDestination {
  offerCloudLogin?: NativeDelivery["offerLogin"];
  peer: string;
  reply: NativeDelivery["reply"];
  stream?: PrivateStream;
  signal?: (kind: WorkSignal, active: () => boolean) => Promise<void>;
  postDiagnostic?: (
    text: string,
    message: string | undefined,
    active: () => boolean,
  ) => Promise<void>;
  editPreview?: (message: string, text: string, suggestions?: readonly string[]) => Promise<void>;
}
interface LiveEvidence extends Readonly<DirectFacts> {
  readonly office: Readonly<DirectFacts["office"]>;
}
interface LiveRecovery
  extends
    FileTransport,
    ReplyLookup<PrivateDestination>,
    Pick<NativeRecovery, "retired" | "typingRefreshMs" | "maxPreviewLength"> {
  messagingInfo?: () => MessagingInfo;
}
interface LiveSource<H> {
  recovery?: LiveRecovery;
  install(receive: (actual: H) => Promise<void>): void;
  evidence(actual: H): LiveEvidence | undefined;
  delivery(actual: H):
    | (Omit<NativeDelivery, "reply" | "materialize"> & {
        materialize(): Promise<ReceiptInput["attachments"] | undefined>;
        reply(text: string): Promise<void>;
      })
    | undefined;
}
export type NativeReceiptEvidence<H> = LiveSource<H>["evidence"];
export interface PersonalInvocation {
  onInvocationEnd(close: () => Promise<void>): void;
  currentOccurrence(): object | undefined;
  proof(
    signal?: AbortSignal,
  ): Promise<
    { occurrence: object; workId: string; instance: string; conversation: number } | undefined
  >;
  currentTask(): number | undefined;
  wrap(tool: ToolRegistration): ToolRegistration;
}

export interface TeamWork {
  requestId: string;
  current(): boolean;
  session(): Promise<{ instance: string; conversation: number } | undefined>;
}

export interface ScheduledTurn extends SessionIdentity, Pick<TeamWork, "requestId" | "current"> {
  kind: ConversationKind;
  installation: string | undefined;
  occurrence: string;
  text: string;
  scheduleDefinitionHash?: string;
}

export interface TeamRoute extends TeamWork {
  installation: string;
  channel: string;
  actor: string;
}
export interface ChannelTurn extends TeamRoute {
  text: string;
  thread: string | undefined;
  occurrence: string;
}
export interface TeamVerification {
  engine: PersonalInvocation;
  verify(team: string, channel: string, user: string): Promise<boolean>;
}

export interface PrivateStream {
  reserve(): boolean;
  start(
    text: string,
    active: () => boolean,
  ): Promise<{ message: string; append(text: string): Promise<void> } | null>;
  stop(id: string): Promise<void>;
}
export type WorkSignal = "typing" | "idle" | "acknowledge" | "queued";
export interface ReceiptOffice {
  readonly chat: Readonly<{
    append(entry: Readonly<{ text: string }>): Promise<void>;
    read: ReturnType<typeof bindChat>["read"];
  }>;
  sessionStorage(): BoundSessionStorage;
  officeView(): OfficeView;
  workspaceProjection(): WorkspaceProjection;
  slackBlockKitStore(): SlackBlockKitScope;
}
export interface ReceiptRun extends ReceiptOffice {
  cloudFailure?(category: unknown, task: number): void;
  readonly eventName?: string;
  readonly sessionKey: string;
  messagingInfo?: () => Promise<MessagingInfo | undefined>;
  diagnosticNotice?: () => string;
  displayThinking?: (text: string) => Promise<void>;
  finalSuggestions?: (answer: string, suggestions: readonly string[]) => void;
  signal?: (kind: WorkSignal) => Promise<void>;
  progress?: (text: string) => Promise<void>;
  attachBytes: JournalWork["attachBytes"];
  readonly owner: Person;
  readonly recovered: boolean;
  otherTool?(): void;
  unboundJobExitCode: JournalWork["unboundJobExitCode"];
  readonly fileInputOnly?: true;
  issueButton?(text: string, actionId: string): Promise<void>;
  retire(): void;
  claim(task: number, digest: string): string;
  acknowledge(task: number, digest: string): boolean;
  attachEngine: JournalWork["attachEngine"];
  engineMatches: JournalWork["engineMatches"];
  readonly platform: string;
  readonly conversationId: string;
  readonly installation: string;
  readonly userId: string;
  readonly thread: string | null;
  readonly occurrence: string;
  readonly workId: string;
  readonly sessionInstanceId: string;
  forkPoint(): Readonly<{ parentInstance: string; entryId: string }> | undefined;
  current(): boolean;
}
export interface GitHubContinuation {
  version: string;
  installation: string;
  peer: string;
  office: string;
  thread: string | null;
  occurrence: string;
  work: string;
  done(outcome: "accepted" | "unsafe"): void;
}
export interface LiveReceiptOptions<H, C> {
  pendingGitHub?(installation: string): GitHubContinuation[];
  githubCurrent?(
    installation: string,
    user: string,
    office: string,
    version: string,
  ): boolean | undefined;
  source: LiveSource<H>;
  journal: TurnJournal;
  attestDM(actual: H): C;
  bindAdmission(actual: H): Readonly<{ admits(cause: C): boolean }>;
  persistenceFor(cause: C): Readonly<{ encodeCause(): string }>;
  causeOwner(cause: C): Person | undefined;
  recoveryFor?(record: BoundHostRecord): { restoreCause(): C };
  installRegisteredTick?(tick: () => void): void;
  queue(commit: () => Promise<void>): void;
  consume(input: ReceiptInput, run: ReceiptRun): Promise<PrivateReply>;
}

interface SessionDriverInput extends SessionStateOptions {
  threadSessionName?: string;
  signal: AbortSignal;
}
export type SubmitSessionTurn = (
  message: ConversationMessage,
  reply: TurnReply & { attachBytes: ReceiptRun["attachBytes"] },
  display: Pick<
    MessagingInfo,
    "name" | "formattingGuide" | "channels" | "users" | "showsSuggestedReplies" | "diagnostics"
  >,
  submission: TurnSubmission,
  signal: AbortSignal,
) => Promise<RunResult>;
export type RunnerFactory = (
  options: SessionDriverInput,
) => Promise<SessionControls & { run: SubmitSessionTurn }>;

export interface TranscriptLine {
  readonly kind: "user" | "assistant" | "tool";
  readonly text: string;
}
export type InspectSession = (
  range: Readonly<{ offset: number; limit: number }>,
) => Promise<readonly TranscriptLine[]>;
export interface SessionLifecycleOptions {
  maxSessions?: number;
  idleTimeoutMs?: number;
  now?: () => number;
}

interface SessionIdentity {
  address: OfficeAddress;
  sessionKey: string;
}
export interface ConversationRuntimeState extends RunningSession {
  readonly trustModel: PlatformTrustModel;
  retireActiveWork?: () => void;
  turnCancellation?: AbortController;
  running: boolean;
  runSettlement?: Promise<void>;
  runTrigger?: string;
  controls: Readonly<SessionControls>;
  stopRequested: boolean;
  shutdownAborted?: boolean;
  detachOnShutdown?: boolean;
  stopNoticeOwned?: boolean;
  lastAccessedAt: number;
}

export interface RunSessionOptions {
  event: ConversationEvent;
  bot: MessagingBot;
  context: ConversationContext;
}

export interface SessionStateOptions extends SessionIdentity {
  trustModel: PlatformTrustModel;
}

export type NativeCommandSettings = NonNullable<CommandServices["settings"]>;
export type ExecuteNotice = (
  message: ConversationMessage,
  tools?: AdmittedTools,
) => Promise<string | undefined>;

export interface ConversationRuntimeOptions extends Omit<
  CommandServices,
  "runtime" | "openDesktop" | "settings" | "issueSessionLink"
> {
  sessionViewTokenStore: {
    create(options: {
      origin: object;
      sessionKey: string;
      platform: OfficeAddress["platform"];
      conversationId: string;
      platformUserId: string;
      platformUserName?: string;
    }): { token: string };
  };
  openDesktop?(
    target: Pick<ConversationMessage, "projection" | "address">,
  ): ReturnType<NonNullable<CommandServices["openDesktop"]>>;
  githubCapabilities?: ReadonlySet<string>;
  registerSlackSubmission?(delivery: string, key: string, instance: string): void;
  bindGithubIssue?(issue: string, current: () => boolean): object;
  startupTranscripts?: () => AsyncIterable<{
    address: OfficeAddress;
    sessionKey: string;
    requestId: string;
    id: string;
    pin: object;
    viewerOnly?: boolean;
    withOffice<R>(
      consume: (
        scope: Pick<ReceiptRun, "officeView" | "sessionStorage" | "workspaceProjection">,
      ) => Promise<R>,
    ): Promise<R>;
    resumed(): boolean;
    current(storage: BoundSessionStorage): Promise<boolean>;
  }>;
  slackStartup?: {
    bind: BindNoticeTarget;
    install(ready: () => Promise<void>): void;
    admit(id: string, offer: () => QueueOutcome): QueueOutcome;
  };
  notices?: {
    connect(lookup: NoticeLookup, execute: ExecuteNotice): ReturnType<ConnectNotices>;
    install(connect: ConnectNotices): void;
  };
  teamTools?(turn: ChannelTurn): AdmittedTools;
  project?(address: OfficeAddress): boolean;
  publicJobs?: ReturnType<typeof publicOfficeJobs>;
  attachBytes?: TurnJournal["attachBytes"];
  openOwnerMcp?(run: ReceiptRun): ReturnType<NonNullable<TaskFence["openOwnerMcp"]>>;
  personalContext?(
    run: ReceiptRun,
    tools: NonNullable<TaskFence["personalTools"]>,
  ): Promise<Pick<TaskFence, "personalContext" | "googleCloudMcp"> | undefined>;
  personalTools?(run: ReceiptRun): NonNullable<TaskFence["personalTools"]>;
  models: { find(provider: string, id: string): Model<Api> | undefined };
  runnerFactory: RunnerFactory;
  withRunPublisher?<T>(
    address: OfficeAddress,
    key: string,
    execute: (emit: RunEventListener) => Promise<T>,
  ): Promise<T>;
}

export interface ConversationRuntime
  extends MessagingEventHandler, RunnerCacheControl, GlobalRunnerCacheControl {
  runSession(options: RunSessionOptions): Promise<void>;
  shutdown(timeoutMs?: number): Promise<void>;
}

export type PlatformTrustModel = "membership" | "open-trigger";

export type QueueOutcome = "accepted" | "full" | "closed";
export interface Notice {
  readonly kind: "scheduled" | "job-completed";
  readonly text: string;
}
export type Deliver = (notice: Notice) => Promise<QueueOutcome>;
export interface NoticeRoute extends Readonly<SessionIdentity> {
  readonly parentMessageId?: string;
  readonly thread: string | undefined;
}
export interface NoticeRegistration extends NoticeRoute {
  readonly fireId: string;
  readonly kind: Notice["kind"];
  readonly occurrence: string;
  readonly scheduleDefinitionHash?: string;
}
export interface NoticeTarget {
  readonly installation?: string;
  readonly kind: ConversationKind;
  offer(commit: () => Promise<void>): QueueOutcome;
  reply(text: string): Promise<unknown>;
}
export type BindNoticeTarget = (
  inspect: (actual: RegisteredDestination) => NoticeRoute | undefined,
) => (actual: RegisteredDestination) => NoticeTarget | undefined;
declare const destination: unique symbol;
export interface RegisteredDestination {
  readonly [destination]: true;
}
export type NoticeLookup = (actual: RegisteredDestination) => NoticeRegistration | undefined;
export type ConnectNotices = (lookup: NoticeLookup) => (actual: RegisteredDestination) => Deliver;

export type PublicFacts = Readonly<PublicInput & { platform: PlatformName; installation: string }>;
export type PublicLookup<H> = (actual: H) => PublicFacts | undefined;
export interface PublicInput {
  viewerSubmission?: Readonly<{ scope: string; instance: string; current(): Promise<boolean> }>;
  hasAttachments?: boolean;
  replyInThread?: boolean;
  telegramTopic?: number;
  parentMessageId?: string;
  nativeHumanInput?: true;
  verifiedSlackFileShare?: true;
  conversation: string;
  thread?: string;
  occurrence: string;
  nativeId: string | undefined;
  actor: string;
  actorName?: string;
  text: string;
  kind: ConversationKind;
  type: string;
  materialize(): Promise<readonly PublishedAttachment[] | undefined>;
  responder: ConversationResponder;
  bot: MessagingBot;
}

interface ConversationInput {
  address: OfficeAddress;
  conversationKind: ConversationKind;
  text: string;
  attachments?: { name: string; workspaceFile: string }[];
  requestId?: string;
}

export interface ConversationMessage extends ConversationInput {
  chat?: Pick<ReceiptRun["chat"], "read">;
  projection?: WorkspaceProjection;
  id: string;
  sessionKey: string;
  userId: string;
  userName?: string;
  threadTs?: string;
  transcriptPin?: object;
  turnEntry?: TurnEntry;
}

interface TurnEntry {
  type: string;
  data: Readonly<Record<string, string>>;
}

export interface ReplaceResponseOptions extends TurnUpdate {
  createOverflowLink?: () => string;
}
export interface TurnUpdate {
  final?: boolean;
  suggestions?: readonly string[];
}

export interface ConversationResponder {
  postNotice?(text: string): Promise<void>;
  readonly showsPartialAnswer?: boolean;
  respond(text: string): Promise<void>;
  replaceResponse(text: string, options?: ReplaceResponseOptions): Promise<void>;
  respondDiagnostic(text: string, options?: { style?: "muted" | "error" }): Promise<void>;
  setTyping(isTyping: boolean): Promise<void>;
  setWorking(working: boolean): Promise<void>;
  uploadFile(filePath: string, title?: string): Promise<void>;
  react?(emoji: string): Promise<void>;
  deleteResponse(): Promise<void>;
}

export interface MessagingInfo {
  name: string;
  formattingGuide: string;
  channels: { id: string; name: string }[];
  users: { id: string; userName: string; displayName: string }[];
  trustModel?: PlatformTrustModel;
  continuesInterruptedRuns?: boolean;
  showsSuggestedReplies?: boolean;
  diagnostics?: {
    showUsageSummary?: boolean;
  };
}

export interface ConversationEvent extends ConversationInput {
  type: string;
  ts: string;
  thread_ts?: string;
  user: string;
  sessionKey?: string;
}

export interface MessagingBot {
  start(): Promise<void>;
  stop(): Promise<void>;
  postMessage(channel: string, text: string): Promise<string>;
  updateMessage(channel: string, ts: string, text: string): Promise<void>;
  postInThread?(channel: string, threadTs: string, text: string): Promise<string>;
  conversationKindOf(conversationId: string): ConversationKind;
  getMessagingInfo(): MessagingInfo;
  postPrivate?(conversationId: string, userId: string, text: string): Promise<void>;
  postPrivateDiagnostic?(
    conversationId: string,
    userId: string,
    text: string,
    options?: { style?: "muted" | "error" },
  ): Promise<void>;
}

export interface ConversationContext {
  address: OfficeAddress;
  message: ConversationMessage;
  responder: ConversationResponder;
  platform: MessagingInfo;
}

export interface RunningSession extends SessionIdentity {
  startedAt: number;
  lastActivityAt?: number;
}

export interface HandleCompactCommandOptions extends SessionIdentity {
  platform: MessagingInfo;
  instructions?: string;
}

export interface MessagingEventHandler {
  isRunning(address: OfficeAddress, sessionKey: string): boolean;
  getRunningSessions(): RunningSession[];
  handleEvent(
    event: ConversationEvent,
    bot: MessagingBot,
    context: ConversationContext,
  ): Promise<void>;
  handleStop(
    address: OfficeAddress,
    sessionKey: string,
    bot: MessagingBot,
    replyTarget?: string | ((text: string) => Promise<string>),
  ): Promise<void>;
  forceStop(address: OfficeAddress, sessionKey: string): void;
}

export interface RunnerCacheControl {
  refreshConversation(address: OfficeAddress): boolean;
}

export interface GlobalRunnerCacheControl {
  refreshAllConversations(): { busy: OfficeAddress[] };
}

export interface ResolveSessionKeyOptions {
  conversationId: string;
  conversationKind: ConversationKind;
  threadTs?: string;
  scopeDirectThreads?: boolean;
}

export const RUN_CAUSE_CUSTOM_TYPE = "mikan.run_cause";

export interface ThreadRootMessage {
  text?: string;
  userName?: string;
  user?: string;
}

export interface ResolvedSessionScope {
  threadRootMessage: ThreadRootMessage | null;
}

export interface ChatHistorySyncOptions {
  isCommandText: (text: string) => boolean;
}

export interface ResolveChatSessionScopeOptions {
  chat?: Pick<ReceiptRun["chat"], "read">;
  storage: BoundSessionStorage;
  sessionKey: string;
  currentMessageId?: string;
}

export interface SyncChatSessionOptions extends Omit<ResolveChatSessionScopeOptions, "storage"> {
  sessionManager: Pick<SessionStore, "getEntries" | "appendEntries">;
}

export interface RegisterThreadSessionOptions {
  storage: BoundSessionStorage;
  sessionKey: string;
}

export interface ThreadBootstrapWaitOptions {
  parentSessionKey: string;
  sessionKey: string;
  hasThreadSession: () => Promise<boolean>;
  rootReady: () => Promise<boolean>;
  parentRun: () => object | undefined;
  onWait?: () => Promise<void>;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
}
