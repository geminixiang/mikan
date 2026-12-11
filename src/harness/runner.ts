import type { Office, Workspace } from "../office/types.js";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { MikanModels } from "./models.js";
import { SessionStore } from "../sessions/session-store.js";
import { RUN_CAUSE_CUSTOM_TYPE, type ThreadRootMessage } from "../runtime/types.js";
import { MikanAgentSession, DEFAULT_EVENT_BUDGET } from "./session.js";
import { createMikanTools } from "./tools/index.js";
import { readRuntimeFile } from "./tools/attach.js";
import { createHistoryTool } from "./tools/history.js";
import { withSecretRedaction } from "./tools/secret-redaction.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  ConversationMessage,
  ConversationResponder,
  MessagingInfo,
} from "../runtime/types.js";
import type { PlatformName } from "../office/types.js";
import { ActorExecutionResolver } from "./execution-resolver.js";
import type { DockerContainerManager } from "../sandbox/provisioner.js";
import type { RuntimePathContext } from "../sandbox/types.js";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { VaultManager } from "../vault/types.js";
import type {
  RunnerExecutionContext,
  PlatformToolRoles,
  PreparedRunContext,
  RunPresentation,
  RunEventListener,
  RunnerSessionState,
  MikanToolContext,
} from "./types.js";
import type { CreateRunnerOptions, PiAgentWrapper } from "./types.js";
import { createHash } from "node:crypto";
import { loadSkillPatterns, resolveConversationSettings } from "../settings/index.js";
import { ensureDefaultOpenConnector } from "./open-connector.js";
import { OfficeEventStore, eventRunName, isEventRunId } from "../events/index.js";
import { addLifecycleEvent, updateActiveSpanAttribution } from "../observability/index.js";
import type { ChatHistorySync } from "../sessions/chat-history-sync.js";
import { conversationIdOf, isThreadSessionKey } from "../sessions/session-key.js";
import type { PlatformToolPack } from "./tools/types.js";
import { isContinuedRunId } from "./continued-run.js";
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
import { errorMessage } from "../unknown-values.js";

function noRelease(): void {}

function createRunnerExecutionContext(
  vaultManager: VaultManager,
  provisioner: DockerContainerManager | undefined,
  workspace: Workspace,
): RunnerExecutionContext {
  const resolver = new ActorExecutionResolver(vaultManager, provisioner, workspace);
  let env: ExecutionEnv | undefined;
  let jobEnv: (() => ExecutionEnv) | undefined;
  let release = noRelease;
  return {
    env: () => env,
    jobEnv: () => jobEnv?.(),
    async resolveForRun(context) {
      release();
      const decision = await resolver.resolve(context);
      env = decision.env;
      jobEnv = decision.jobEnv;
      release = decision.release;
      return {
        pathContext: decision.pathContext,
        projection: decision.projection,
        selectedCredentials: decision.selectedCredentials,
      };
    },
    endRun: () => release(),
  };
}

const THREAD_SESSION_NAME_MAX_CHARS = 80;

function buildThreadSessionName(message: ThreadRootMessage | null): string | undefined {
  const firstLine = message?.text
    ?.split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return undefined;
  const chars = Array.from(firstLine);
  const title =
    chars.length > THREAD_SESSION_NAME_MAX_CHARS
      ? `${chars.slice(0, THREAD_SESSION_NAME_MAX_CHARS).join("")}…`
      : firstLine;
  const userLabel = message?.userName || message?.user || "unknown";
  return `[${userLabel}]: ${title}`;
}

async function ensureDefaultMcpServers(options: {
  office: Office;
  trustModel: CreateRunnerOptions["trustModel"];
  connectorScope?: string;
  openConnector?: CreateRunnerOptions["openConnector"];
  signal?: AbortSignal;
}): Promise<void> {
  if (options.trustModel === "open-trigger") return;
  try {
    await ensureDefaultOpenConnector({
      office: options.office,
      connectorScope: options.connectorScope,
      defaultServer: options.openConnector,
      signal: options.signal,
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    log.logWarning(
      `[${options.office.address.conversationId}] OpenConnector default provisioning failed`,
      errorMessage(error),
    );
  }
}

interface PrepareRunParams {
  message: ConversationMessage;
  responder: ConversationResponder;
  platform: MessagingInfo;
  office: Office;
  execution: RunnerExecutionContext;
  session: MikanAgentSession;
  bindTools: ReturnType<typeof createMikanTools>["bindRun"];
}

interface RunPromptContext {
  pathContext: RuntimePathContext;
  memory: string;
  systemPrompt: string;
  triggerAttribution: string | undefined;
}

async function preparePromptContext(params: PrepareRunParams): Promise<RunPromptContext> {
  const { message, platform, office, execution, session } = params;
  const conversationId = office.address.conversationId;
  const decision = await execution.resolveForRun({
    address: message.address,
    userId: message.userId,
    trustModel: platform.trustModel,
    senderDirectConversationId: message.senderDirectConversationId,
  });
  const { pathContext, projection } = decision;
  const memory = getMemory(projection);
  const conversationSkillLoad = loadMikanSkills(
    office,
    pathContext.runtimeWorkspaceRoot,
    projection,
    loadSkillPatterns(office),
  );
  const triggerAttribution = resolveTriggerAttribution(message);
  const systemPrompt = buildSystemPrompt({
    workspacePath: pathContext.runtimeWorkspaceRoot,
    office,
    memory,
    platform,
    skills: conversationSkillLoad.skills,
    projection,
    skippedSkillLinks: conversationSkillLoad.skippedSkillLinks,
    scratch: listScratchFolders(office),
    credentials: { selected: decision.selectedCredentials, authority: message.authority },
  });
  session.setSystemPrompt(systemPrompt);
  const promptHash = createHash("sha256").update(systemPrompt).digest("hex").slice(0, 8);
  log.logInfo(
    `[${conversationId}] System prompt (base): ${systemPrompt.length} chars, sha ${promptHash}`,
  );
  return { pathContext, memory, systemPrompt, triggerAttribution };
}

async function prepareRunContext(params: PrepareRunParams): Promise<PreparedRunContext> {
  const { message, platform, office, execution } = params;
  const sessionConversation = conversationIdOf(message.sessionKey);
  await mkdir(join(office.dir, "scratch"), { recursive: true });
  const { pathContext, memory, systemPrompt, triggerAttribution } =
    await preparePromptContext(params);
  params.bindTools({
    message,
    responder: params.responder,
    platformName: platform.name,
    runtimeWorkspaceRoot: pathContext.runtimeWorkspaceRoot,
  });

  log.logInfo(
    `Context sizes - system: ${systemPrompt.length} chars, memory: ${memory.length} chars`,
  );
  log.logInfo(`Channels: ${platform.channels.length}, Users: ${platform.users.length}`);

  const { userMessage, imageAttachments } = await buildPromptPayload(
    message,
    pathContext.runtimeWorkspaceRoot,
    pathContext,
    async (runtimePath) =>
      Buffer.from(await readRuntimeFile(execution.env(), runtimePath)).toString("base64"),
  );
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
  threadRootMessage: ThreadRootMessage | null;
}) {
  const { office, sessionKey, threadRootMessage } = params;
  const sessionManager = await SessionStore.open(office, sessionKey);
  try {
    const threadSessionName = buildThreadSessionName(threadRootMessage);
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
  return new MikanAgentSession({
    model,
    thinkingLevel: agentConfig.thinkingLevel,
    tools: [...tools, ...mcpTools.map(withSecretRedaction)],
    toolContext,
    models: modelRegistry,
    sessionStore: sessionManager,
  });
}

interface PreparedTurnParams {
  prepared: PreparedRunContext;
  presentation: RunPresentation;
  message: ConversationMessage;
  responder: ConversationResponder;
  platform: MessagingInfo;
  runState: RunnerSessionState;
  session: MikanAgentSession;
  model: Model<Api>;
  agentConfig: ReturnType<typeof resolveConversationSettings>;
  sessionUuid: string;
  conversationId: string;
  office: Office;
  sessionView: CreateRunnerOptions["sessionView"];
}

async function driveSession(
  session: MikanAgentSession,
  message: ConversationMessage,
  prepared: PreparedRunContext,
): Promise<void> {
  if (isContinuedRunId(message.id)) {
    await session.continueInterrupted();
    return;
  }
  await session.prompt(prepared.userMessage, {
    images: prepared.imageAttachments.length > 0 ? prepared.imageAttachments : undefined,
    budget: isEventRunId(message.id) ? DEFAULT_EVENT_BUDGET : undefined,
    requestId: message.requestId,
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
    conversationId,
    office,
    sessionView,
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

  await session.sessionStore.appendCustomEntry(RUN_CAUSE_CUSTOM_TYPE, {
    messageId: message.id,
    userId: message.userId,
    authority: message.authority,
  });
  await driveSession(session, message, prepared);
  await presentation.wait();
  if (session.getLastRunStats().status === "aborted") runState.stopReason = "aborted";

  const sessionViewTokenStore = sessionView?.tokenStore;
  const sessionViewPortalBaseUrl = sessionView?.portalBaseUrl;
  let sessionViewLink: string | undefined;
  const createSessionViewLink =
    sessionViewTokenStore && sessionViewPortalBaseUrl
      ? () => {
          if (!sessionViewLink) {
            const token = sessionViewTokenStore.create({
              platform: platform.name as PlatformName,
              platformUserId: message.userId,
              conversationId,
              sessionKey: message.sessionKey,
              office,
              platformUserName: message.userName,
            });
            sessionViewLink = `${sessionViewPortalBaseUrl}/session?token=${token.token}`;
          }
          return sessionViewLink;
        }
      : undefined;

  await finalizeRunResponse(responder, session, runState, {
    triggerSessionLink: isEventRunId(message.id) ? createSessionViewLink?.() : undefined,
    createOverflowLink: createSessionViewLink,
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
  conversationId: string;
  sessionKey: string;
  office: Office;
  sessionUuid: string;
  sessionView: CreateRunnerOptions["sessionView"];
  runEvents: CreateRunnerOptions["runEvents"];
  runState: RunnerSessionState;
  execution: RunnerExecutionContext;
  session: MikanAgentSession;
  model: Model<Api>;
  agentConfig: ReturnType<typeof resolveConversationSettings>;
  sessionManager: SessionStore;
  chatSessionManager: ChatHistorySync;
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

function createRunnerInterface(params: RunnerInterfaceParams): PiAgentWrapper {
  const {
    conversationId,
    sessionKey,
    office,
    sessionUuid,
    sessionView,
    runEvents,
    runState,
    execution,
    session,
    model,
    agentConfig,
    sessionManager,
    chatSessionManager,
    toolBindings,
  } = params;
  const publishRunEvent: RunEventListener | undefined = runEvents
    ? (event) => runEvents.publish(office.address, sessionKey, event)
    : undefined;
  let stopped = false;
  return {
    compact: (instructions) => session.compact(instructions),
    async syncChatHistory(currentMessageId?: string): Promise<void> {
      await chatSessionManager.syncSessionManager({
        office,
        sessionKey,
        sessionManager,
        currentMessageId,
      });
    },

    async run(message, responder, platform) {
      stopped = false;
      let presentation: RunPresentation | undefined;
      return publishRunLifecycle(publishRunEvent, message, async () => {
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
          if (stopped) return { stopReason: "aborted" };
          presentation = activateRunPresentation(runState, {
            responder,
            sessionConversation: prepared.sessionConversation,
            userName: message.userName,
            sessionUuid,
            triggerAttribution: prepared.triggerAttribution,
            publishRunEvent,
          });
          return await runPreparedTurn({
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
            conversationId,
            office,
            sessionView,
          });
        } finally {
          presentation?.dispose();
          execution.endRun();
        }
      });
    },

    abort(): void {
      stopped = true;
      session.abort();
    },

    async dispose(): Promise<void> {
      await sessionManager.close();
    },
  };
}

async function finishRunnerCreation(params: {
  options: CreateRunnerOptions;
  conversationId: string;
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
    conversationId,
    execution,
    model,
    modelRegistry,
    agentConfig,
    sessionManager,
    toolBindings,
    platformToolRoles,
    toolContext,
  } = params;
  const { sessionKey, office, sessionView, chatHistory, runEvents } = options;
  try {
    const sessionUuid = sessionManager.getSessionId();
    const session = await createRunnerAgentSession({
      model,
      agentConfig,
      tools: [
        ...toolBindings.tools,
        withSecretRedaction(createHistoryTool({ office, sessionKey })),
      ],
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
      conversationId,
      sessionKey,
      office,
      sessionUuid,
      sessionView,
      runEvents,
      runState,
      execution,
      session,
      model,
      agentConfig,
      sessionManager,
      chatSessionManager: chatHistory,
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
    sessionScope,
    vaultManager,
    provisioner,
    resourceController,
    platformToolPackFactories,
  } = options;
  const conversationId = office.address.conversationId;
  await ensureDefaultMcpServers({
    office,
    trustModel,
    connectorScope: options.connectorScope,
    openConnector: options.openConnector,
    signal: options.signal,
  });
  options.signal?.throwIfAborted();
  const resolvedAgentConfig = resolveConversationSettings(office);
  const agentConfig = {
    ...resolvedAgentConfig,
    mcpServers: trustModel === "open-trigger" ? {} : (resolvedAgentConfig.mcpServers ?? {}),
  };

  const execution =
    options.execution ?? createRunnerExecutionContext(vaultManager, provisioner, office.workspace);
  const toolContext: MikanToolContext = { env: execution.env, jobEnv: execution.jobEnv };

  const modelRegistry = options.models;
  if (modelRegistry.getError()) {
    log.logWarning("models.json load error", modelRegistry.getError()!);
  }
  const model = modelRegistry.resolve(agentConfig.provider, agentConfig.model);

  const platformToolPacks = (platformToolPackFactories ?? []).map((createPack) => createPack());
  const toolBindings = createMikanTools(
    toolContext,
    new OfficeEventStore(office, options.eventScheduler),
    { resourceController: resourceController ?? provisioner },
    platformToolPacks,
    {
      model,
      getApiKey: () => modelRegistry.getApiKeyForProvider(model.provider),
      outputDir: office.dir,
    },
    options.backgroundJobs ? { sink: options.backgroundJobs, office } : undefined,
  );

  const { threadRootMessage } = sessionScope;
  const sessionManager = await openRunnerSessionManager({
    office,
    sessionKey,
    threadRootMessage,
  });
  return finishRunnerCreation({
    options,
    conversationId,
    execution,
    model,
    modelRegistry,
    agentConfig,
    sessionManager,
    toolBindings,
    platformToolRoles: collectPlatformToolRoles(platformToolPacks),
    toolContext,
  });
}

function collectPlatformToolRoles(packs: readonly PlatformToolPack[]): PlatformToolRoles {
  return {
    platformTools: new Set(packs.flatMap((pack) => pack.tools.map((tool) => tool.name))),
    finalResponseTools: new Set(packs.flatMap((pack) => pack.finalResponseTools ?? [])),
  };
}
