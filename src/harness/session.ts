import { createHash } from "node:crypto";
import type { TaskFence } from "../sessions/types.js";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  ImageContent,
  Message,
  Model,
  Models,
  ProviderRequestOptions,
  TextContent,
  Usage,
} from "@earendil-works/pi-ai";
import { contentText, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  DEFAULT_COMPACTION_POLICY,
  CompactionTask,
  GenerationTask,
  LiveDoc,
  defineExtension,
  hook,
  section,
  wrapTool,
  type CompactionStatus,
  type Conversation,
  type ConversationId,
  type ConversationView,
  type ConversationWatch,
  type EntryRecord,
  type Extension,
  type HookRegistration,
  type LiveState,
  type SettledSubmissionRecord,
  type SubmissionId,
  type ToolRegistration,
  type UsageState,
} from "@earendil-works/pi-durable";
import type { SessionStore } from "../sessions/session-store.js";
import type { CompactOutcome } from "./types.js";
import type { AttachedSessionHarness, SessionRunStatus } from "../sessions/types.js";
import type {
  BudgetSettings,
  CompactionSettings,
  HarnessEvent,
  HarnessEventListener,
  HarnessSettings,
  MikanAgentSessionOptions,
  RetrySettings,
  SubagentHost,
} from "./types.js";

import * as log from "../log.js";
import { IMAGE_PROCESSOR, withRequiredLabel } from "./tools/pi-tools.js";
import { isRecord } from "../unknown-values.js";
import { withoutLabel } from "./tools/host-fn-tool.js";
import { mcpServerNamespace } from "./mcp.js";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { errorMessage } from "../unknown-values.js";

const context: Context = BACKGROUND_CONTEXT;
const COMPACTION_REQUEST = Symbol("compaction-request");
const CODEMODE_SANDBOX = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
const FIT_IMAGES_EXTENSION = createFitImagesExtension(IMAGE_PROCESSOR);

interface RunTally {
  usage: Usage;
  llmCalls: number;
  toolCalls: number;
  toolCallCounts: Record<string, number>;
  startedAt: number;
  endedAt?: number;
}

interface RunOptions {
  transcriptPin?: object;
  taskFence?: TaskFence;
  images?: ImageContent[];
  budget?: BudgetSettings;
  tools?: readonly ToolRegistration[];
  continueInterrupted?: boolean;
  requestId?: string;
}

const ENTRY_PAGE_SIZE = 200;

interface FollowedView {
  lastEntryId: number;
  streaming: boolean;
  calls: Map<string, { name: string; args: unknown }>;
  startedTools: Set<string>;
  endedTools: Set<string>;
  retryAt: number | undefined;
  compactions: Map<number, CompactionStatus>;
  usage: unknown;
}

function followFrom(view: ConversationView): FollowedView {
  const calls = new Map<string, { name: string; args: unknown }>();
  for (const entry of view.entries) {
    const message = entry.model?.[0];
    if (message?.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type === "toolCall") calls.set(part.id, { name: part.name, args: part.arguments });
    }
  }
  return {
    lastEntryId: view.entries.at(-1)?.id ?? 0,
    streaming: false,
    calls,
    startedTools: new Set(),
    endedTools: new Set(),
    retryAt: undefined,
    compactions: new Map(),
    usage: view.docs["pi.usage"],
  };
}

function liveState(view: ConversationView): LiveState {
  return (view.docs["pi.live"] ?? {}) as LiveState;
}

function ownerCallIdentity(name: string, args: unknown) {
  return JSON.stringify([name, withoutLabel(args)], (_key, value: unknown) =>
    isRecord(value)
      ? Object.fromEntries(
          Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : value,
  );
}

const ownerDiscoveryTools = new Set([
  "mcp__owner__list_apps",
  "mcp__owner__list_connections",
  "mcp__owner__search_actions",
  "mcp__owner__get_action_guide",
]);

function ownerDispatchConfirmed(
  tool: string,
  result: Awaited<ReturnType<ToolRegistration["execute"]>>,
) {
  if ("kind" in result || result.isError) return false;
  if (tool !== "mcp__owner__execute_action") return true;
  const envelope = result.structuredOutput;
  return (
    isRecord(envelope) &&
    isRecord(envelope.structuredContent) &&
    envelope.structuredContent.ok === true
  );
}

function submissionStatus(settled: SettledSubmissionRecord): SessionRunStatus {
  if (settled.status === "done") return "completed";
  if (settled.reason === "aborted") return "aborted";
  if (settled.reason === "model_error") return "failed";
  throw new Error(`Pi run failed: ${settled.reason}`);
}

export class MikanAgentSession {
  readonly sessionStore: SessionStore;
  readonly model: Model<Api>;
  private readonly settings: HarnessSettings;
  private readonly listeners = new Set<HarnessEventListener>();
  private systemPrompt: string;
  private attached: AttachedSessionHarness | undefined;
  private runActive = false;
  private runAborted = false;
  private runningConversation: Conversation | undefined;
  private cancellation: Promise<void> | undefined;
  private cancellationError: unknown;
  private deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  private deadlineNotification: Promise<void> | undefined;
  private runBudget: BudgetSettings = {};
  private budgetExceededReason: string | undefined;
  private runMessages: Message[] = [];
  private streamingContent: AssistantMessage["content"] = [];
  private followed: FollowedView | undefined;
  private viewQueue: Promise<void> = Promise.resolve();
  private observedUsage: Usage = createEmptyUsage();
  private requestRunId: string | undefined;
  private activeRequest: { token: symbol; runId: string } | undefined;
  private lastSessionRunStatus: SessionRunStatus | undefined;
  private tally: RunTally = {
    usage: createEmptyUsage(),
    llmCalls: 0,
    toolCalls: 0,
    toolCallCounts: {},
    startedAt: 0,
  };

  constructor(private readonly options: MikanAgentSessionOptions) {
    this.sessionStore = options.sessionStore;
    this.model = options.model;
    this.systemPrompt = options.systemPrompt ?? "";
    this.settings = resolveHarnessSettings(options.settings);
  }

  get lastRunMessages(): readonly Message[] {
    return this.runMessages;
  }

  get isActiveRun(): boolean {
    return this.runActive;
  }

  subagentHost(): SubagentHost {
    return {
      instructions: () => this.systemPrompt,
      acquireSlot: (signal) => this.sessionStore.acquireOwnedSlot(signal),
    };
  }

  setSystemPrompt(prompt: string): void {
    if (this.runActive) throw new Error("Cannot change the system prompt during a run");
    this.systemPrompt = prompt;
  }

  getLastRunStats(): Readonly<{
    usage: Usage;
    tokens: number;
    costUsd: number;
    llmCalls: number;
    toolCalls: number;
    toolCallCounts: Record<string, number>;
    durationMs: number;
    budgetExceededReason?: string;
    status?: SessionRunStatus;
  }> {
    return {
      usage: copyUsage(this.tally.usage),
      tokens: this.tally.usage.totalTokens,
      costUsd: this.tally.usage.cost.total,
      llmCalls: this.tally.llmCalls,
      toolCalls: this.tally.toolCalls,
      toolCallCounts: { ...this.tally.toolCallCounts },
      durationMs:
        this.tally.startedAt > 0 ? (this.tally.endedAt ?? Date.now()) - this.tally.startedAt : 0,
      budgetExceededReason: this.budgetExceededReason || undefined,
      status: this.lastSessionRunStatus,
    };
  }

  subscribe(listener: HarnessEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async prompt(text: string, options?: RunOptions): Promise<void> {
    await this.run(text, options);
  }

  async continueInterrupted(options?: Omit<RunOptions, "continueInterrupted">): Promise<void> {
    await this.run("", { ...options, continueInterrupted: true });
  }

  async compact(instructions?: string): Promise<CompactOutcome> {
    if (this.runActive) throw new Error("Agent is already processing a prompt");
    const { harness, conversation } = await this.attach();
    await this.sessionStore.whenContinued();
    const tokensBefore = await contextTokens(conversation);
    const taskId = await conversation.compact(instructions, context);
    const { outcome } = (await harness.waitForTask(taskId, context)).state;
    if (outcome.status !== "completed") {
      throw new Error(
        outcome.status === "failed" ? outcome.error.message : `Compaction ${outcome.status}`,
      );
    }
    const submissionId = outcome.result.submissionId;
    if (submissionId === undefined) return { compacted: false };
    const placed = await (await harness.submission(submissionId, context))?.wait(context);
    if (placed?.status !== "done") return { compacted: false };
    return { compacted: true, tokensBefore, tokensAfter: await contextTokens(conversation) };
  }

  private beginRun(options?: RunOptions): void {
    if (this.runActive) throw new Error("Agent is already processing a prompt");
    this.runActive = true;
    this.runAborted = false;
    this.budgetExceededReason = undefined;
    this.cancellation = undefined;
    this.cancellationError = undefined;
    this.runMessages = [];
    this.followed = undefined;
    this.viewQueue = Promise.resolve();
    this.activeRequest = undefined;
    this.requestRunId = undefined;
    this.runBudget = { ...this.settings.budget, ...options?.budget };
    this.lastSessionRunStatus = undefined;
    this.tally = {
      usage: createEmptyUsage(),
      llmCalls: 0,
      toolCalls: 0,
      toolCallCounts: {},
      startedAt: Date.now(),
    };
  }

  private async run(text: string, options?: RunOptions): Promise<void> {
    this.beginRun(options);
    let runFailure: { error: unknown } | undefined;
    let watch: ConversationWatch | undefined;
    let acceptingTools = true;
    let retireOwner: (() => Promise<void>) | undefined;
    let status: SessionRunStatus = "completed";
    try {
      const prior =
        options?.requestId === undefined || options.continueInterrupted
          ? undefined
          : await this.sessionStore.submissionByRequest(options.requestId);
      if (prior?.status === "queued") throw new Error("Pi input is still queued");
      if (prior?.status === "done" || prior?.status === "unanswered") {
        status = submissionStatus(prior);
        return;
      }
      if (!(await this.checkCallBudget())) return;
      this.armDeadline();
      const auth = await this.options.models.getAuth(this.model);
      if (this.runAborted) return;
      if (!auth)
        throw new Error(
          `No credentials for provider "${this.model.provider}". Set the provider API key environment variable.`,
        );
      const attached = await this.attach();
      if (this.runAborted) return;
      const tools = options?.tools ?? this.options.tools;
      const fence = options?.taskFence;
      const bind = (
        tool: ToolRegistration,
        claim: typeof fence,
        ownerMcp = false,
      ): ToolRegistration => ({
        ...tool,
        execute: async (...args: Parameters<typeof tool.execute>) => {
          const current = () => acceptingTools && !this.runAborted;
          if (!current()) throw new Error("Turn tool registration retired");
          if (claim || tool.name !== "request_github_login") fence?.otherTool?.();
          if (!claim) return tool.execute(...args);
          const [, api, callContext] = args;
          if (
            !claim.current() ||
            !(await this.sessionStore.ownsToolInvocation(claim, api, callContext)) ||
            !claim.current() ||
            !current()
          )
            throw new Error("Tool invocation is not owned by current work");
          if (!ownerMcp || ownerDiscoveryTools.has(tool.name)) {
            const result = await tool.execute(...args);
            if (!claim.current() || !current())
              throw new Error("Work retired during tool dispatch");
            return result;
          }
          const digest = createHash("sha256")
            .update(ownerCallIdentity(tool.name, args[0]))
            .digest("hex");
          if (claim.claim(api.taskId, digest) !== "claimed")
            throw new Error(
              "Prior tool dispatch cannot safely be repeated; reconcile its outcome before retrying",
            );
          const result = await tool.execute(...args);
          if (!ownerDispatchConfirmed(tool.name, result)) return result;
          if (!claim.acknowledge(api.taskId, digest))
            throw new Error("Work retired during tool dispatch");
          return result;
        },
      });
      const bound = tools.map((tool) => bind(tool, fence));
      for (const tool of fence?.personalTools ?? []) bound.push(bind(tool, undefined));
      const owner = await this.ownerServer(options, bound);
      retireOwner = owner?.close;
      if (owner) bound.push(...owner.tools.map((tool) => bind(tool, fence, true)));
      await this.installRunTools(attached, bound, owner);
      if (!(await this.checkCallBudget())) return;
      watch = await attached.conversation.watch(context);
      this.followed = followFrom(watch.value);
      this.observedUsage = sumUsageState(usageState(watch.value));
      await this.followView(watch.value);
      watch.start(async (call) => {
        if (call.kind === "value") await this.followView(call.value);
      });
      status = await this.drive(attached, text, options, prior?.id);
    } catch (error) {
      runFailure = { error };
      status = "failed";
      throw error;
    } finally {
      this.runningConversation = undefined;
      acceptingTools = false;
      if (status !== "failed" && this.runAborted) status = "aborted";
      try {
        await retireOwner?.();
      } finally {
        await this.cleanupRun(runFailure, watch, status);
      }
    }
  }

  private async ownerServer(options: RunOptions | undefined, bound: ToolRegistration[]) {
    const fence = options?.taskFence;
    if (
      !fence?.openOwnerMcp ||
      !fence.current() ||
      (options?.requestId !== fence.workId && !(options?.continueInterrupted && fence.resume))
    )
      return;
    const owner = await fence.openOwnerMcp();
    if (!owner) return;
    if (
      bound.some((t) => t.name.startsWith("mcp__owner__")) ||
      this.sessionStore.mcpServers().some((s) => s.name === "owner")
    ) {
      await owner.close();
      throw Error("Conflicting owner MCP registration");
    }
    return owner;
  }

  private async drive(
    attached: AttachedSessionHarness,
    text: string,
    options?: RunOptions,
    prior?: SubmissionId,
  ): Promise<SessionRunStatus> {
    const submission =
      options?.continueInterrupted || prior !== undefined
        ? await this.sessionStore.continueInterruptedRun(options?.transcriptPin, prior)
        : await this.submit(attached, text, options);
    if (!submission) {
      if (prior !== undefined) {
        const record = await attached.harness.commit((tx) => tx.submission(prior), context);
        if (record?.status === "done" || record?.status === "unanswered")
          return submissionStatus(record);
      }
      if (options?.taskFence?.resume) options.taskFence.onRecoveryRefused?.();
      return "aborted";
    }
    this.runningConversation = attached.conversation;
    if (this.runAborted) this.requestCancellation();
    const settled = await submission.wait(context);
    await this.followRunToEnd(attached.conversation);
    return submissionStatus(settled);
  }

  private async submit(
    { harness, conversation }: AttachedSessionHarness,
    text: string,
    options?: RunOptions,
  ) {
    const requestId = options?.requestId;
    const images = options?.images;
    if (this.runAborted) return;
    await this.sessionStore.whenContinued();
    const interrupted = (await harness.snapshot(LiveDoc, conversation.id, context))?.run;
    if (this.runAborted) return;
    if (interrupted) {
      log.logWarning("Aborting a run interrupted before this process started");
      await conversation.abort(context);
      if (this.runAborted) return;
    }
    const content: string | (TextContent | ImageContent)[] =
      images && images.length > 0 ? [{ type: "text", text }, ...images] : text;
    return conversation.submit({ type: "input", content, whenBusy: "reject", requestId }, context);
  }

  private async cleanupRun(
    runFailure: { error: unknown } | undefined,
    watch: ConversationWatch | undefined,
    status: SessionRunStatus,
  ): Promise<void> {
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = undefined;
    let cleanupFailure: { error: unknown } | undefined;
    try {
      await this.cancellation;
      await this.deadlineNotification;
      await watch?.stop();
      if (this.cancellationError) throw this.cancellationError;
    } catch (error) {
      cleanupFailure = { error };
    } finally {
      this.cancellation = undefined;
      this.deadlineNotification = undefined;
      this.tally.endedAt = Date.now();
      this.lastSessionRunStatus = status;
      this.runActive = false;
    }
    if (!cleanupFailure) return;
    if (runFailure) {
      throw new AggregateError(
        [runFailure.error, cleanupFailure.error],
        "Agent run and cancellation cleanup failed",
        { cause: runFailure.error },
      );
    }
    throw cleanupFailure.error;
  }

  abort(reason = "cancelled"): void {
    if (!this.runActive) return;
    const firstAbort = !this.runAborted;
    this.runAborted = true;
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = undefined;
    if (firstAbort && this.activeRequest !== undefined) {
      log.logInfo(
        `LLM request aborted ${JSON.stringify({ abort_reason: reason, run_id: this.activeRequest.runId })}`,
      );
    }
    this.requestCancellation();
  }

  private requestCancellation(): void {
    if (!this.runningConversation || this.cancellation) return;
    this.cancellation = this.runningConversation.abort(context).catch((error: unknown) => {
      this.cancellationError = error;
    });
  }

  private async attach(): Promise<AttachedSessionHarness> {
    if (this.attached) return this.attached;
    const { retry, compaction } = this.settings;
    this.attached = await this.sessionStore.bindHarness({
      models: this.options.models.models,
      requestModels: this.trackedModels(this.options.models.models),
      env: () => this.options.toolContext?.env(),
      settings: { retry, compaction },
      onReport: (error) => log.logWarning("Durable harness report", errorMessage(error)),
    });
    return this.attached;
  }

  private trackedModels(models: Models): Models {
    const track = <TOptions extends ProviderRequestOptions>(
      options: TOptions | undefined,
      token: symbol,
    ): TOptions => {
      const onPayload = options?.onPayload;
      const tracked: TOptions = {
        ...options,
        onPayload: async (
          ...args: Parameters<NonNullable<ProviderRequestOptions["onPayload"]>>
        ) => {
          const transformed = await onPayload?.(...args);
          if (this.runActive) {
            this.activeRequest = { token, runId: this.requestRunId ?? "background" };
          }
          return transformed;
        },
      } as TOptions;
      return tracked;
    };
    const finish = (token: symbol) => {
      if (this.activeRequest?.token === token) this.activeRequest = undefined;
    };
    const stream = (start: (token: symbol) => AssistantMessageEventStream) => {
      const token = Symbol("provider-request");
      const result = start(token);
      void result.result().then(
        () => finish(token),
        () => finish(token),
      );
      return result;
    };
    return new Proxy(models, {
      get: (target, property) => {
        if (property === "streamSimple") {
          return (...[model, request, options]: Parameters<Models["streamSimple"]>) => {
            if (options?.sessionId !== this.attached?.providerSessionId) {
              return target.streamSimple(model, request, options);
            }
            const over = this.runActive ? this.callOverBudgetReason() : undefined;
            if (over || this.runAborted) return abortedStream(model, over ?? "Operation aborted");
            if (this.runActive) this.tally.llmCalls += 1;
            return stream((token) => target.streamSimple(model, request, track(options, token)));
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  private async installRunTools(
    attached: AttachedSessionHarness,
    registered: ToolRegistration[],
    owner?: { instructions?: string },
  ): Promise<void> {
    const servers = this.sessionStore
      .mcpServers()
      .concat(owner ? [{ name: "owner", instructions: owner.instructions }] : []);
    const { conversation, registry, extensionName } = attached;
    const own = (id: ConversationId) => id === conversation.id;
    const serverExtensions = servers.map((server) => {
      const prefix = `mcp__${server.name}__`;
      return defineExtension({
        name: `${extensionName}/mcp/${server.name}`,
        namespace: mcpServerNamespace(server),
        tools: registered.filter((tool) => tool.name.startsWith(prefix)),
      });
    });
    const serverTools = new Set(
      serverExtensions.flatMap((extension) => (extension.tools ?? []).map((tool) => tool.name)),
    );
    const ownTools = registered.filter((tool) => !serverTools.has(tool.name));
    const added: Extension[] = [FIT_IMAGES_EXTENSION];
    if (registered.length > 0) {
      added.push(createCodemodeExtension({ sandbox: CODEMODE_SANDBOX, models: false }));
    }
    const addedTools = added.flatMap((extension) => extension.tools ?? []);
    for (const extension of [...serverExtensions, ...added]) registry.install(extension);
    registry.install(
      defineExtension({
        name: extensionName,
        tools: ownTools,
        sections: [
          section("mikan", (input) => (own(input.conversationId) ? this.systemPrompt : undefined), {
            tag: false,
          }),
        ],
        hooks: this.extensionHooks(own),
        wraps: addedTools.map((tool) => wrapTool(tool, withRequiredLabel)),
      }),
    );
    await conversation.configure(
      {
        model: { provider: this.model.provider, modelId: this.model.id },
        thinkingLevel: this.options.thinkingLevel,
        extensions: [registry.snapshot().extension(extensionName)!, ...serverExtensions, ...added],
        tools: [...registered, ...addedTools],
      },
      context,
    );
  }

  private extensionHooks(own: (id: ConversationId) => boolean): HookRegistration[] {
    return [
      hook(GenerationTask, {
        beforeRequest: async (_request, api) =>
          own(api.conversationId) ? this.beforeRequest(String(api.taskId)) : undefined,
      }),
      hook(CompactionTask, {
        beforeCompact: (_compaction, api) =>
          own(api.conversationId)
            ? this.beforeCompact(String(api.taskId))
            : { kind: "decline" as const },
      }),
    ];
  }

  private beforeCompact(taskId: string): { kind: "decline" } | undefined {
    if (!this.runActive) return undefined;
    if (this.runAborted || this.budgetExceededReason || this.callOverBudgetReason()) {
      return { kind: "decline" };
    }
    this.tally.llmCalls += 1;
    this.activeRequest = { token: COMPACTION_REQUEST, runId: taskId };
    return undefined;
  }

  private async beforeRequest(runId: string): Promise<undefined> {
    if (!(await this.checkCallBudget())) return undefined;
    this.requestRunId = runId;
    return undefined;
  }

  private async emit(event: HarnessEvent): Promise<void> {
    for (const listener of this.listeners) {
      try {
        await listener(event);
      } catch (error) {
        log.logWarning("Harness event listener failed", errorMessage(error));
      }
    }
  }

  private followView(view: ConversationView): Promise<void> {
    this.viewQueue = this.viewQueue.then(async () => {
      try {
        await this.applyView(view);
      } catch (error) {
        log.logWarning("Conversation view handling failed", errorMessage(error));
      }
    });
    return this.viewQueue;
  }

  private async followRunToEnd(conversation: Conversation): Promise<void> {
    for (;;) {
      const watch = await conversation.watch(context);
      const view = watch.value;
      await watch.stop();
      await this.followView(view);
      if (liveState(view).run === undefined) break;
      await conversation.waitForIdle(context);
    }
  }

  private async applyView(view: ConversationView): Promise<void> {
    const followed = this.followed;
    if (!followed) return;
    for (const entry of await this.entriesSince(followed, view)) {
      followed.lastEntryId = entry.id;
      await this.applyEntry(followed, entry);
    }
    const live = liveState(view);
    await this.applyGeneration(followed, live);
    await this.applyTools(followed, live);
    await this.applyCompactions(followed, live);
    const usage = view.docs["pi.usage"];
    if (usage !== undefined && usage !== followed.usage) {
      followed.usage = usage;
      await this.recordUsage(usageState(view));
    }
  }

  private async entriesSince(
    followed: FollowedView,
    view: ConversationView,
  ): Promise<readonly EntryRecord[]> {
    if (view.before === undefined || view.before <= followed.lastEntryId) {
      return view.entries.filter((entry) => entry.id > followed.lastEntryId);
    }
    const conversation = this.attached?.conversation;
    if (!conversation) return view.entries;
    const missed: EntryRecord[] = [];
    let page = await conversation.entries(
      { minEntryId: (followed.lastEntryId + 1) as EntryRecord["id"], order: "ascending" },
      ENTRY_PAGE_SIZE,
      undefined,
      context,
    );
    missed.push(...page.items);
    while (page.next) {
      page = await conversation.entries({}, ENTRY_PAGE_SIZE, page.next, context);
      missed.push(...page.items);
    }
    return missed;
  }

  private async applyEntry(followed: FollowedView, entry: EntryRecord): Promise<void> {
    const message = entry.model?.[0];
    if (!message || message.role === "system") return;
    if (message.role === "toolResult") {
      await this.startTool(followed, message.toolCallId, message.toolName);
      await this.endTool(followed, message.toolCallId, message.toolName, {
        content: message.content,
        details: message.details,
        isError: message.isError,
        durationMs: message.durationMs,
      });
    }
    if (message.role !== "assistant" || !followed.streaming) {
      this.streamingContent = [];
      await this.emit({ type: "message_start", message });
    }
    if (message.role === "assistant") {
      followed.streaming = false;
      for (const part of message.content) {
        if (part.type === "toolCall")
          followed.calls.set(part.id, { name: part.name, args: part.arguments });
      }
    }
    await this.endMessage(message);
  }

  private async applyGeneration(followed: FollowedView, live: LiveState): Promise<void> {
    const message = live.generation?.message;
    if (message) {
      if (!followed.streaming) {
        followed.streaming = true;
        this.streamingContent = [];
        await this.emit({ type: "message_start", message });
      }
      await this.streamContent(message.content);
    }
    const retry = live.generation?.retry;
    if (!retry) followed.retryAt = undefined;
    if (retry && retry.at !== followed.retryAt) {
      followed.retryAt = retry.at;
      await this.emit({
        type: "auto_retry_start",
        attempt: live.generation?.attempt ?? 1,
        maxAttempts: this.settings.retry.maxRetries,
        delayMs: Math.max(0, retry.at - Date.now()),
        errorMessage: retry.error,
      });
    }
  }

  private async applyTools(followed: FollowedView, live: LiveState): Promise<void> {
    for (const slot of [...(live.tools ?? []), ...(live.nestedTools ?? [])]) {
      if (slot.status === "pending") continue;
      const nested = "arguments" in slot ? slot : undefined;
      if (nested) followed.calls.set(slot.callId, { name: slot.name, args: nested.arguments });
      await this.startTool(followed, slot.callId, slot.name);
      if (slot.status !== "done") continue;
      if (nested) {
        await this.endTool(followed, slot.callId, slot.name, {
          content: [],
          details: slot.details,
          isError: nested.summary?.isError ?? true,
          durationMs: nested.summary?.durationMs,
        });
      } else if (!("entry" in slot)) {
        await this.endTool(followed, slot.callId, slot.name, {
          content: [],
          details: slot.details,
          isError: true,
          durationMs: undefined,
        });
      }
    }
  }

  private async startTool(followed: FollowedView, callId: string, name: string): Promise<void> {
    if (followed.startedTools.has(callId)) return;
    followed.startedTools.add(callId);
    await this.emitToolStart(callId, name, followed.calls.get(callId)?.args ?? {});
  }

  private async endTool(
    followed: FollowedView,
    callId: string,
    name: string,
    result: {
      content: (TextContent | ImageContent)[];
      details: unknown;
      isError: boolean;
      durationMs: number | undefined;
    },
  ): Promise<void> {
    if (followed.endedTools.has(callId)) return;
    followed.endedTools.add(callId);
    await this.emit({
      type: "tool_execution_end",
      toolCallId: callId,
      toolName: name,
      result: { content: result.content, details: result.details },
      isError: result.isError,
      durationMs: result.durationMs,
    });
  }

  private async applyCompactions(followed: FollowedView, live: LiveState): Promise<void> {
    const running = new Map((live.compactions ?? []).map((status) => [status.taskId, status]));
    for (const [taskId, status] of running) {
      if (followed.compactions.has(taskId)) continue;
      followed.compactions.set(taskId, status);
      await this.emit({ type: "compaction_start", reason: status.trigger });
    }
    for (const [taskId, status] of followed.compactions) {
      if (running.has(taskId as CompactionStatus["taskId"])) continue;
      followed.compactions.delete(taskId);
      if (this.activeRequest?.token === COMPACTION_REQUEST) this.activeRequest = undefined;
      const outcome = await this.compactionOutcome(status.taskId);
      await this.emit({
        type: "compaction_end",
        reason: status.trigger,
        aborted: outcome?.status === "aborted",
        errorMessage: outcome?.status === "failed" ? outcome.error.message : undefined,
      });
    }
  }

  private async streamContent(content: AssistantMessage["content"]): Promise<void> {
    const before = contentText(this.streamingContent);
    this.streamingContent = content;
    const after = contentText(content);
    if (after.length > before.length && after.startsWith(before)) {
      await this.emit({ type: "text_delta", delta: after.slice(before.length) });
    }
  }

  private async compactionOutcome(
    taskId: Parameters<AttachedSessionHarness["harness"]["getTask"]>[0],
  ) {
    const task = await this.attached?.harness.getTask(taskId, context);
    return task?.state.outcome;
  }

  private async recordUsage(state: UsageState): Promise<void> {
    const total = sumUsageState(state);
    addUsage(this.tally.usage, subtractUsage(total, this.observedUsage));
    this.observedUsage = total;
    const reason = this.resourceOverBudgetReason();
    if (reason) await this.exceedBudget(reason);
  }

  private async endMessage(message: Message | undefined): Promise<void> {
    if (!message || message.role === "system") return;
    if (message.role === "assistant") await this.streamContent(message.content);
    this.runMessages.push(message);
    await this.emit({ type: "message_end", message });
    if (message.role !== "assistant") return;
    const needsCall =
      message.stopReason === "error" || message.content.some((part) => part.type === "toolCall");
    const reason = (needsCall && this.callOverBudgetReason()) || this.resourceOverBudgetReason();
    if (reason) await this.exceedBudget(reason);
  }

  private async emitToolStart(toolCallId: string, toolName: string, args: unknown): Promise<void> {
    this.tally.toolCalls += 1;
    this.tally.toolCallCounts[toolName] = (this.tally.toolCallCounts[toolName] ?? 0) + 1;
    await this.emit({ type: "tool_execution_start", toolCallId, toolName, args });
  }

  private async exceedBudget(reason: string): Promise<void> {
    if (this.budgetExceededReason) return;
    this.budgetExceededReason = reason;
    this.abort(reason);
    await this.emit({
      type: "budget_exceeded",
      reason,
      tokens: this.tally.usage.totalTokens,
      costUsd: this.tally.usage.cost.total,
      llmCalls: this.tally.llmCalls,
      durationMs: Date.now() - this.tally.startedAt,
    });
    log.logWarning("Run budget exceeded — aborting", reason);
  }

  private async checkCallBudget(): Promise<boolean> {
    if (this.runAborted || this.budgetExceededReason) {
      this.requestCancellation();
      return false;
    }
    const reason = this.callOverBudgetReason() ?? this.resourceOverBudgetReason();
    if (reason) await this.exceedBudget(reason);
    return !this.runAborted && !this.budgetExceededReason;
  }

  private callOverBudgetReason(): string | undefined {
    const limit = this.runBudget.maxLlmCalls;
    if (limit !== undefined && this.tally.llmCalls >= limit)
      return `${this.tally.llmCalls} LLM calls >= ${limit} limit`;
    return undefined;
  }

  private resourceOverBudgetReason(): string | undefined {
    const { maxTokens, maxCostUsd, maxDurationMs } = this.runBudget;
    if (maxTokens !== undefined && this.tally.usage.totalTokens >= maxTokens)
      return `${this.tally.usage.totalTokens} tokens >= ${maxTokens} limit`;
    if (maxCostUsd !== undefined && this.tally.usage.cost.total >= maxCostUsd)
      return `cost ${this.tally.usage.cost.total.toFixed(2)} USD >= ${maxCostUsd} USD limit`;
    if (maxDurationMs !== undefined && Date.now() - this.tally.startedAt >= maxDurationMs)
      return `${Date.now() - this.tally.startedAt}ms >= ${maxDurationMs}ms limit`;
    return undefined;
  }

  private armDeadline(): void {
    const maxDurationMs = this.runBudget.maxDurationMs;
    if (maxDurationMs === undefined || !Number.isFinite(maxDurationMs) || this.runAborted) return;
    const remaining = maxDurationMs - (Date.now() - this.tally.startedAt);
    this.deadlineTimer = setTimeout(
      () => {
        if (Date.now() - this.tally.startedAt < maxDurationMs) {
          this.armDeadline();
          return;
        }
        this.deadlineNotification = this.exceedBudget(
          `${Date.now() - this.tally.startedAt}ms >= ${maxDurationMs}ms limit`,
        );
      },
      Math.min(Math.max(0, remaining), 2_147_483_647),
    );
  }
}

function abortedAssistant(model: Model<Api>, reason: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: createEmptyUsage(),
    stopReason: "aborted",
    errorMessage: reason,
    timestamp: Date.now(),
  };
}

function abortedStream(model: Model<Api>, reason: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const error = abortedAssistant(model, reason);
  stream.push({ type: "error", reason: "aborted", error });
  stream.end(error);
  return stream;
}

const DEFAULT_RETRY_SETTINGS: RetrySettings = {
  enabled: true,
  maxRetries: 3,
  baseDelayMs: 2000,
};

const DEFAULT_BUDGET_SETTINGS: BudgetSettings = {};

export const DEFAULT_EVENT_BUDGET: BudgetSettings = {
  maxDurationMs: 10 * 60 * 1000,
  maxLlmCalls: 50,
  maxCostUsd: 10,
};

function resolveHarnessSettings(overrides?: {
  compaction?: Partial<CompactionSettings>;
  retry?: Partial<RetrySettings>;
  budget?: Partial<BudgetSettings>;
}): HarnessSettings {
  return {
    compaction: { ...DEFAULT_COMPACTION_POLICY, ...overrides?.compaction },
    retry: { ...DEFAULT_RETRY_SETTINGS, ...overrides?.retry },
    budget: { ...DEFAULT_BUDGET_SETTINGS, ...overrides?.budget },
  };
}

async function contextTokens(conversation: Conversation): Promise<number> {
  const { messages } = await conversation.context(context);
  return messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
}

export function createEmptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function addUsage(total: Usage, usage: Usage): void {
  total.input += usage.input;
  total.output += usage.output;
  total.cacheRead += usage.cacheRead;
  total.cacheWrite += usage.cacheWrite;
  total.totalTokens += usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  total.cost.input += usage.cost.input;
  total.cost.output += usage.cost.output;
  total.cost.cacheRead += usage.cost.cacheRead;
  total.cost.cacheWrite += usage.cost.cacheWrite;
  total.cost.total += usage.cost.total;

  if (usage.cacheWrite1h !== undefined) {
    total.cacheWrite1h = (total.cacheWrite1h ?? 0) + usage.cacheWrite1h;
  }
  if (usage.reasoning !== undefined) {
    total.reasoning = (total.reasoning ?? 0) + usage.reasoning;
  }
}

function usageState(view: ConversationView): UsageState {
  return (view.docs["pi.usage"] ?? { models: {}, tools: {} }) as UsageState;
}

export function sumUsageState(state: UsageState): Usage {
  const total = createEmptyUsage();
  for (const usage of [...Object.values(state.models), ...Object.values(state.tools)]) {
    addUsage(total, usage);
  }
  return total;
}

function subtractUsage(total: Usage, base: Usage): Usage {
  return {
    input: total.input - base.input,
    output: total.output - base.output,
    cacheRead: total.cacheRead - base.cacheRead,
    cacheWrite: total.cacheWrite - base.cacheWrite,
    totalTokens: total.totalTokens - base.totalTokens,
    cost: {
      input: total.cost.input - base.cost.input,
      output: total.cost.output - base.cost.output,
      cacheRead: total.cost.cacheRead - base.cost.cacheRead,
      cacheWrite: total.cost.cacheWrite - base.cost.cacheWrite,
      total: total.cost.total - base.cost.total,
    },
    reasoning: total.reasoning === undefined ? undefined : total.reasoning - (base.reasoning ?? 0),
  };
}

function copyUsage(usage: Usage): Usage {
  return { ...usage, cost: { ...usage.cost } };
}
