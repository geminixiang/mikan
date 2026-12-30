import { contentText, type AssistantMessage, type Usage } from "@earendil-works/pi-ai";
import type {
  FinalizeRunResponseOptions,
  HarnessEvent,
  PlatformToolRoles,
  RunPresentation,
  RunPresentationContext,
  RunEvent,
  RunnerSessionState,
  SessionEventHandlerParams,
  ToolTiming,
  TurnResponder,
} from "./types.js";
import type { MikanAgentSession } from "./session.js";
import type { MessagingInfo } from "../runtime/types.js";
import {
  addLifecycleEvent,
  metricAttributes,
  recordCounter,
  recordDistribution,
  recordGauge,
  reportUserFacingError,
  startOperationSpan,
  updateActiveSpanAttribution,
  type ObservabilitySpan,
} from "../observability/index.js";
import { appendTriggerAttribution } from "./prompt.js";
import { disclosePrivateReply } from "./tools/secret-redaction.js";
import { toRunEvent, toolLabel } from "./run-events.js";
import { splitSuggestions } from "./suggestions.js";
import { REACT_TOOL } from "./tools/react.js";

import * as log from "../log.js";
import { errorMessage } from "../unknown-values.js";
import { responseParts } from "../adapters/response-parts.js";
import { formatBudgetStop } from "./budget-stop.js";

interface LlmOperationSpan {
  span: ObservabilitySpan;
  startedAt: number;
  firstTokenLatencyMs?: number;
}

interface RunOperationSpans {
  llm: LlmOperationSpan[];
  tools: Map<string, ObservabilitySpan>;
}

const operationSpans = new WeakMap<RunnerSessionState, RunOperationSpans>();

function operationError(name: "AbortError" | "LLMError" | "ToolError"): Error {
  const error = new Error();
  error.name = name;
  return error;
}

function endOutstandingOperationSpans(runState: RunnerSessionState): void {
  const spans = operationSpans.get(runState);
  if (!spans) return;
  const aborted = operationError("AbortError");
  for (const entry of spans.llm) entry.span.end({ error: aborted });
  for (const span of spans.tools.values()) span.end({ error: aborted });
  operationSpans.delete(runState);
}

const initialCounters = {
  llmCallCount: 0,
  toolCallCount: 0,
  toolErrorCount: 0,
  toolInputCharacters: 0,
  toolOutputCharacters: 0,
  assistantMessageCount: 0,
  outputCharacters: 0,
  retryCount: 0,
  compactionCount: 0,
  budgetExceeded: false,
};

export type RunCounters = typeof initialCounters;

export function createRunState(): RunnerSessionState {
  return {
    responder: null,
    logCtx: null,
    queue: null,
    pendingTools: new Map(),
    completedTools: [],
    toolProgress: new Map(),
    answerStreamStarted: false,
    answerText: "",
    notice: "",
    workAcknowledged: false,
    publishRunEvent: undefined,
    ...initialCounters,
    firstTokenLatencyMs: undefined,
    responseModel: undefined,
    stopReason: "stop",
    errorMessage: undefined,
    reportedLlmError: false,
    finalResponseHandledByTool: false,
    triggerAttribution: undefined,
  };
}

function observedToolUse(session: MikanAgentSession, runState: RunnerSessionState): boolean {
  if (runState.toolCallCount || runState.completedTools.length) return true;
  return session.lastRunMessages.some(
    (message) =>
      message.role === "toolResult" ||
      (message.role === "assistant" && message.content.some((part) => part.type === "toolCall")),
  );
}

export function activateRunPresentation(
  runState: RunnerSessionState,
  context: RunPresentationContext,
): RunPresentation {
  endOutstandingOperationSpans(runState);
  const { responder, sessionConversation, sessionUuid } = context;
  const logCtx = {
    conversationId: sessionConversation,
    userName: context.userName,
    conversationName: undefined,
    sessionId: sessionUuid,
  };
  let queueChain = Promise.resolve();
  const queue = {
    enqueue(fn: () => Promise<void>, errorContext: string): void {
      queueChain = queueChain.then(async () => {
        if (runState.finalResponseHandledByTool) return;
        try {
          await fn();
        } catch (err) {
          if (context.signal?.aborted) return;
          const errMsg = errorMessage(err);
          log.logWarning(`API error (${errorContext})`, errMsg);
          try {
            await responder.respondDiagnostic(`Error: ${errMsg}`, { style: "error" });
          } catch {}
        }
      });
    },
  };
  Object.assign(runState, createRunState(), {
    responder,
    logCtx,
    queue,
    triggerAttribution: context.triggerAttribution,
    publishRunEvent: context.publishRunEvent,
  });
  operationSpans.set(runState, { llm: [], tools: new Map() });
  const wait = () => queueChain;
  return {
    wait,
    async finish(session, platform, eventSessionLink) {
      await wait();
      const { status, toolCalls } = session.getLastRunStats();
      if (status === "aborted") runState.stopReason = "aborted";
      await finalizeRunResponse(responder, session, runState, {
        textOnly:
          context.liveSlackDm &&
          status === "completed" &&
          !context.signal?.aborted &&
          runState.stopReason === "stop" &&
          !runState.budgetExceeded &&
          toolCalls === 0 &&
          !observedToolUse(session, runState),
        model: session.model,
        sessionConversation,
        sessionUuid,
        platform: platform.name,
        triggerSessionLink: eventSessionLink?.(),
      });
      await reportUsageSummary(session, platform, { responder, queue, runState, logCtx }, wait);
      return {
        stopReason: status === "failed" ? "error" : runState.stopReason,
        errorMessage: runState.errorMessage,
      };
    },
    dispose(): void {
      endOutstandingOperationSpans(runState);
      runState.responder = null;
      runState.logCtx = null;
      runState.queue = null;
      runState.publishRunEvent = undefined;
    },
  };
}

export function getFinalAssistantText(session: MikanAgentSession): string {
  const lastAssistant = session.lastRunMessages.findLast((message) => message.role === "assistant");
  return contentText(lastAssistant?.content ?? []);
}

function formatResponseWithToolProgress(text: string, runState: RunnerSessionState): string {
  const lines = Array.from(runState.toolProgress.values(), (item) => {
    const marker = item.status === "running" ? "•" : item.status === "error" ? "✗" : "✓";
    return `${marker} ${item.label}`;
  });
  return [lines.join("\n"), text].filter(Boolean).join("\n\n");
}

function reportFinalResponseFailure(
  error: unknown,
  detail: { stopReason: string } | { finalTextLength: number },
  options?: FinalizeRunResponseOptions,
): void {
  const postingError = "stopReason" in detail;
  log.logWarning(
    postingError ? "Failed to post error message" : "Failed to replace message with final text",
    errorMessage(error),
  );
  reportUserFacingError(error, {
    domain: "chat_platform",
    surface: "final_response",
    operation: postingError ? "finalize_error_response" : "replace_final_response",
    severity: "error",
    platform: options?.platform,
    context: {
      sessionConversation: options?.sessionConversation,
      sessionUuid: options?.sessionUuid,
      ...detail,
    },
  });
}

async function finalizeErrorResponse(
  responder: TurnResponder,
  runState: RunnerSessionState,
  options?: FinalizeRunResponseOptions,
): Promise<void> {
  if (!runState.reportedLlmError) {
    runState.reportedLlmError = true;
    reportUserFacingError(new Error("LLM run completed with error stop reason"), {
      domain: "llm",
      surface: "assistant_response",
      operation: "llm_turn",
      severity: "error",
      platform: options?.platform,
      provider: options?.model?.provider,
      model: options?.model?.name,
      stopReason: runState.stopReason,
      context: {
        sessionConversation: options?.sessionConversation,
        sessionUuid: options?.sessionUuid,
        hasErrorMessage: Boolean(runState.errorMessage),
        llmCallCount: runState.llmCallCount,
      },
    });
  }
  try {
    await responder.replaceResponse("_Sorry, something went wrong_", { final: true });
  } catch (err) {
    reportFinalResponseFailure(err, { stopReason: runState.stopReason }, options);
  }
}

export async function finalizeRunResponse(
  responder: TurnResponder,
  session: MikanAgentSession,
  runState: RunnerSessionState,
  options?: FinalizeRunResponseOptions,
): Promise<void> {
  if (runState.stopReason === "error") {
    await finalizeErrorResponse(responder, runState, options);
    return;
  }

  const finalText = getFinalAssistantText(session);
  if (runState.finalResponseHandledByTool) {
    log.logInfo("Final response already handled by tool - skipping final replacement");
    return;
  }
  if (!finalText.trim()) return;
  await publishFinalResponse(responder, runState, finalText, options);
}

async function publishFinalResponse(
  responder: TurnResponder,
  runState: RunnerSessionState,
  finalText: string,
  options?: FinalizeRunResponseOptions,
): Promise<void> {
  try {
    const { text, suggestions } = splitSuggestions(finalText);
    const finalResponse = appendTriggerAttribution(
      text,
      runState.triggerAttribution,
      options?.triggerSessionLink,
    );
    const receipt = "_Text only · No tools called_\n\n";
    const response =
      options?.textOnly && receipt.length + finalResponse.length <= responseParts.slack.maxLength
        ? receipt + finalResponse
        : formatResponseWithToolProgress(finalResponse, runState);
    await responder.replaceResponse(response, {
      final: true,
      suggestions: suggestions.length > 0 ? suggestions : undefined,
    });
  } catch (err) {
    reportFinalResponseFailure(err, { finalTextLength: finalText.length }, options);
  }
}

function inputTokenCount(usage: Usage): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function recordUsageDistribution(
  scope: "agent.run" | "agent.llm",
  usage: Usage,
  attributes: ReturnType<typeof metricAttributes>,
): void {
  const options = { attributes };
  recordDistribution(`${scope}.tokens_in`, usage.input, options);
  recordDistribution(`${scope}.tokens_out`, usage.output, options);
  if (scope === "agent.run" || usage.cacheRead > 0)
    recordDistribution(`${scope}.cache_read`, usage.cacheRead, options);
  if (scope === "agent.run" || usage.cacheWrite > 0)
    recordDistribution(`${scope}.cache_write`, usage.cacheWrite, options);
  recordDistribution(
    scope === "agent.run" ? "agent.run.cost" : "agent.llm.cost_per_turn",
    usage.cost.total,
    options,
  );
}

interface ActivePresentation {
  runState: RunnerSessionState;
  responder: TurnResponder;
  queue: NonNullable<RunnerSessionState["queue"]>;
  logCtx: log.LogContext;
}

async function reportUsageSummary(
  session: MikanAgentSession,
  platform: MessagingInfo,
  { responder, queue, runState, logCtx }: ActivePresentation,
  wait: () => Promise<void>,
): Promise<void> {
  const { model } = session;
  const contextTokens = await session.sessionStore.getContextTokens();
  const contextWindow = model.contextWindow || 200000;

  const { usage: totalUsage } = session.getLastRunStats();
  const runMetricAttributes = metricAttributes({
    provider: model.provider,
    model: model.id,
    channel_id: logCtx.conversationId,
    session_id: logCtx.sessionId,
    stop_reason: runState.stopReason,
    llm_calls: runState.llmCallCount,
  });
  recordUsageDistribution("agent.run", totalUsage, runMetricAttributes);
  const contextUtilization =
    contextTokens === undefined ? undefined : contextTokens / contextWindow;
  if (contextUtilization !== undefined) {
    recordGauge("agent.context.utilization", contextUtilization, {
      unit: "ratio",
      attributes: runMetricAttributes,
    });
  }
  updateActiveSpanAttribution({
    "gen_ai.request.model": model.id,
    "gen_ai.response.model": runState.responseModel ?? model.id,
    "gen_ai.usage.input_tokens": inputTokenCount(totalUsage),
    "gen_ai.usage.input_tokens.cached": totalUsage.cacheRead,
    "gen_ai.usage.input_tokens.cache_write": totalUsage.cacheWrite,
    "gen_ai.usage.output_tokens": totalUsage.output,
    "gen_ai.usage.output_tokens.reasoning": totalUsage.reasoning ?? 0,
    "mikan.usage.cost_usd": totalUsage.cost.total,
    "mikan.llm.call_count": runState.llmCallCount,
    "mikan.tool.call_count": runState.toolCallCount,
    "mikan.tool.error_count": runState.toolErrorCount,
    "mikan.tool.input.characters": runState.toolInputCharacters,
    "mikan.tool.output.characters": runState.toolOutputCharacters,
    "mikan.output.message_count": runState.assistantMessageCount,
    "mikan.output.characters": runState.outputCharacters,
    "mikan.retry.count": runState.retryCount,
    "mikan.compaction.count": runState.compactionCount,
    "mikan.budget.exceeded": runState.budgetExceeded,
    "mikan.context.utilization": contextUtilization,
    "mikan.response.first_token_ms": runState.firstTokenLatencyMs,
  });

  const summary = log.logUsageSummary(logCtx, totalUsage, contextTokens, contextWindow);
  if (platform.diagnostics?.showUsageSummary === true && !runState.finalResponseHandledByTool) {
    queue.enqueue(() => responder.respondDiagnostic(summary, { style: "muted" }), "usage summary");
    await wait();
  }
}

function serializedLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

function toolCategory(name: string, roles: PlatformToolRoles): string {
  if (["read", "write", "edit", "bash"].includes(name)) return "sandbox";
  if (name.startsWith("mcp__")) return "mcp";
  if (name.startsWith("github_")) return "github";
  if (roles.platformTools.has(name)) return "platform";
  return "function";
}

interface RunObserverContext extends SessionEventHandlerParams, ActivePresentation {
  spans: RunOperationSpans;
  baseAttrs: { channel_id: string; session_id: string | undefined };
}

type ToolStartEvent = Extract<HarnessEvent, { type: "tool_execution_start" }>;

type ToolEndEvent = Extract<HarnessEvent, { type: "tool_execution_end" }>;

function runningTools(runState: RunnerSessionState): ToolTiming[] {
  const now = Date.now();
  return [...runState.pendingTools.values()].map((pending) => ({
    label: toolLabel(pending.args, pending.toolName),
    toolName: pending.toolName,
    durationMs: now - pending.startTime,
    isError: false,
  }));
}

function toolSpanAttributes(name: string, context: RunObserverContext) {
  return {
    "gen_ai.tool.name": name,
    "gen_ai.tool.type": "function",
    "mikan.tool.category": toolCategory(name, context.platformToolRoles),
  };
}

function observeToolStart(event: ToolStartEvent, context: RunObserverContext): void {
  const { runState, logCtx, baseAttrs } = context;
  runState.toolCallCount += 1;
  const inputCharacters = serializedLength(event.args);
  runState.toolInputCharacters += inputCharacters;
  runState.pendingTools.set(event.toolCallId, {
    toolName: event.toolName,
    args: event.args,
    startTime: Date.now(),
  });
  context.spans.tools.set(
    event.toolCallId,
    startOperationSpan(
      `execute_tool ${event.toolName}`,
      metricAttributes({
        "gen_ai.operation.name": "execute_tool",
        ...toolSpanAttributes(event.toolName, context),
        "mikan.tool.input.characters": inputCharacters,
        "openinference.span.kind": "TOOL",
        ...baseAttrs,
      }),
    ),
  );
  addLifecycleEvent("agent.tool.started", { tool: event.toolName, ...baseAttrs });
  log.logToolStart(logCtx, event.toolName);
}

function observeToolEnd(event: ToolEndEvent, context: RunObserverContext): void {
  const { runState, logCtx, baseAttrs } = context;
  const { toolName: tool, isError } = event;
  const outputCharacters = serializedLength(event.result);
  runState.toolOutputCharacters += outputCharacters;
  if (isError) runState.toolErrorCount += 1;
  const pending = runState.pendingTools.get(event.toolCallId);
  runState.pendingTools.delete(event.toolCallId);
  const durationMs = event.durationMs ?? (pending ? Date.now() - pending.startTime : 0);
  runState.completedTools.push({
    label: toolLabel(pending?.args, tool),
    toolName: tool,
    durationMs,
    isError,
  });
  context.spans.tools.get(event.toolCallId)?.end({
    attributes: metricAttributes({
      ...toolSpanAttributes(tool, context),
      "mikan.tool.output.characters": outputCharacters,
      "openinference.span.kind": "TOOL",
      duration_ms: durationMs,
      ...baseAttrs,
    }),
    error: isError ? operationError("ToolError") : undefined,
  });
  context.spans.tools.delete(event.toolCallId);
  recordCounter(
    "agent.tool.calls",
    1,
    metricAttributes({ tool, error: String(isError), ...baseAttrs }),
  );
  recordDistribution("agent.tool.duration", durationMs, {
    unit: "millisecond",
    attributes: metricAttributes({ tool, ...baseAttrs }),
  });
  addLifecycleEvent("agent.tool.completed", {
    tool,
    error: isError,
    duration_ms: durationMs,
    ...baseAttrs,
  });
  if (isError) {
    log.logToolError(logCtx, tool, durationMs);
    return;
  }
  log.logToolSuccess(logCtx, tool, durationMs);
  if (context.platformToolRoles.finalResponseTools.has(tool)) {
    runState.finalResponseHandledByTool = true;
  }
}

function observeMessageStart(context: RunObserverContext): void {
  context.runState.llmCallCount += 1;
  context.spans.llm.push({
    span: startOperationSpan(
      `chat ${context.model.id}`,
      metricAttributes({
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": context.model.provider,
        "gen_ai.request.model": context.model.id,
        "openinference.span.kind": "LLM",
        "llm.provider": context.model.provider,
        "llm.model_name": context.model.id,
        ...context.baseAttrs,
      }),
    ),
    startedAt: Date.now(),
  });
  addLifecycleEvent("agent.llm.call.started", {
    call_index: context.runState.llmCallCount,
    provider: context.model.provider,
    model: context.agentConfig.model,
    ...context.baseAttrs,
  });
  log.logResponseStart(context.logCtx);
}

function recordAssistantUsage(message: AssistantMessage, context: RunObserverContext): void {
  if (!message.usage) return;
  context.runState.responseModel = message.responseModel ?? message.model;

  const model = { provider: context.model.provider, model: context.agentConfig.model };
  const outcome = {
    stop_reason: message.stopReason,
    error: Boolean(message.errorMessage),
  };
  const attributes = metricAttributes({ ...model, ...context.baseAttrs, ...outcome });
  recordCounter("agent.llm.calls", 1, attributes);
  recordUsageDistribution("agent.llm", message.usage, attributes);
  addLifecycleEvent("agent.llm.call.completed", {
    call_index: context.runState.llmCallCount,
    ...model,
    ...outcome,
    input_tokens: message.usage.input,
    output_tokens: message.usage.output,
    cost_total_usd: message.usage.cost.total,
  });
}

function observeMessageEnd(message: AssistantMessage, context: RunObserverContext): void {
  context.runState.assistantMessageCount += 1;
  const outputCharacters = message.content.reduce(
    (total, part) => total + (part.type === "text" ? part.text.length : 0),
    0,
  );
  context.runState.outputCharacters += outputCharacters;
  if (message.stopReason) {
    context.runState.stopReason = message.stopReason;
    context.runState.errorMessage = message.errorMessage;
  }
  recordAssistantUsage(message, context);
  const llmEntry = context.spans.llm.shift();
  if (!llmEntry) return;
  const { usage } = message;
  const inputTokens = usage ? inputTokenCount(usage) : undefined;
  llmEntry.span.end({
    attributes: metricAttributes({
      "gen_ai.provider.name": context.model.provider,
      "gen_ai.request.model": context.model.id,
      "gen_ai.response.model": message.responseModel ?? message.model,
      "gen_ai.usage.input_tokens": inputTokens,
      "gen_ai.usage.output_tokens": usage?.output,
      "gen_ai.usage.input_tokens.cached": usage?.cacheRead,
      "gen_ai.usage.input_tokens.cache_write": usage?.cacheWrite,
      "gen_ai.usage.output_tokens.reasoning": usage?.reasoning,
      "mikan.usage.cost_usd": usage?.cost.total,
      "mikan.response.first_token_ms": llmEntry.firstTokenLatencyMs,
      "mikan.output.characters": outputCharacters,
      "openinference.span.kind": "LLM",
      "llm.provider": context.model.provider,
      "llm.model_name": context.model.id,
      "llm.token_count.prompt": inputTokens,
      "llm.token_count.completion": usage?.output,
      "llm.token_count.total":
        inputTokens !== undefined && usage ? inputTokens + usage.output : undefined,
      "llm.token_count.prompt_details.cache_read": usage?.cacheRead,
      "llm.token_count.prompt_details.cache_write": usage?.cacheWrite,
      stop_reason: message.stopReason,
      ...context.baseAttrs,
    }),
    error: message.errorMessage ? operationError("LLMError") : undefined,
  });
}

function observeHarnessEvent(event: HarnessEvent, context: RunObserverContext): void {
  const { runState, spans } = context;
  switch (event.type) {
    case "tool_execution_start":
      return observeToolStart(event, context);
    case "tool_execution_end":
      return observeToolEnd(event, context);
    case "message_start":
      if (event.message.role === "assistant") observeMessageStart(context);
      return;
    case "text_delta": {
      const entry = spans.llm[0];
      if (entry && entry.firstTokenLatencyMs === undefined) {
        entry.firstTokenLatencyMs = Date.now() - entry.startedAt;
        runState.firstTokenLatencyMs ??= entry.firstTokenLatencyMs;
      }
      return;
    }
    case "message_end":
      if (event.message.role === "assistant") observeMessageEnd(event.message, context);
      return;
    case "compaction_start":
      runState.compactionCount += 1;
      log.logInfo(`Auto-compaction started (reason: ${event.reason})`);
      return;
    case "compaction_end":
      if (event.aborted) log.logInfo("Auto-compaction aborted");
      else if (event.errorMessage) log.logWarning("Auto-compaction failed", event.errorMessage);
      else log.logInfo("Auto-compaction complete");
      return;
    case "auto_retry_start":
      runState.retryCount += 1;
      log.logWarning(`Retrying (${event.attempt}/${event.maxAttempts})`);
      return;
    case "budget_exceeded":
      runState.budgetExceeded = true;
      log.logWarning(
        "Run stopped by budget circuit breaker",
        `${event.reason} (tokens=${event.tokens}, cost=${event.costUsd.toFixed(2)}, calls=${event.llmCalls}, ${event.durationMs}ms)`,
      );
      return;
    default:
      event satisfies never;
  }
}

const WORK_ACKNOWLEDGEMENT_REACTION = "saluting_face";

function acknowledgeWorkOnce(runState: RunnerSessionState, responder: TurnResponder): void {
  if (runState.workAcknowledged || !responder.react) return;
  runState.workAcknowledged = true;
  responder.react(WORK_ACKNOWLEDGEMENT_REACTION).catch((error: unknown) => {
    log.logWarning("Could not acknowledge work with a reaction", errorMessage(error));
  });
}

function presentRunEvent(event: RunEvent, context: ActivePresentation): void {
  const { runState, responder, logCtx, queue } = context;
  const enqueueProgress = (errorContext: string) =>
    queue.enqueue(async () => {
      const { answerText, notice } = runState;
      const view = formatResponseWithToolProgress(
        responder.showsPartialAnswer ? answerText || notice : notice,
        runState,
      );
      if (view) await responder.replaceResponse(view, { final: false });
    }, errorContext);
  switch (event.type) {
    case "tool_started":
      if (event.toolName !== REACT_TOOL) acknowledgeWorkOnce(runState, responder);
      runState.answerStreamStarted = false;
      runState.toolProgress.set(event.toolCallId, {
        label: disclosePrivateReply(event.label, false),
        status: "running",
      });
      enqueueProgress("tool progress update");
      return;
    case "tool_ended": {
      const progress = runState.toolProgress.get(event.toolCallId);
      if (progress) progress.status = event.isError ? "error" : "done";
      enqueueProgress("tool progress update");
      return;
    }
    case "assistant_delta":
      if (!responder.showsPartialAnswer) return;
      runState.answerText = runState.answerStreamStarted
        ? runState.answerText + event.delta
        : event.delta;
      runState.answerStreamStarted = true;
      runState.notice = "";
      enqueueProgress("response delta");
      return;
    case "assistant_message":
      for (const thinking of event.thinking) {
        log.logThinking(logCtx, thinking.length);
        queue.enqueue(
          () =>
            responder.displayThinking
              ? responder.displayThinking(thinking)
              : responder.respondDiagnostic(`_${thinking}_`),
          "thinking diagnostic",
        );
      }
      if (event.text.trim() && !event.callsTools && !runState.finalResponseHandledByTool)
        log.logResponse(logCtx, event.text.length);
      return;
    case "compaction_started":
      runState.notice = "_Compacting context..._";
      enqueueProgress("compaction start");
      return;
    case "retry_started":
      runState.notice = `_Retrying (${event.attempt}/${event.maxAttempts})..._`;
      enqueueProgress("retry");
      return;
    case "budget_exceeded": {
      const text = formatBudgetStop({
        ...event,
        completed: runState.completedTools,
        running: runningTools(runState),
      });
      queue.enqueue(() => responder.respondDiagnostic(text, { style: "error" }), "budget exceeded");
      return;
    }
    case "run_started":
    case "run_ended":
      return;
    default:
      event satisfies never;
  }
}

export function attachSessionEventHandlers(params: SessionEventHandlerParams): void {
  const { session, runState } = params;
  session.subscribe((event) => {
    const spans = operationSpans.get(runState);
    const { responder, logCtx, queue } = runState;
    if (!spans || !responder || !logCtx || !queue) return;
    const context = {
      ...params,
      spans,
      responder,
      logCtx,
      queue,
      baseAttrs: { channel_id: logCtx.conversationId, session_id: logCtx.sessionId },
    };
    observeHarnessEvent(event, context);
    const runEvent = toRunEvent(event);
    if (!runEvent) return;
    runState.publishRunEvent?.(runEvent);
    presentRunEvent(runEvent, context);
  });
}
