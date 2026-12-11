import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { RunEventPublisher, RunnerExecutionContext } from "./harness/types.js";
import type { MikanModels } from "./harness/models.js";
import type { McpServerConfig } from "./harness/types.js";
import type { EventScheduleSink, BackgroundJobSink } from "./events/types.js";
import type { Office } from "./office/types.js";
import type { DockerContainerManager } from "./sandbox/provisioner.js";
import type { DesktopStart, DockerExecFile } from "./sandbox/types.js";
import type { ChatHistorySync } from "./sessions/chat-history-sync.js";
import type { ResolvedSessionScope } from "./sessions/types.js";
import type { PlatformToolPackFactory } from "./harness/tools/types.js";
import type { VaultManager } from "./vault/types.js";

import type { Dirent } from "node:fs";

export interface PinnedDirectory {
  pathOf(name: string): string;
  entries(): Dirent[];
  close(): void;
}

export type ConversationKind = "direct" | "shared";

export type PlatformName = "slack" | "discord" | "telegram" | "github";

export interface OfficeAddress {
  readonly platform: PlatformName;
  readonly conversationId: string;
}

export type OfficeKey = string & { readonly __brand: "OfficeKey" };

export interface OfficeRecord {
  readonly platform: PlatformName;
  readonly conversationId: string;
  readonly recordedAt: string;
}

export interface OfficeRegistryState {
  readonly version: 1;
  readonly offices: readonly OfficeRecord[];
}

export type PlatformTrustModel = "membership" | "open-trigger";

export interface ConversationMessage {
  id: string;
  address: OfficeAddress;
  sessionKey: string;
  conversationKind: ConversationKind;
  userId: string;
  userName?: string;
  text: string;
  attachments?: { name: string; localPath: string }[];
  threadTs?: string;
  requestId?: string;
  sender?: RunSender;
}

export type RunTrigger = "message" | "other";

export type EventOrigin = "message" | "platform_action";

export interface RunSender {
  trigger: RunTrigger;
  directConversationId?: string;
}

export interface ReplaceResponseOptions {
  createOverflowLink?: () => string;
  final?: boolean;
  suggestions?: readonly string[];
}

export interface ConversationResponder {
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
  connectorScope?: string;
  formattingGuide: string;
  channels: { id: string; name: string }[];
  users: { id: string; userName: string; displayName: string }[];
  trustModel?: PlatformTrustModel;
  continuesInterruptedRuns?: boolean;
  showsSuggestedReplies?: boolean;
  linksPersonalLogin?: boolean;
  diagnostics?: {
    showUsageSummary?: boolean;
  };
}

export interface ConversationEvent {
  type: string;
  address: OfficeAddress;
  vaultConversationId?: string;
  conversationKind: ConversationKind;
  ts: string;
  thread_ts?: string;
  user: string;
  text: string;
  attachments?: { name: string; localPath: string }[];
  sessionKey?: string;
  requestId?: string;
  origin?: EventOrigin;
  continuedTrigger?: RunTrigger;
}

export interface MessagingBot {
  start(): Promise<void>;
  stop(): Promise<void>;
  postMessage(channel: string, text: string): Promise<string>;
  updateMessage(channel: string, ts: string, text: string): Promise<void>;
  postInThread?(channel: string, threadTs: string, text: string): Promise<string>;
  logBotResponse?(
    channel: string,
    text: string,
    ts: string,
    threadTs?: string,
    extra?: { answer?: RunAnswer },
  ): void;
  enqueueEvent(event: ConversationEvent): boolean;
  conversationKindOf(conversationId: string): ConversationKind;
  directConversationIdOf?(userId: string): Promise<string | undefined>;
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

export interface HandleNewCommandOptions {
  bot: MessagingBot;
  message: ConversationMessage;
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
    replyThreadTs?: string,
  ): Promise<void>;
  forceStop(address: OfficeAddress, sessionKey: string): void;
  handleNewCommand(options: HandleNewCommandOptions): Promise<void>;
}

export type CompactOutcome =
  | { compacted: false }
  | { compacted: true; tokensBefore: number; tokensAfter: number };

export interface PiAgentWrapper {
  compact(instructions?: string): Promise<CompactOutcome>;
  syncChatHistory(currentMessageId?: string): Promise<void>;
  run(
    message: ConversationMessage,
    responder: ConversationResponder,
    platform: MessagingInfo,
  ): Promise<{ stopReason: string; errorMessage?: string }>;
  abort(): void;
  dispose(): Promise<void>;
}

export type WorkspaceVisibility = "public" | "private";

export interface SandboxSettings {
  cpus?: string;
  memory?: string;
  defaultSharedVault?: string;
}

export interface AgentConfig {
  provider: string;
  model: string;
  thinkingLevel: ModelThinkingLevel;
  sandbox?: SandboxSettings;
  slack?: {
    replyMode?: "top-level" | "thread";
  };
  mcpServers?: Record<string, McpServerConfig>;
}

export interface RunAnswer {
  replyTo: string;
  sessionKey: string;
}

export type LoggedAttachment = Attachment | { name: string; localPath: string };

export interface ConversationLogMessage {
  date?: string;
  ts?: string;
  threadTs?: string;
  replyTo?: string;
  sessionKey?: string;
  user?: string;
  userName?: string;
  displayName?: string;
  text?: string;
  attachments?: LoggedAttachment[];
  isMessagingBot?: boolean;
  platform?: PlatformName;
  slackBlocks?: object[];
  slackInteraction?: Record<string, unknown>;
  suggestions?: readonly string[];
  botId?: string;
  appId?: string;
  subtype?: string;
}

export interface ActorContext {
  address: OfficeAddress;
  userId: string;
  trustModel?: PlatformTrustModel;
  senderDirectConversationId?: string;
}

export interface LogContext {
  conversationId: string;
  userName?: string;
  conversationName?: string;
  sessionId?: string;
}

type PortalView = "admin" | "session" | "vault";

export interface PortalShellOptions {
  activeView: PortalView;
  pageTitle: string;
  identity?: {
    primary: string;
    secondary?: string;
  };
  conversationSwitcher?: {
    currentId: string;
    options?: Array<{ id: string; label: string; running?: boolean }>;
  };
  navLinks?: Partial<Record<PortalView, string>>;
  body: string;
  extraStyles?: string;
  inlineScript?: string;
  extraHead?: string;
  bodyAttributes?: Record<string, string>;
}

export interface ContainerMount {
  source: string;
  target: string;
  readOnly?: boolean;
}

export interface ResourceLimits {
  cpus?: string;
  memory?: string;
}

export interface SandboxLimitStatus {
  limits?: ResourceLimits;
}

export interface SandboxResourceController {
  setLimits(key: string, limits: ResourceLimits): Promise<SandboxLimitStatus>;
  getLimitStatus(key: string): SandboxLimitStatus;
}

export interface ProvisionOptions {
  mounts?: ContainerMount[];
  conversationId?: string;
}

export interface DockerContainerManagerOptions {
  engine?: string;
  limits?: ResourceLimits;
  execFileImpl?: DockerExecFile;
  timeZone?: string;
}

export interface ExecutionPlan {
  credentialKey: string;
  resourceKey: string;
  container: string;
  env?: Record<string, string>;
  mounts: ContainerMount[];
}

export interface Attachment {
  original: string;
  localPath: string;
}

interface EnvVarSpec {
  name: string;
  required?: boolean;
  secret?: boolean;
  deploy?: boolean;
  doc: string;
}

export interface OnboardLlmChoice {
  provider: string;
  model: string;
}

export interface EnvGroup {
  key: string;
  title: string;
  kind: "platform" | "feature";
  vars: EnvVarSpec[];
  doc?: string;
  folded?: boolean;
}

export interface RunnerCacheControl {
  refreshConversation(address: OfficeAddress): boolean;
}

export interface GlobalRunnerCacheControl {
  refreshAllConversations(): { busy: OfficeAddress[] };
}

export type SettingsApplyResult = { ok: true; runtimeSwitched: boolean | null } | { ok: false };

export interface CreateRunnerOptions {
  sessionKey: string;
  office: Office;
  trustModel: PlatformTrustModel;
  connectorScope?: string;
  openConnector?: McpServerConfig;
  eventScheduler?: EventScheduleSink;
  backgroundJobs?: BackgroundJobSink;
  sessionScope: ResolvedSessionScope;
  chatHistory: ChatHistorySync;
  signal?: AbortSignal;
  vaultManager: VaultManager;
  provisioner?: DockerContainerManager;
  resourceController?: SandboxResourceController;
  execution?: RunnerExecutionContext;
  sessionView?: {
    tokenStore: SessionViewTokenStoreLike;
    portalBaseUrl?: string;
  };
  platformToolPackFactories?: readonly PlatformToolPackFactory[];
  models: MikanModels;
  runEvents?: RunEventPublisher;
}

export interface SessionViewTokenCreateOptions {
  platform: PlatformName;
  platformUserId: string;
  conversationId: string;
  sessionKey: string;
  office: Office;
  platformUserName?: string;
}

export interface SessionViewTokenStoreLike {
  create(options: SessionViewTokenCreateOptions): { token: string };
}

export interface DesktopTokenCreateOptions {
  platform: PlatformName;
  platformUserId: string;
  office: Office;
}

export type OpenDesktop = (actor: ActorContext) => Promise<DesktopStart>;

export interface DesktopTokenStoreLike {
  create(options: DesktopTokenCreateOptions): { token: string };
}
