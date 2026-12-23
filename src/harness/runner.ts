import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { Office } from "../office/types.js";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { MikanModels } from "./models.js";
import { SessionStore } from "../sessions/session-store.js";
import { MikanAgentSession, DEFAULT_EVENT_BUDGET } from "./session.js";
import { createMikanTools, platformToolBindings } from "./tools/index.js";
import { createHistoryTool } from "./tools/history.js";
import { withSecretRedaction } from "./tools/secret-redaction.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ConversationMessage, MessagingInfo } from "../runtime/types.js";
import type {
  RunnerExecutionContext,
  PlatformToolRoles,
  PreparedRunContext,
  RunPresentation,
  RunEventListener,
  PiTurnExecution,
  RunnerSessionState,
  MikanToolContext,
} from "./types.js";
import type { TurnResponder, CreateRunnerOptions, PiAgentWrapper } from "./types.js";
import { createHash } from "node:crypto";
import { loadSkillPatterns, resolveConversationSettings } from "../settings/index.js";
import { eventRunName, isEventRunId } from "../events/index.js";
import { addLifecycleEvent, updateActiveSpanAttribution } from "../observability/index.js";
import { conversationIdOf, isThreadSessionKey } from "../sessions/session-key.js";
import type { PlatformToolPack } from "./tools/types.js";
import { loadMikanSkills } from "./skills.js";
import {
  buildPromptPayload,
  buildSystemPrompt,
  buildTurnInstructions,
  listScratchFolders,
  getMemory,
  resolveTriggerAttribution,
} from "./prompt.js";
import {
  attachSessionEventHandlers,
  activateRunPresentation,
  createRunState,
  finalizeRunResponse,
  reportUsageSummary,
} from "./presenter.js";

import * as log from "../log.js";

interface PrepareRunParams {
  message: ConversationMessage;
  responder: TurnResponder;
  platform: MessagingInfo;
  office: Office;
  execution: RunnerExecutionContext;
  session: MikanAgentSession;
  bindTools: ReturnType<typeof createMikanTools>["bindRun"];
}

interface RunPromptContext {
  pathContext: { runtimeWorkspaceRoot: string };
  personalWorkspace?: string;
  memory: string;
  systemPrompt: string;
  triggerAttribution: string | undefined;
}

async function preparePromptContext(params: PrepareRunParams): Promise<RunPromptContext> {
  const { message, platform, office, execution, session } = params;
  const conversationId = office.address.conversationId;
  const decision = await execution.resolveForRun(message.projection);
  const { pathContext, projection } = decision;
  const { personalWorkspace } = projection;
  if (personalWorkspace && message.attachments?.length)
    throw Error("Conversation attachments are not mounted on the personal computer");
  if (!personalWorkspace) await mkdir(join(office.dir, "scratch"), { recursive: true });
  const memory = personalWorkspace ? "" : getMemory(office);
  const conversationSkillLoad = personalWorkspace
    ? undefined
    : loadMikanSkills(office, pathContext.runtimeWorkspaceRoot, loadSkillPatterns(office));
  const triggerAttribution = resolveTriggerAttribution(message);
  const systemPrompt = buildSystemPrompt({
    workspacePath: pathContext.runtimeWorkspaceRoot,
    office,
    memory,
    platform,
    skills: conversationSkillLoad?.skills ?? [],
    projection,
    skippedSkillLinks: conversationSkillLoad?.skippedSkillLinks,
    scratch: personalWorkspace ? { folders: [], omitted: 0 } : listScratchFolders(office),
  });
  session.setSystemPrompt(systemPrompt);
  const promptHash = createHash("sha256").update(systemPrompt).digest("hex").slice(0, 8);
  log.logInfo(
    `[${conversationId}] System prompt (base): ${systemPrompt.length} chars, sha ${promptHash}`,
  );
  return { pathContext, personalWorkspace, memory, systemPrompt, triggerAttribution };
}

async function prepareRunContext(params: PrepareRunParams): Promise<PreparedRunContext> {
  const { message, platform } = params;
  const sessionConversation = conversationIdOf(message.sessionKey);
  const { pathContext, personalWorkspace, memory, systemPrompt, triggerAttribution } =
    await preparePromptContext(params);
  params.bindTools({
    message,
    responder: params.responder,
    platformName: platform.name,
    runtimeWorkspaceRoot: pathContext.runtimeWorkspaceRoot,
    personalWorkspace,
  });

  log.logInfo(
    `Context sizes - system: ${systemPrompt.length} chars, memory: ${memory.length} chars`,
  );
  log.logInfo(`Channels: ${platform.channels.length}, Users: ${platform.users.length}`);

  const { userMessage, imageAttachments } = await buildPromptPayload(message);
  const turnInstructions = buildTurnInstructions(eventRunName(message.id));
  const finalUserMessage = turnInstructions ? `${turnInstructions}\n\n${userMessage}` : userMessage;
  return {
    sessionConversation,
    userMessage: finalUserMessage,
    imageAttachments,
    triggerAttribution,
  };
}

async function rollbackRunnerResource(label: string, cleanup: () => Promise<void>): Promise<void> {
  try {
    await cleanup();
  } catch (error) {
    log.logWarning(`Runner rollback failed to ${label}`, String(error));
  }
}

async function openRunnerSessionManager(params: {
  office: Office;
  sessionKey: string;
  threadSessionName?: string;
}) {
  const { office, sessionKey, threadSessionName } = params;
  const sessionManager = await SessionStore.open(office, sessionKey);
  try {
    if (
      isThreadSessionKey(sessionKey) &&
      threadSessionName &&
      (await sessionManager.getSessionName()) !== threadSessionName
    ) {
      await sessionManager.setSessionName(threadSessionName);
    }
    return sessionManager;
  } catch (error) {
    await rollbackRunnerResource("close the session writer", () => sessionManager.close());
    throw error;
  }
}

async function createRunnerAgentSession(params: {
  model: Model<Api>;
  agentConfig: ReturnType<typeof resolveConversationSettings>;
  tools: ReturnType<typeof createMikanTools>["tools"];
  toolContext: MikanToolContext;
  sessionManager: SessionStore;
  modelRegistry: MikanModels;
  signal?: AbortSignal;
}) {
  const { model, agentConfig, tools, toolContext, sessionManager, modelRegistry, signal } = params;
  const mcpTools = await sessionManager.connectMcp(agentConfig.mcpServers ?? {}, signal);
  const session = new MikanAgentSession({
    model,
    thinkingLevel: agentConfig.thinkingLevel,
    tools: [],
    toolContext,
    models: modelRegistry,
    sessionStore: sessionManager,
  });
  return { session, registrations: [...tools, ...mcpTools.map(withSecretRedaction)] };
}

interface PreparedTurnParams {
  boundTools: readonly ToolRegistration[];
  signal: AbortSignal;
  emit: RunEventListener;
  dispatch: (prepared: PiTurnExecution) => Promise<void>;
  prepared: PreparedRunContext;
  presentation: RunPresentation;
  message: ConversationMessage;
  responder: TurnResponder;
  platform: MessagingInfo;
  runState: RunnerSessionState;
  session: MikanAgentSession;
  model: Model<Api>;
  agentConfig: ReturnType<typeof resolveConversationSettings>;
  sessionUuid: string;
}

interface AcceptedPiSubmission {
  turn: PiTurnExecution["turn"];
  boundTools: PiTurnExecution["boundTools"];
  emit: RunEventListener;
  signal: AbortSignal;
  dispatch: (prepared: PiTurnExecution) => Promise<void>;
  submit: (input: PiTurnExecution["turn"], tools: PiTurnExecution["boundTools"]) => Promise<void>;
  publish(listener: RunEventListener | undefined): void;
}
async function executeAcceptedSubmission(binding: AcceptedPiSubmission) {
  const { turn, boundTools, emit, signal } = binding;
  let open = true;
  let submitted: Promise<void> | undefined;
  const execute: PiTurnExecution["execute"] = async (input, tools, publish, abortSignal) => {
    if (
      !open ||
      abortSignal !== signal ||
      signal.aborted ||
      publish !== emit ||
      input !== turn ||
      tools !== boundTools
    )
      throw new Error("Unbound or retired Pi execution");
    open = false;
    binding.publish(publish);
    submitted = binding.submit(input, tools);
    try {
      await submitted;
    } finally {
      binding.publish(undefined);
    }
  };
  try {
    await binding.dispatch(Object.freeze({ turn, boundTools, execute }));
    if (!submitted) throw new Error("Prepared Pi turn was not submitted");
  } finally {
    open = false;
    await submitted;
  }
}

function dispatchPreparedTurn(params: PreparedTurnParams) {
  const { session, message, prepared, boundTools, signal, emit, dispatch, runState } = params;
  const taskFence = message.taskFence,
    transcriptPin = message.transcriptPin,
    requestId = message.requestId,
    budget = isEventRunId(message.id) ? DEFAULT_EVENT_BUDGET : undefined;
  const submit: AcceptedPiSubmission["submit"] =
    taskFence?.resume || transcriptPin !== undefined
      ? (_input, tools) => session.continueInterrupted({ tools, taskFence, transcriptPin })
      : (input, tools) =>
          session.prompt(input.text, {
            tools,
            images: input.images.length ? [...input.images] : undefined,
            budget,
            requestId,
            taskFence,
          });
  const images = Object.freeze(
    prepared.imageAttachments.map((image) => Object.freeze({ ...image })),
  );
  return executeAcceptedSubmission({
    turn: Object.freeze({ text: prepared.userMessage, images }),
    boundTools,
    signal,
    emit,
    dispatch,
    submit,
    publish(listener) {
      runState.publishRunEvent = listener;
    },
  });
}

async function runPreparedTurn(params: PreparedTurnParams): Promise<{
  stopReason: string;
  errorMessage?: string;
}> {
  const {
    prepared,
    presentation,
    message,
    responder,
    platform,
    runState,
    session,
    model,
    agentConfig,
    sessionUuid,
  } = params;
  if (runState.logCtx) {
    log.logAgentRunStart(runState.logCtx, model.provider, model.id, model.name);
  }

  updateActiveSpanAttribution({
    provider: model.provider,
    model: model.id,
    channel_id: prepared.sessionConversation,
    session_id: sessionUuid,
    "mikan.input.message_count": 1,
    "mikan.input.characters": prepared.userMessage.length,
    "mikan.input.attachment_count": message.attachments?.length ?? 0,
    "mikan.input.image_count": prepared.imageAttachments.length,
    "mikan.input.has_text": prepared.userMessage.length > 0,
  });
  addLifecycleEvent("agent.prompt.sent", {
    provider: model.provider,
    model: agentConfig.model,
    channel_id: prepared.sessionConversation,
    session_id: sessionUuid,
    attachment_count: message.attachments?.length ?? 0,
    image_attachment_count: prepared.imageAttachments.length,
  });

  if (message.turnEntry) {
    await session.sessionStore.appendCustomEntry(message.turnEntry.type, message.turnEntry.data);
  }
  if (params.signal?.aborted) return { stopReason: "aborted" };
  await dispatchPreparedTurn(params);
  await presentation.wait();
  if (session.getLastRunStats().status === "aborted") runState.stopReason = "aborted";

  await finalizeRunResponse(responder, session, runState, {
    triggerSessionLink: isEventRunId(message.id) ? responder.eventSessionLink?.() : undefined,
    platform: platform.name,
    model,
    sessionConversation: prepared.sessionConversation,
    sessionUuid,
  });
  await reportUsageSummary({
    session,
    runState,
    responder,
    platform,
    model,
    sessionConversation: prepared.sessionConversation,
    sessionUuid,
    waitForQueue: presentation.wait,
  });
  return {
    stopReason: runState.stopReason,
    errorMessage: runState.errorMessage,
  };
}

type MikanToolBindings = ReturnType<typeof createMikanTools>;

interface RunnerInterfaceParams {
  registrations: readonly ToolRegistration[];
  sessionKey: string;
  office: Office;
  sessionUuid: string;
  runState: RunnerSessionState;
  execution: RunnerExecutionContext;
  session: MikanAgentSession;
  model: Model<Api>;
  agentConfig: ReturnType<typeof resolveConversationSettings>;
  sessionManager: SessionStore;
  toolBindings: MikanToolBindings;
}

async function publishRunLifecycle<T>(
  publish: RunEventListener | undefined,
  message: ConversationMessage,
  run: () => Promise<T>,
): Promise<T> {
  publish?.({
    type: "run_started",
    userName: message.userName ?? message.userId,
    text: message.text,
  });
  try {
    return await run();
  } finally {
    publish?.({ type: "run_ended" });
  }
}

function freezeToolMetadata<T extends object>(value: T): T {
  Object.freeze(value);
  for (const child of Object.values(value))
    if (child && typeof child === "object" && !Object.isFrozen(child)) freezeToolMetadata(child);
  return value;
}

function bindSubmissionTools(registrations: readonly ToolRegistration[], current: () => boolean) {
  return Object.freeze(
    registrations.map((tool) => {
      const { execute, prepareArguments, cancel, ...metadata } = tool;
      return Object.freeze({
        ...freezeToolMetadata(structuredClone(metadata)),
        prepareArguments,
        cancel,
        execute: async (...args: Parameters<typeof execute>) => {
          if (!current()) throw new Error("Turn tool registration retired");
          return execute.apply(tool, args);
        },
      });
    }),
  );
}

function historyWriter(store: SessionStore) {
  return Object.freeze({
    getEntries: store.getEntries.bind(store),
    appendEntries: store.appendEntries.bind(store),
  });
}
function createRunnerInterface(params: RunnerInterfaceParams): PiAgentWrapper {
  const {
    office,
    sessionUuid,

    runState,
    execution,
    session,
    model,
    agentConfig,
    sessionManager,
    toolBindings,
  } = params;
  const writer = historyWriter(sessionManager);
  const abort = () => session.abort();
  let active = false;
  return {
    captureSessionViewer: () => sessionManager.captureSessionViewer(),
    compact: (instructions) => session.compact(instructions),
    syncChatHistory: (apply) => apply(writer),

    async run(message, responder, platform, { emit: publishRunEvent, dispatch }, signal) {
      if (
        message.sessionKey !== params.sessionKey ||
        message.address.platform !== office.address.platform ||
        message.address.conversationId !== office.address.conversationId
      )
        throw new Error("Turn does not match session binding");
      if (active) throw new Error("Session already executing a turn");
      if (signal?.aborted) return { stopReason: "aborted" };
      active = true;
      signal?.addEventListener("abort", abort, { once: true });
      try {
        let presentation: RunPresentation | undefined;
        let live = true;
        return await publishRunLifecycle(publishRunEvent, message, async () => {
          try {
            const prepared = await prepareRunContext({
              message,
              responder,
              platform,
              office,
              execution,
              session,
              bindTools: toolBindings.bindRun,
            });
            if (signal?.aborted) return { stopReason: "aborted" };
            presentation = activateRunPresentation(runState, {
              responder,
              sessionConversation: prepared.sessionConversation,
              userName: message.userName,
              sessionUuid,
              triggerAttribution: prepared.triggerAttribution,
              publishRunEvent: undefined,
            });
            const registrations = message.taskFence
              ? params.registrations
              : [...params.registrations, ...(message.publicJob ? [message.publicJob] : [])];
            const history = withSecretRedaction(
              createHistoryTool({ office, sessionKey: params.sessionKey, chat: message.chat }),
            );
            const boundTools = bindSubmissionTools(
              [...registrations, history],
              () => live && !signal?.aborted,
            );
            return await runPreparedTurn({
              boundTools,
              signal,
              dispatch,
              emit: publishRunEvent,
              prepared,
              presentation,
              message,
              responder,
              platform,
              runState,
              session,
              model,
              agentConfig,
              sessionUuid,
            });
          } finally {
            live = false;
            presentation?.dispose();
            execution.endRun();
          }
        });
      } finally {
        active = false;
        signal?.removeEventListener("abort", abort);
      }
    },

    async dispose(): Promise<void> {
      await sessionManager.close();
    },
  };
}

async function finishRunnerCreation(params: {
  options: CreateRunnerOptions;
  execution: RunnerExecutionContext;
  model: Model<Api>;
  modelRegistry: MikanModels;
  agentConfig: ReturnType<typeof resolveConversationSettings>;
  sessionManager: SessionStore;
  toolBindings: MikanToolBindings;
  platformToolRoles: PlatformToolRoles;
  toolContext: MikanToolContext;
}): Promise<PiAgentWrapper> {
  const {
    options,

    execution,
    model,
    modelRegistry,
    agentConfig,
    sessionManager,
    toolBindings,
    platformToolRoles,
    toolContext,
  } = params;
  const { sessionKey, office } = options;
  try {
    const sessionUuid = sessionManager.getSessionId();
    const { session, registrations } = await createRunnerAgentSession({
      model,
      agentConfig,
      tools: toolBindings.tools,
      toolContext,
      sessionManager,
      modelRegistry,
      signal: options.signal,
    });
    options.signal?.throwIfAborted();
    toolContext.subagents = session.subagentHost();

    const runState = createRunState();
    attachSessionEventHandlers({ session, runState, model, agentConfig, platformToolRoles });

    return createRunnerInterface({
      registrations,
      sessionKey,
      office,
      sessionUuid,

      runState,
      execution,
      session,
      model,
      agentConfig,
      sessionManager,
      toolBindings,
    });
  } catch (error) {
    await rollbackRunnerResource("close the session writer", () => sessionManager.close());
    throw error;
  }
}

export async function createRunner(options: CreateRunnerOptions): Promise<PiAgentWrapper> {
  options.signal?.throwIfAborted();
  const {
    sessionKey,
    office,
    trustModel,
    threadSessionName,
    execution,
    platformToolPackFactories,
  } = options;
  const resolvedAgentConfig = resolveConversationSettings(office);
  const agentConfig = {
    ...resolvedAgentConfig,
    mcpServers: trustModel === "open-trigger" ? {} : (resolvedAgentConfig.mcpServers ?? {}),
  };

  const toolContext: MikanToolContext = { env: execution.env };

  const modelRegistry = options.models;
  if (modelRegistry.getError()) {
    log.logWarning("models.json load error", modelRegistry.getError()!);
  }
  const model = modelRegistry.resolve(agentConfig.provider, agentConfig.model);

  const platform = platformToolBindings(platformToolPackFactories);
  const toolBindings = createMikanTools(
    toolContext,
    options.eventTool,
    { resourceController: execution.resources },
    platform,
    {
      model,
      getApiKey: () => modelRegistry.getApiKeyForProvider(model.provider),
      outputDir: office.dir,
    },
  );

  const sessionManager = await openRunnerSessionManager({
    office,
    sessionKey,
    threadSessionName,
  });
  return finishRunnerCreation({
    options,

    execution,
    model,
    modelRegistry,
    agentConfig,
    sessionManager,
    toolBindings,
    platformToolRoles: collectPlatformToolRoles(platform.packs),
    toolContext,
  });
}

function collectPlatformToolRoles(packs: readonly PlatformToolPack[]): PlatformToolRoles {
  return {
    platformTools: new Set(packs.flatMap((pack) => pack.tools.map((tool) => tool.name))),
    finalResponseTools: new Set(packs.flatMap((pack) => pack.finalResponseTools ?? [])),
  };
}
