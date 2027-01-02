import type { ToolRegistration } from "@earendil-works/pi-durable";
import { SessionStore } from "../sessions/session-store.js";
import { MikanAgentSession, DEFAULT_EVENT_BUDGET } from "./session.js";
import { createMikanTools, platformToolBindings } from "./tools/index.js";
import { createHistoryTool } from "./tools/history.js";
import { withSecretRedaction } from "./tools/secret-redaction.js";
import { mkdir } from "node:fs/promises";
import { join, posix } from "node:path";
import type { ConversationMessage, MessagingInfo } from "../runtime/types.js";
import type {
  TurnResponder,
  CreateRunnerOptions,
  PiAgentWrapper,
  RunPresentation,
  PiTurnExecution,
  RunnerSessionState,
  MikanToolContext,
} from "./types.js";
import { createHash } from "node:crypto";
import { loadSkillPatterns, resolveConversationSettings } from "../settings/index.js";
import { eventRunName, isEventRunId } from "../events/index.js";
import { addLifecycleEvent, updateActiveSpanAttribution } from "../observability/index.js";
import { conversationIdOf, isThreadSessionKey } from "../sessions/session-key.js";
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
} from "./presenter.js";

import * as log from "../log.js";

interface RunInput {
  message: ConversationMessage;
  responder: TurnResponder;
  platform: MessagingInfo;
}

interface RunnerContext extends Pick<CreateRunnerOptions, "sessionKey" | "office" | "execution"> {
  bindTools: ReturnType<typeof createMikanTools>["bindRun"];
  session: MikanAgentSession;
  sessionUuid: string;
  agentConfig: ReturnType<typeof resolveConversationSettings>;
  runState: RunnerSessionState;
  registrations: readonly ToolRegistration[];
}

async function resolveRunWorkspace(
  { execution, office }: RunnerContext,
  message: ConversationMessage,
  signal: AbortSignal,
) {
  if (execution.projectOnly) {
    const { pathContext, projection, inputPaths } = await execution.resolveForRun(
      message.projection,
      signal,
      message.attachments ?? [],
    );
    const root = pathContext.runtimeWorkspaceRoot;
    if (
      pathContext.runtimeSharedRoot !== undefined ||
      !posix.isAbsolute(root) ||
      execution.env()?.cwd !== root
    )
      throw new Error("Invalid project execution environment");
    return {
      paths: pathContext,
      projection,
      inputPaths: inputPaths ?? [],
      skills: [],
      scratch: { folders: [], omitted: 0 },
    };
  }
  await mkdir(join(office.dir, "scratch"), { recursive: true });
  const { pathContext, projection } = await execution.resolveForRun(message.projection);
  if (pathContext.runtimeSharedRoot === undefined) throw new Error("Missing shared workspace");
  return {
    paths: pathContext,
    projection,
    inputPaths: undefined,
    ...loadMikanSkills(office, pathContext, loadSkillPatterns(office)),
    scratch: listScratchFolders(office),
  };
}

async function prepareRunContext(
  runner: RunnerContext,
  input: RunInput,
  { platformScope, taskFence }: Submission,
  signal: AbortSignal,
) {
  const { message, platform, responder } = input;
  const { office, session } = runner;
  const sessionConversation = conversationIdOf(message.sessionKey);
  const conversationId = office.address.conversationId;
  const { inputPaths, ...workspace } = await resolveRunWorkspace(runner, message, signal);
  const memory = getMemory(office);
  const triggerAttribution = resolveTriggerAttribution(message);
  const systemPrompt = buildSystemPrompt({
    ...workspace,
    conversationKind: message.conversationKind,
    personalEvents: !!taskFence?.schedule,
    googleCloudMcp: taskFence?.googleCloudMcp,
    personalToolNames: taskFence?.personalTools?.map((tool) => tool.name),
    memory,
    platform,
  });
  session.setSystemPrompt(systemPrompt);
  const promptHash = createHash("sha256").update(systemPrompt).digest("hex").slice(0, 8);
  log.logInfo(
    `[${conversationId}] System prompt (base): ${systemPrompt.length} chars, sha ${promptHash}`,
  );
  runner.bindTools({
    schedule: taskFence?.schedule,
    message,
    responder,
    platformName: platform.name,
    platformScope,
    runtimeWorkspaceRoot: workspace.paths.runtimeWorkspaceRoot,
  });

  log.logInfo(
    `Context sizes - system: ${systemPrompt.length} chars, memory: ${memory.length} chars`,
  );
  log.logInfo(`Channels: ${platform.channels.length}, Users: ${platform.users.length}`);

  const { userMessage, imageAttachments } = await buildPromptPayload(message, inputPaths);
  const turnInstructions = buildTurnInstructions(eventRunName(message.id));
  return {
    sessionConversation,
    userMessage: turnInstructions ? `${turnInstructions}\n\n${userMessage}` : userMessage,
    imageAttachments,
    triggerAttribution,
  };
}

type Submission = Parameters<PiAgentWrapper["run"]>[3];
type BoundTurn = Awaited<ReturnType<typeof prepareRunContext>> &
  Pick<PiTurnExecution, "boundTools">;

async function dispatchPreparedTurn(
  runner: RunnerContext,
  message: ConversationMessage,
  prepared: BoundTurn,
  { emit, dispatch, taskFence }: Submission,
  signal: AbortSignal,
): Promise<void> {
  const { session, runState } = runner;
  const { boundTools } = prepared;
  const { transcriptPin, requestId } = message;
  const budget = isEventRunId(message.id) ? DEFAULT_EVENT_BUDGET : undefined;
  const resume = taskFence?.resume || transcriptPin !== undefined;
  const images = Object.freeze(
    prepared.imageAttachments.map((image) => Object.freeze({ ...image })),
  );
  const turn = Object.freeze({ text: prepared.userMessage, images });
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
    runState.publishRunEvent = publish;
    submitted = resume
      ? session.continueInterrupted({ tools, taskFence, transcriptPin })
      : session.prompt(input.text, {
          tools,
          images: input.images.length ? [...input.images] : undefined,
          budget,
          requestId,
          taskFence,
        });
    try {
      await submitted;
    } finally {
      runState.publishRunEvent = undefined;
    }
  };
  try {
    await dispatch(Object.freeze({ turn, boundTools, execute }));
    if (!submitted) throw new Error("Prepared Pi turn was not submitted");
  } finally {
    open = false;
    await submitted;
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
      const { execute, prepareArguments, cancel, subject, ...metadata } = tool;
      return Object.freeze({
        ...freezeToolMetadata(structuredClone(metadata)),
        prepareArguments,
        cancel,
        subject,
        execute: async (...args: Parameters<typeof execute>) => {
          if (!current()) throw new Error("Turn tool registration retired");
          return execute.apply(tool, args);
        },
      });
    }),
  );
}

async function presentTurn(
  runner: RunnerContext,
  input: RunInput,
  submission: Submission,
  signal: AbortSignal,
): ReturnType<PiAgentWrapper["run"]> {
  const { office, session, agentConfig, sessionKey, sessionUuid, runState, execution } = runner;
  const { model } = session;
  const { message, responder, platform } = input;
  let presentation: RunPresentation | undefined;
  let live = true;
  try {
    const prepared = await prepareRunContext(runner, input, submission, signal);
    if (signal?.aborted) return { stopReason: "aborted" };
    const { sessionConversation, triggerAttribution } = prepared;
    presentation = activateRunPresentation(runState, {
      suppressSuggestions: execution.projectOnly,
      responder,
      sessionConversation,
      userName: message.userName,
      sessionUuid,
      triggerAttribution,
      signal,
    });
    const registrations = submission.taskFence
      ? runner.registrations
      : [...runner.registrations, ...(submission.admittedTools ?? [])];
    const history = withSecretRedaction(
      createHistoryTool({ office, sessionKey, chat: message.chat }),
    );
    const boundTools = bindSubmissionTools(
      [...registrations, history],
      () => live && !signal?.aborted,
    );
    if (runState.logCtx) {
      log.logAgentRunStart(runState.logCtx, model.provider, model.id, model.name);
    }

    const sessionAttrs = {
      channel_id: sessionConversation,
      session_id: sessionUuid,
    };
    const attachmentCount = message.attachments?.length ?? 0;
    const imageCount = prepared.imageAttachments.length;
    updateActiveSpanAttribution({
      provider: model.provider,
      model: model.id,
      ...sessionAttrs,
      "mikan.input.message_count": 1,
      "mikan.input.characters": prepared.userMessage.length,
      "mikan.input.attachment_count": attachmentCount,
      "mikan.input.image_count": imageCount,
      "mikan.input.has_text": prepared.userMessage.length > 0,
    });
    addLifecycleEvent("agent.prompt.sent", {
      provider: model.provider,
      model: agentConfig.model,
      ...sessionAttrs,
      attachment_count: attachmentCount,
      image_attachment_count: imageCount,
    });

    if (message.turnEntry) {
      await session.sessionStore.appendCustomEntry(message.turnEntry.type, message.turnEntry.data);
    }
    if (signal?.aborted) return { stopReason: "aborted" };
    await dispatchPreparedTurn(runner, message, { ...prepared, boundTools }, submission, signal);
    return await presentation.finish(session, platform, () =>
      isEventRunId(message.id) ? responder.eventSessionLink?.() : undefined,
    );
  } finally {
    live = false;
    presentation?.dispose();
    await execution.endRun();
  }
}

function createRunnerInterface(runner: RunnerContext): PiAgentWrapper {
  const { office, sessionKey, session } = runner;
  const store = session.sessionStore;
  const writer = Object.freeze({
    getEntries: store.getEntries.bind(store),
    appendEntries: store.appendEntries.bind(store),
  });
  const abort = () => session.abort();
  let active = false;
  return {
    captureSessionViewer: () => store.captureSessionViewer(),
    compact: (instructions) => session.compact(instructions),
    syncChatHistory: (apply) => apply(writer),
    async run(message, responder, platform, submission, signal) {
      const { emit, dispatch, admittedTools, platformScope, taskFence } = submission;
      const bound = { emit, dispatch, admittedTools, platformScope, taskFence };
      if (
        message.sessionKey !== sessionKey ||
        message.address.platform !== office.address.platform ||
        message.address.conversationId !== office.address.conversationId
      )
        throw new Error("Turn does not match session binding");
      if (active) throw new Error("Session already executing a turn");
      if (signal?.aborted) return { stopReason: "aborted" };
      active = true;
      signal?.addEventListener("abort", abort, { once: true });
      try {
        emit?.({
          type: "run_started",
          userName: message.userName ?? message.userId,
          text: message.text,
        });
        try {
          return await presentTurn(runner, { message, responder, platform }, bound, signal);
        } finally {
          emit?.({ type: "run_ended" });
        }
      } finally {
        active = false;
        signal?.removeEventListener("abort", abort);
      }
    },
    async dispose(): Promise<void> {
      await store.close();
    },
  };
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
    mcpServers:
      execution.projectOnly || trustModel === "open-trigger"
        ? {}
        : (resolvedAgentConfig.mcpServers ?? {}),
  };

  const toolContext: MikanToolContext = { env: execution.env, projectOnly: execution.projectOnly };

  const modelRegistry = options.models;
  const modelError = modelRegistry.getError();
  if (modelError) log.logWarning("models.json load error", modelError);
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

  const sessionStore = await SessionStore.open(office, sessionKey);
  try {
    if (
      isThreadSessionKey(sessionKey) &&
      threadSessionName &&
      (await sessionStore.getSessionName()) !== threadSessionName
    ) {
      await sessionStore.setSessionName(threadSessionName);
    }
    const platformToolRoles = {
      platformTools: new Set(platform.packs.flatMap((pack) => pack.tools.map((tool) => tool.name))),
      finalResponseTools: new Set(platform.packs.flatMap((pack) => pack.finalResponseTools ?? [])),
    };
    const sessionUuid = sessionStore.getSessionId();
    const mcpTools = execution.projectOnly
      ? []
      : await sessionStore.connectMcp(agentConfig.mcpServers, options.signal);
    const session = new MikanAgentSession({
      model,
      thinkingLevel: agentConfig.thinkingLevel,
      tools: [],
      toolContext,
      models: modelRegistry,
      sessionStore,
    });
    const registrations = [...toolBindings.tools, ...mcpTools];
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
      agentConfig,
      bindTools: toolBindings.bindRun,
    });
  } catch (error) {
    try {
      await sessionStore.close();
    } catch (cleanupError) {
      log.logWarning("Runner rollback failed to close the session writer", String(cleanupError));
    }
    throw error;
  }
}
