export type DeliveryAuthority = (
  target: Partial<Record<"platform" | "installation" | "office" | "occurrence" | "peer", unknown>>,
) => boolean;
export interface FileTarget {
  platform: string;
  installation: string;
  office: string;
  thread: string | null;
  occurrence: string | null;
  peer: string;
  kind: "direct" | "shared";
}
export interface FileTransport {
  platform: string;
  installation: string;
  locateFile?(
    target: FileTarget,
  ): Promise<
    ((content: Uint8Array, filename: string, title?: string) => Promise<void>) | undefined
  >;
}
import type { NativeDelivery } from "../adapters/types.js";
import type { SlackBlockKitScope } from "../office/scope.js";
import type { AdminCommandReply } from "./admin-command-reply.js";
export type PrivateReply = string | AdminCommandReply | undefined;
import type { teamGitHubTool } from "./team-github.js";
import type { teamMetabaseTools } from "./team-metabase.js";
import type { continueInDmTool } from "./dm-handoff.js";
import type { publicOfficeJobs } from "./public-job.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { TaskFence } from "../sessions/types.js";
import type { Person, BoundHostRecord } from "../identity/types.js";
import type { startTurnJournal } from "./turn-journal.js";
type Journal = ReturnType<typeof startTurnJournal>;
export interface ReceiptInput {
  readonly text: string;
  readonly attachments: readonly Readonly<{ name: string; workspaceFile: string }>[];
}
type Work = NonNullable<ReturnType<Journal["start"]>>;
export interface PrivateReplyPresentation {
  stream?: PrivateStream;
  signal?: (kind: WorkSignal, active: () => boolean) => Promise<void>;
  postDiagnostic?: (
    text: string,
    message: string | undefined,
    active: () => boolean,
  ) => Promise<void>;
  editPreview?: (message: string, text: string, suggestions?: readonly string[]) => Promise<void>;
}
interface LiveSource<H> {
  recovery?: FileTransport & {
    retired?(): boolean;
    typingRefreshMs?: number;
    maxPreviewLength?: number;
    messagingInfo?: () => MessagingInfo;
    locate(
      office: string,
      thread: string | null,
      occurrence: string,
    ): Promise<
      (PrivateReplyPresentation & { peer: string; reply: NativeDelivery["reply"] }) | undefined
    >;
  };
  install(receive: (actual: H) => Promise<void>): void;
  evidence(actual: H):
    | Readonly<{
        office: Readonly<{ platform: string; conversationId: string }>;
        installation: string;
        occurrence: string;
        user: string;
        peer: string | null;
        origin: string;
        click?: Readonly<{ channel: string; message: string; actionId: string; value: string }>;
        kind: string;
      }>
    | undefined;
  delivery(actual: H):
    | {
        text: string;
        hasAttachments?: boolean;
        materialize(): Promise<ReceiptInput["attachments"] | undefined>;
        thread: string | null;
        reply(text: string): Promise<void>;
        ephemeral?(text: string): Promise<void>;
        offerInstall?: NativeDelivery["offerInstall"];
        offerGitHubLogin?(url: string): Promise<void>;
        replyWithButton?(
          text: string,
          button: Readonly<{ actionId: string; value: string }>,
        ): Promise<Readonly<{ channel: string; message: string }>>;
      }
    | undefined;
}
export type NativeReceiptEvidence<H> = LiveSource<H>["evidence"];
import type { BoundSessionStorage } from "../office/types.js";
import type { OfficeView } from "../office/scope.js";
import type { WorkspaceProjection } from "../office/types.js";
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

export interface PrivateStream {
  reserve(): boolean;
  start(
    text: string,
    active: () => boolean,
  ): Promise<{ message: string; append(text: string): Promise<void> }>;
  stop(id: string): Promise<void>;
}
export type WorkSignal = "typing" | "idle" | "acknowledge" | "queued";
export interface ReceiptRun {
  readonly sessionKey: string;
  messagingInfo?: () => Promise<MessagingInfo | undefined>;
  diagnosticNotice?: () => string;
  displayThinking?: (text: string) => Promise<void>;
  finalSuggestions?: (answer: string, suggestions: readonly string[]) => void;
  signal?: (kind: WorkSignal) => Promise<void>;
  progress?: (text: string) => Promise<void>;
  attachBytes: Work["attachBytes"];
  readonly chat: Readonly<{
    append(entry: Readonly<{ text: string }>): Promise<void>;
    read(
      range: Readonly<{
        offset: number;
        limit: number;
        omitSessionAnswers?: true;
        omitAnswersOf?: string;
      }>,
    ): Promise<
      readonly Readonly<{
        text: string;
        sessionAnswer?: boolean;
        ts: string | undefined;
        threadTs: string | undefined;
        date: string | undefined;
        user: string | undefined;
        displayName: string | undefined;
        isMessagingBot: boolean | undefined;
      }>[]
    >;
  }>;
  sessionStorage(): BoundSessionStorage;
  officeView(): OfficeView;
  workspaceProjection(): WorkspaceProjection;
  slackBlockKitStore(): SlackBlockKitScope;
  readonly owner: Person;
  readonly recovered: boolean;
  otherTool?(): void;
  unboundJobExitCode: Work["unboundJobExitCode"];
  readonly fileInputOnly?: true;
  issueButton?(text: string, actionId: string): Promise<void>;
  retire(): void;
  claim(task: number, digest: string): string;
  acknowledge(task: number, digest: string): boolean;
  attachEngine: Work["attachEngine"];
  engineMatches: Work["engineMatches"];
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
  journal: Journal;
  attestDM(actual: H): C;
  bindAdmission(actual: H): Readonly<{ admits(cause: C): boolean }>;
  persistenceFor(cause: C): Readonly<{ encodeCause(): string }>;
  causeOwner(cause: C): Person | undefined;
  recoveryFor?(record: BoundHostRecord): { restoreCause(): C };
  installRegisteredTick?(tick: () => void): void;
  queue(commit: () => Promise<void>): void;
  consume(input: ReceiptInput, run: ReceiptRun): Promise<PrivateReply>;
}
import type { CompactOutcome, PiTurnExecution, RunEvent } from "../harness/types.js";

import type { OfficeAddress } from "../office/types.js";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { CommandServices } from "../adapters/commands/types.js";
import type { ConversationKind, PublishedAttachment } from "../office/types.js";
import type { SessionStore } from "../sessions/session-store.js";

interface SessionDriverInput extends SessionStateOptions {
  threadSessionName?: string;
  signal: AbortSignal;
}
export type SubmitSessionTurn = (
  message: ConversationMessage,
  reply: Pick<
    ConversationResponder,
    "respond" | "respondDiagnostic" | "react" | "showsPartialAnswer"
  > & {
    replaceResponse(
      text: string,
      options?: Pick<ReplaceResponseOptions, "final" | "suggestions">,
    ): Promise<void>;
    attachBytes(
      content: Uint8Array,
      filename: string,
      title: string | undefined,
      task: number,
    ): Promise<void>;
    eventSessionLink?: () => string;
  },
  display: Pick<
    MessagingInfo,
    "name" | "formattingGuide" | "channels" | "users" | "showsSuggestedReplies" | "diagnostics"
  >,
  submission: {
    emit: (event: RunEvent) => void;
    dispatch: (prepared: PiTurnExecution) => Promise<void>;
  },
  signal: AbortSignal,
) => Promise<{ stopReason: string; errorMessage?: string }>;
interface SessionControls {
  captureSessionViewer?(): Promise<object | undefined>;
  compact(instructions?: string): Promise<CompactOutcome>;
  syncChatHistory(
    apply: (writer: Pick<SessionStore, "getEntries" | "appendEntries">) => Promise<void>,
  ): Promise<void>;
  dispose(): Promise<void>;
}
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

export interface ConversationRuntimeState {
  retireActiveWork?: () => void;
  turnCancellation?: AbortController;
  address: OfficeAddress;
  sessionKey: string;
  running: boolean;
  runSettlement?: Promise<void>;
  runTrigger?: string;
  controls: Readonly<SessionControls>;
  stopRequested: boolean;
  shutdownAborted?: boolean;
  detachOnShutdown?: boolean;
  stopNoticeOwned?: boolean;
  lastAccessedAt: number;
  startedAt: number;
  lastActivityAt?: number;
}

export interface RunSessionOptions {
  event: ConversationEvent;
  bot: MessagingBot;
  context: ConversationContext;
}

export interface SessionStateOptions {
  address: OfficeAddress;
  sessionKey: string;
  trustModel: PlatformTrustModel;
}

export type NativeCommandSettings = NonNullable<CommandServices["settings"]>;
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
    connect(
      lookup: NoticeLookup,
      execute: (message: ConversationMessage) => Promise<string | undefined>,
    ): ReturnType<ConnectNotices>;
    install(connect: ConnectNotices): void;
  };
  teamGitHub?: ReturnType<typeof teamGitHubTool>;
  teamMetabase?: Pick<ReturnType<typeof teamMetabaseTools>, "live">;
  continueInDm?: ReturnType<typeof continueInDmTool>;
  publicJobs?: ReturnType<typeof publicOfficeJobs>;
  attachBytes?: Journal["attachBytes"];
  openOwnerMcp?(run: ReceiptRun): ReturnType<NonNullable<TaskFence["openOwnerMcp"]>>;
  personalTools?(run: ReceiptRun): NonNullable<TaskFence["personalTools"]>;
  models: { find(provider: string, id: string): Model<Api> | undefined };
  runnerFactory: RunnerFactory;
  withRunPublisher?<T>(
    address: OfficeAddress,
    key: string,
    execute: (emit: (event: RunEvent) => void) => Promise<T>,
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
export interface NoticeRoute {
  readonly address: OfficeAddress;
  readonly sessionKey: string;
  readonly thread: string | undefined;
}
export interface NoticeRegistration extends NoticeRoute {
  readonly fireId: string;
  readonly kind: Notice["kind"];
  readonly occurrence: string;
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

export interface PublicInput {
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

export interface ConversationMessage {
  chat?: Pick<ReceiptRun["chat"], "read">;
  githubIssue?: object;
  publicJob?: ToolRegistration;
  teamGitHub?: ToolRegistration;
  teamMetabase?: readonly ToolRegistration[];
  continueInDm?: ToolRegistration;
  projection?: WorkspaceProjection;
  blockKit?: SlackBlockKitScope;
  id: string;
  address: OfficeAddress;
  sessionKey: string;
  conversationKind: ConversationKind;
  userId: string;
  userName?: string;
  text: string;
  attachments?: { name: string; workspaceFile: string }[];
  threadTs?: string;
  requestId?: string;
  taskFence?: TaskFence;
  transcriptPin?: object;
  turnEntry?: TurnEntry;
}

interface TurnEntry {
  type: string;
  data: Readonly<Record<string, string>>;
}

export interface ReplaceResponseOptions {
  createOverflowLink?: () => string;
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

export interface ConversationEvent {
  type: string;
  address: OfficeAddress;
  conversationKind: ConversationKind;
  ts: string;
  thread_ts?: string;
  user: string;
  text: string;
  attachments?: { name: string; workspaceFile: string }[];
  sessionKey?: string;
  requestId?: string;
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

export interface RunningSession {
  address: OfficeAddress;
  sessionKey: string;
  startedAt: number;
  lastActivityAt?: number;
}

export interface HandleCompactCommandOptions {
  address: OfficeAddress;
  sessionKey: string;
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
