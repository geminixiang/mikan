import type { createSandboxTool } from "./tools/sandbox.js";
import type { RunCounters } from "./presenter.js";
import type { MikanAgentSession } from "./session.js";
import type {
  Api,
  ImageContent,
  Message,
  Model,
  ModelThinkingLevel,
  RetryPolicy,
} from "@earendil-works/pi-ai";
import type { ConversationResponder, MessagingInfo, TurnUpdate } from "../runtime/types.js";
import type { resolveConversationSettings } from "../settings/index.js";
interface WorkspaceProjection {
  readableConversationIds: readonly string[];
}
import type { Office, PublishedAttachment } from "../office/types.js";

import type { CompactionPolicy, ToolRegistration } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { TextContent } from "@earendil-works/pi-ai";
import type { MikanModels } from "./models.js";
import type { TaskFence } from "../sessions/types.js";
import type { SessionStore } from "../sessions/session-store.js";
import type { ConversationMessage, PlatformTrustModel } from "../runtime/types.js";
import type { createEventTool } from "./tools/event.js";
import type { PlatformToolPackFactory, PlatformToolScope } from "./tools/types.js";
import type { PlatformName } from "../office/types.js";
import type { LogContext } from "../log.js";

export interface ScratchListing {
  folders: string[];
  omitted: number;
}

export interface RuntimeRoots {
  runtimeWorkspaceRoot: string;
  runtimeSharedRoot: string;
}

export type ExecutionRoots =
  | RuntimeRoots
  | { runtimeWorkspaceRoot: string; runtimeSharedRoot?: never };

export interface BuildSystemPromptOptions {
  conversationKind?: ConversationMessage["conversationKind"];
  personalToolNames?: readonly string[];
  googleCloudMcp?: boolean;
  personalEvents?: boolean;
  paths: ExecutionRoots;
  memory: string;
  platform: MessagingInfo;
  skills: MikanSkill[];
  projection: WorkspaceProjection;
  skippedSkillLinks?: string[];
  scratch: ScratchListing;
}

export interface RunnerSessionState extends RunCounters {
  responder: TurnResponder | null;
  logCtx: LogContext | null;
  queue: {
    enqueue(fn: () => Promise<void>, errorContext: string): void;
  } | null;
  pendingTools: Map<string, { toolName: string; args: unknown; startTime: number }>;
  completedTools: ToolTiming[];
  toolProgress: Map<string, { label: string; status: "running" | "done" | "error" }>;
  progressQueued: boolean;
  answerStreamStarted: boolean;
  answerText: string;
  notice: string;
  workAcknowledged: boolean;
  publishRunEvent: RunEventListener | undefined;
  firstTokenLatencyMs?: number;
  responseModel?: string;
  stopReason: string;
  errorMessage: string | undefined;
  reportedLlmError: boolean;
  finalResponseHandledByTool: boolean;
  triggerAttribution?: string;
}

export interface RunnerExecutionContext {
  readonly projectOnly?: true;
  env(): ExecutionEnv | undefined;
  resources?: Parameters<typeof createSandboxTool>[0]["resourceController"];
  resolveForRun(
    handle: object | undefined,
    signal?: AbortSignal,
    attachments?: readonly PublishedAttachment[],
  ): Promise<{
    inputPaths?: string[];
    pathContext: ExecutionRoots;
    projection: WorkspaceProjection;
  }>;
  endRun(): void | Promise<void>;
}

export interface RunPresentation {
  wait(): Promise<void>;
  finish(
    session: MikanAgentSession,
    platform: MessagingInfo,
    eventSessionLink?: () => string | undefined,
  ): Promise<RunResult>;
  dispose(): void;
}

export interface RunPresentationContext {
  suppressSuggestions?: true;
  responder: TurnResponder;
  sessionConversation: string;
  userName: string | undefined;
  sessionUuid: string;
  triggerAttribution: string | undefined;
  publishRunEvent?: RunEventListener;
  signal?: AbortSignal;
}

export interface PlatformToolRoles {
  platformTools: ReadonlySet<string>;
  finalResponseTools: ReadonlySet<string>;
}

export interface SessionEventHandlerParams {
  session: MikanAgentSession;
  runState: RunnerSessionState;
  model: Model<Api>;
  agentConfig: ReturnType<typeof resolveConversationSettings>;
  platformToolRoles: PlatformToolRoles;
}

export interface FinalizeRunResponseOptions {
  suppressSuggestions?: true;
  triggerSessionLink?: string;
  platform?: string;
  model?: Model<Api>;
  sessionConversation?: string;
  sessionUuid?: string;
}

export interface CreateMikanModelsOptions {
  modelsJsonPath: string;
}

export interface MikanSkill {
  name: string;
  description: string;
  content: string;
  filePath: string;
  disableModelInvocation?: boolean;
  baseDir: string;
  source: string;
  directory?: string;
  enabled?: boolean;
}

export type SkillScope = "global" | "conversation";

export interface SkillPatterns {
  global: readonly string[];
  conversation: readonly string[];
}

export interface SkillDiagnostic {
  type: "warning";
  message: string;
  path: string;
  code?: "symlink";
}

export interface LoadSkillsResult {
  skills: Omit<MikanSkill, "source">[];
  diagnostics: SkillDiagnostic[];
}

export type RetrySettings = RetryPolicy;

export interface BudgetSettings {
  maxTokens?: number;
  maxCostUsd?: number;
  maxDurationMs?: number;
  maxLlmCalls?: number;
}

type CompactionSettings = CompactionPolicy;

export interface HarnessSettings {
  compaction: CompactionSettings;
  retry: RetrySettings;
  budget: BudgetSettings;
}

type CompactionReason = "threshold" | "overflow" | "manual";

export type HarnessEvent =
  | { type: "message_start"; message: Message }
  | { type: "text_delta"; delta: string }
  | { type: "message_end"; message: Message }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName: string;
      result: { content: (TextContent | ImageContent)[]; details?: unknown };
      isError: boolean;
      durationMs?: number;
    }
  | { type: "compaction_start"; reason: CompactionReason }
  | {
      type: "compaction_end";
      reason: CompactionReason;
      aborted: boolean;
      errorMessage?: string;
    }
  | {
      type: "auto_retry_start";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      errorMessage: string;
    }
  | {
      type: "budget_exceeded";
      reason: string;
      tokens: number;
      costUsd: number;
      llmCalls: number;
      durationMs: number;
    };

export type HarnessEventListener = (event: HarnessEvent) => void | Promise<void>;

export type RunEvent =
  | { type: "tool_started"; toolCallId: string; toolName: string; label: string }
  | {
      type: "tool_ended";
      toolCallId: string;
      toolName: string;
      isError: boolean;
      resultText: string;
    }
  | { type: "assistant_delta"; delta: string }
  | { type: "assistant_message"; thinking: string[]; text: string; callsTools: boolean }
  | { type: "compaction_started" }
  | { type: "retry_started"; attempt: number; maxAttempts: number }
  | { type: "budget_exceeded"; reason: string; llmCalls: number; durationMs: number }
  | { type: "run_started"; userName: string; text: string }
  | { type: "run_ended" };

export type RunEventListener = (event: RunEvent) => void;

export interface SubagentHost {
  instructions(): string;
  acquireSlot(signal?: AbortSignal): Promise<() => void>;
}

export interface MikanToolContext extends Pick<RunnerExecutionContext, "env" | "projectOnly"> {
  subagents?: SubagentHost;
}

export interface MikanAgentSessionOptions {
  systemPrompt?: string;
  model: Model<Api>;
  thinkingLevel: ModelThinkingLevel;
  tools: ToolRegistration[];
  toolContext?: MikanToolContext;
  models: MikanModels;
  sessionStore: SessionStore;
  settings?: {
    compaction?: Partial<CompactionSettings>;
    retry?: Partial<RetrySettings>;
    budget?: Partial<BudgetSettings>;
  };
}

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
  description?: string;
}

export interface McpServerSummary {
  name: string;
  description?: string;
  instructions?: string;
}

export interface McpLoadError {
  server: string;
  error: string;
}

export interface McpToolsResult {
  tools: ToolRegistration[];
  errors: McpLoadError[];
  servers: McpServerSummary[];
  dispose: () => Promise<void>;
}

export interface ToolTiming {
  label: string;
  toolName: string;
  durationMs: number;
  isError: boolean;
}

export interface BudgetStopReport {
  reason: string;
  llmCalls: number;
  durationMs: number;
  completed: readonly ToolTiming[];
  running: readonly ToolTiming[];
}

export class UnavailableModel extends Error {
  constructor(provider: string, modelId: string) {
    super(
      `Unknown model "${provider}/${modelId}". Configure it in pi models.json or choose a registered model.`,
    );
  }
}

export type CompactOutcome =
  | { compacted: false }
  | { compacted: true; tokensBefore: number; tokensAfter: number };

export type TurnReply = Pick<
  ConversationResponder,
  "respond" | "respondDiagnostic" | "react" | "showsPartialAnswer"
> & {
  eventSessionLink?: () => string;
  replaceResponse(text: string, options?: TurnUpdate): Promise<void>;
};
export type TurnResponder = TurnReply & {
  displayThinking?: (text: string) => Promise<void>;
  attachmentRefused?: () => void;
  attachBytes(
    content: Uint8Array,
    filename: string,
    title: string | undefined,
    task: number,
  ): Promise<void>;
};
export interface PiTurnExecution {
  readonly turn: Readonly<{ text: string; images: readonly ImageContent[] }>;
  readonly boundTools: readonly ToolRegistration[];
  execute(
    turn: PiTurnExecution["turn"],
    boundTools: PiTurnExecution["boundTools"],
    emit: RunEventListener,
    abortSignal: AbortSignal,
  ): Promise<void>;
}
export type AdmittedTools = readonly ToolRegistration[];
export interface TurnBindings {
  readonly taskFence?: TaskFence;
  readonly admittedTools?: AdmittedTools;
  readonly platformScope?: PlatformToolScope;
}
export interface TurnSubmission extends TurnBindings {
  emit: RunEventListener;
  dispatch: (prepared: PiTurnExecution) => Promise<void>;
}
export interface RunResult {
  stopReason: string;
  errorMessage?: string;
}
export interface SessionControls {
  captureSessionViewer?(): Promise<object | undefined>;
  compact(instructions?: string): Promise<CompactOutcome>;
  syncChatHistory(
    apply: (writer: Pick<SessionStore, "getEntries" | "appendEntries">) => Promise<void>,
  ): Promise<void>;
  dispose(): Promise<void>;
}
export interface PiAgentWrapper extends SessionControls {
  run(
    message: ConversationMessage,
    responder: TurnResponder,
    platform: MessagingInfo,
    submission: TurnSubmission,
    signal: AbortSignal,
  ): Promise<RunResult>;
}

export interface CreateRunnerOptions {
  sessionKey: string;
  office: Office;
  trustModel: PlatformTrustModel;
  eventTool: ReturnType<typeof createEventTool>;
  threadSessionName?: string;
  signal?: AbortSignal;
  execution: RunnerExecutionContext;
  platformToolPackFactories?: readonly PlatformToolPackFactory[];
  models: MikanModels;
}

export type SessionViewTokenCreateOptions = (
  | { office: Office; origin?: never }
  | { origin: object; office?: never }
) & {
  platform: PlatformName;
  platformUserId: string;
  conversationId: string;
  sessionKey: string;
  platformUserName?: string;
};
