import { sameOffice } from "../office/index.js";
import { AdminCommandReply } from "./admin-command-reply.js";
import type { PrivateReply } from "./types.js";
import { ComputerProvisioningFailure } from "../sandbox/provisioning-failure.js";
import { LegacyFileReconciliation } from "./file-outbox.js";
import { executeTurnOutput } from "./pi-turn-output.js";
import type {
  LiveReceiptOptions,
  ReceiptInput,
  ReceiptRun,
  MessagingBot,
  ConversationContext,
  ConversationEvent,
  ConversationMessage,
  HandleCompactCommandOptions,
  RunningSession,
} from "./types.js";
import type { CompactOutcome } from "../harness/types.js";
import type { OfficeAddress, PlatformName } from "../office/types.js";
import type { PiTurnExecution, RunEvent } from "../harness/types.js";
import {
  isCommandText,
  isRetiredNewCommand,
  matchCommand,
  slashForms,
} from "../adapters/commands/manifest.js";
import { defaultCommandHandlers, dispatchCommand } from "../adapters/commands/registry.js";
import type { CommandHandler, CommandServices } from "../adapters/commands/types.js";
import { isPrivateConversation } from "../adapters/commands/utils.js";
import * as log from "../log.js";
import {
  addLifecycleEvent,
  createRunAttributionAttributes,
  recordCounter,
  recordDistribution,
  recordGauge,
  reportUserFacingError,
  withRunSpan,
} from "../observability/index.js";
import {
  ChatHistorySync,
  threadRootRecorded,
  waitForThreadSessionBootstrap,
} from "../sessions/chat-history-sync.js";
import {
  assertSessionKeyBelongsToConversation,
  deriveSessionKey,
  isThreadSessionKey,
  platformThreadOf,
  scheduledRunEventOf,
} from "../sessions/session-key.js";
import {
  formatNothingRunning,
  formatRestarting,
  formatStopped,
  formatStopping,
} from "../adapters/messages.js";
import { RUN_CAUSE_CUSTOM_TYPE, type ConversationRuntimeState } from "./types.js";
import { buildThreadSessionName } from "./thread-session-name.js";
import { SessionLifecycle } from "./session-lifecycle.js";
import {
  consumeSettingsOccurrence,
  publicAdmission,
  admittedSessionHistory,
  bindPublicRun,
  type MountPublicRun,
} from "./public-occurrence.js";
import { installSlackStartup } from "./slack-startup.js";
import { InterruptedReceiptExecution, mountLiveReceipts } from "./live-receipts.js";

const settingsForms = [...slashForms("model"), ...slashForms("autoreply")];
type ConversationState = ConversationRuntimeState;

import type {
  RunSessionOptions,
  FileTarget,
  ConversationRuntime,
  ConversationRuntimeOptions,
  SessionStateOptions,
} from "./types.js";
import { SessionStore } from "../sessions/session-store.js";

import type { SubmitSessionTurn } from "./types.js";
type RunResult = Awaited<ReturnType<SubmitSessionTurn>>;

function bindReceiptEngine(
  actual: ReceiptRun,
  engine: Awaited<ReturnType<typeof SessionStore.engineRegistration>>,
) {
  const registered =
    engine &&
    (actual.recovered ? actual.engineMatches : actual.attachEngine)(
      engine.instance,
      engine.conversation,
    );
  if (!registered && actual.occurrence.startsWith("github-resume:"))
    throw Error("GitHub continuation has no registered session");
  return registered;
}
const recoveryRefused =
  "I could not safely resume the interrupted request. Check for earlier changes before trying again.";
function interruptedFollowUp(actual: ReceiptRun) {
  if (actual.occurrence.startsWith("github-resume:"))
    return "GitHub is connected, but I could not verify the interrupted follow-up. Check the original request and any changes before retrying.";
  const exitCode = actual.unboundJobExitCode();
  if (exitCode === undefined) return undefined;
  return `A background job exited with code ${exitCode}. I couldn't confirm delivery of the follow-up analysis. Check the original conversation and results before running it again.`;
}

function awaitedTurnId(address: OfficeAddress, sessionKey: string): string {
  return JSON.stringify([address.platform, address.conversationId, sessionKey]);
}

function requestStop(state: ConversationRuntimeState): void {
  state.retireActiveWork?.();
  state.stopRequested = true;
  state.turnCancellation?.abort();
}

async function postAbortNotice(
  state: ConversationRuntimeState,
  bot: MessagingBot,
  conversationId: string,
  platformName: string,
): Promise<void> {
  if (state.shutdownAborted) {
    recordCounter("agent.run.shutdown_aborted", 1, { platform: platformName });
    await bot.postMessage(conversationId, formatRestarting(bot));
    return;
  }
  if (!state.stopRequested) return;
  if (state.stopNoticeOwned) return;
  const thread = platformThreadOf(state.sessionKey);
  const text = formatStopped(bot);
  if (thread && bot.postInThread) await bot.postInThread(conversationId, thread, text);
  else await bot.postMessage(conversationId, text);
}

interface RunnerPresentation {
  viewLink?: () => string;
  attachBytes?: ReceiptRun["attachBytes"];
}
type ReplyPort = Pick<
  RunSessionOptions["context"]["responder"],
  "respond" | "replaceResponse" | "respondDiagnostic" | "react" | "showsPartialAnswer"
> & { displayThinking?: (text: string) => Promise<void>; attachmentRefused?: () => void };
async function collectedReply(
  run: (
    message: ConversationMessage,
    responder: ReplyPort,
    platform: RunSessionOptions["context"]["platform"],
  ) => Promise<RunResult>,
  message: ConversationMessage,
) {
  let response: string | undefined;
  let hadProgress = false;
  const platform = message.address.platform;
  const { stopReason } = await run(
    message,
    {
      respond: async (text) => {
        response = (response ?? "") + text;
      },
      replaceResponse: async (text, options) => {
        if (options?.final === false) {
          hadProgress = true;
          return;
        }
        response = text;
      },
      respondDiagnostic: async () => {},
    },
    { name: platform, formattingGuide: "Plain text", channels: [], users: [] },
  );
  return { response, stopReason, hadProgress };
}

const fileOrigins = new WeakMap<
  object,
  {
    runtime: ConversationRuntime;
    receipt: object;
    destination: { work: string; target: Readonly<FileTarget> };
  }
>();
export function publicFileReceipt(runtime: ConversationRuntime, message: object) {
  const origin = fileOrigins.get(message);
  return origin?.runtime === runtime ? origin.receipt : undefined;
}
export function registeredFileDestination(message: object, receipt: object | undefined) {
  const origin = fileOrigins.get(message);
  return origin && origin.receipt === receipt ? origin.destination : undefined;
}

export function createConversationRuntime<H, C>(
  options: ConversationRuntimeOptions,
  intake?:
    | Omit<LiveReceiptOptions<H, C>, "consume">
    | ((install: (options: Omit<LiveReceiptOptions<H, C>, "consume">) => Promise<void>) => void),
  publicIntake?: MountPublicRun,
): ConversationRuntime {
  const runtime = new ConversationRuntimeImpl(
    options,
    intake
      ? (consume) => {
          if (typeof intake === "function")
            intake((binding) => mountLiveReceipts({ ...binding, consume }));
          else mountLiveReceipts({ ...intake, consume });
        }
      : undefined,
    publicIntake,
  );
  return runtime;
}

class ConversationRuntimeImpl implements ConversationRuntime {
  private readonly stagedInstances = new WeakMap<RunSessionOptions["context"]["message"], string>();
  private readonly submissions = new WeakMap<ConversationState, SubmitSessionTurn>();
  private readonly sessions = new SessionLifecycle();
  private readonly turnsAwaitingParent = new Map<string, AbortController>();
  private readonly chatSessionManager = new ChatHistorySync({ isCommandText });
  private readonly commandServices: CommandServices;
  private readonly commandHandlers: readonly CommandHandler[];
  private isShuttingDown = false;

  constructor(
    private readonly options: ConversationRuntimeOptions,
    mount?: (consume: (input: ReceiptInput, actual: ReceiptRun) => Promise<PrivateReply>) => void,
    publicIntake?: MountPublicRun,
  ) {
    publicIntake?.((lookup, claim, bindOffice, failure) =>
      bindPublicRun(
        lookup,
        async ({ event, bot, context }, target) => {
          const message = context.message;
          if (target && message.requestId)
            fileOrigins.set(message, {
              runtime: this,
              receipt: Object.freeze({}),
              destination: Object.freeze({
                work: message.requestId,
                target: Object.freeze(target),
              }),
            });
          try {
            await this.handleEvent(event, bot, context);
          } finally {
            fileOrigins.delete(message);
          }
          const instance = this.stagedInstances.get(message);
          if (!instance || !message.requestId) return false;
          const history = admittedSessionHistory(message, event.address, message.sessionKey);
          if (!history) return false;
          const submission = await SessionStore.receiptSubmission(
            history.sessionStorage(),
            message.sessionKey,
            message.requestId,
          );
          return submission?.instance === instance && submission.admitted;
        },
        claim,
        bindOffice
          ? {
              connect: bindOffice,
              instruction: (facts) => {
                for (const family of ["model", "autoreply"] as const) {
                  const parsed = matchCommand(facts.text, slashForms(family));
                  if (!parsed) continue;
                  if (
                    family === "autoreply" &&
                    (facts.platform !== "slack" || facts.kind !== "shared")
                  )
                    return undefined;
                  return {
                    family,
                    args: Object.freeze(parsed.args),
                    registered: (p, m) => !!options.models.find(p, m),
                    refresh: () =>
                      this.refreshConversation({
                        platform: facts.platform,
                        conversationId: facts.conversation,
                      }),
                  };
                }
                return undefined;
              },
              bindGithubIssue: options.bindGithubIssue,
              jobs: options.publicJobs,
              teamGitHub: options.teamGitHub,
              teamMetabase: options.teamMetabase,
              continueInDm: options.continueInDm,
            }
          : undefined,
        { githubCapabilities: options.githubCapabilities, failure },
      ),
    );
    this.commandServices = {
      adminTokenStore: options.adminTokenStore,
      portalBaseUrl: options.portalBaseUrl,
      runtime: {
        handleCompactCommand: this.handleCompactCommand.bind(this),
        refreshConversation: this.refreshConversation.bind(this),
      },
    };
    this.commandHandlers = defaultCommandHandlers(options.models);
    if (options.notices) {
      const { install, connect } = options.notices;
      install((lookup) => connect(lookup, (message) => this.#registeredReply(message)));
    }
    if (options.slackStartup && options.startupTranscripts)
      installSlackStartup(
        options.startupTranscripts,
        options.slackStartup,
        async (message, current) => {
          const { result } = await this.#runNotice(message, current);
          return result?.stopReason === "aborted" ? undefined : result?.response;
        },
      );
    mount?.((input, actual) => this.consumeLiveReceipt(input, actual));
  }

  async #registeredReply(message: ConversationMessage) {
    const { result, stoppedByRequest } = await this.#runNotice(message);
    if (stoppedByRequest) return undefined;
    if (result?.stopReason === "aborted" && (result.hadProgress || result.response !== undefined))
      throw new Error("Registered notice interrupted");
    return result?.response;
  }

  async #runNotice(message: ConversationMessage, current?: () => Promise<boolean>) {
    let result: Awaited<ReturnType<typeof collectedReply>> | undefined;
    let stoppedByRequest = false;
    const { address, sessionKey } = message;
    await this.sessions.enqueue(address, sessionKey, async () => {
      if (this.isShuttingDown) return;
      const lease = await this.acquireState({ address, sessionKey, trustModel: "open-trigger" });
      const settleStop = (error?: unknown) => {
        stoppedByRequest = lease.state.stopRequested;
        if (error !== undefined && !stoppedByRequest) throw error;
      };
      try {
        const run = this.sessions.settle(lease.state, async () => {
          let live = true;
          try {
            if (!current || (await current()))
              result = await collectedReply(
                async (turn, reply, info) =>
                  this.executeRunner(lease.state, turn, reply, info, {
                    viewLink: this.sessionLink(
                      message,
                      this.options.portalBaseUrl
                        ? await lease.state.controls.captureSessionViewer?.()
                        : undefined,
                      () => live,
                    ),
                  }),
                {
                  ...message,
                  githubIssue:
                    address.platform === "github"
                      ? this.options.bindGithubIssue?.(
                          address.conversationId,
                          () => live && !lease.state.stopRequested,
                        )
                      : undefined,
                },
              );
          } finally {
            live = false;
          }
        });
        await run.then(() => settleStop(), settleStop);
      } finally {
        lease.release();
      }
    });
    return { result, stoppedByRequest };
  }

  private liveCommandReply(text: string, actual: ReceiptRun) {
    if (actual.fileInputOnly || actual.recovered || !actual.current()) return undefined;
    if (matchCommand(text, slashForms("admin"), { stripMention: true })) {
      if (!this.options.portalBaseUrl) return "Admin portal is not configured.";
      return new AdminCommandReply(
        actual,
        this.options.portalBaseUrl,
        this.options.adminTokenStore,
      );
    }
    return undefined;
  }

  private async consumeLiveReceipt(input: ReceiptInput, actual: ReceiptRun): Promise<PrivateReply> {
    const { thread, workId, userId } = actual;
    if (!actual.current() || this.isShuttingDown) return undefined;
    const { address } = actual.officeView();
    const { sessionKey } = actual;
    const commandReply = this.liveCommandReply(input.text, actual);
    if (commandReply !== undefined) return commandReply;
    const storage = actual.sessionStorage();
    let response: string | undefined;
    const dispatch = async () => {
      if (this.isShuttingDown || !actual.current())
        throw new Error("Private work is no longer current");
      if (actual.recovered) {
        const engine = await SessionStore.engineRegistration(storage, sessionKey, workId);
        if (!engine) {
          response = interruptedFollowUp(actual);
          return;
        }
        if (!actual.engineMatches(engine.instance, engine.conversation)) return;
      }
      const point = actual.forkPoint();
      if (point) await SessionStore.forkRegistered(storage, sessionKey, point);
      const lease = await this.acquireState(
        { address, sessionKey, trustModel: "membership", currentMessageId: actual.occurrence },
        actual,
      );
      try {
        if (!actual.current()) throw new Error("Private work is no longer current");
        const engine = await SessionStore.engineRegistration(
          storage,
          sessionKey,
          actual.recovered ? workId : undefined,
        );
        let refused = false;
        const registered = bindReceiptEngine(actual, engine);
        if (actual.recovered && !registered) return;
        const message: ConversationMessage = {
          ...admittedSurfaces(actual),
          id: actual.occurrence,
          taskFence:
            registered && engine
              ? {
                  workId,
                  otherTool: actual.otherTool,
                  instance: engine.instance,
                  resume: actual.recovered,
                  onRecoveryRefused: () => {
                    refused = true;
                  },
                  openOwnerMcp:
                    actual.fileInputOnly || !this.options.openOwnerMcp
                      ? undefined
                      : () => this.options.openOwnerMcp!(actual),
                  personalTools: actual.fileInputOnly
                    ? undefined
                    : this.options.personalTools?.(actual),
                  conversation: engine.conversation,
                  current: actual.current,
                  claim: actual.claim,
                  acknowledge: actual.acknowledge,
                }
              : undefined,
          requestId: workId,
          address,
          sessionKey,
          conversationKind: "direct",
          threadTs: thread ?? undefined,
          userId,
          text: input.text,
          attachments: [...input.attachments],
        };
        lease.state.retireActiveWork = actual.retire;
        lease.state.detachOnShutdown = true;
        await this.sessions.settle(lease.state, async () => {
          response = await this.runReceiptReply(lease.state, message, actual);
          if (refused) response = recoveryRefused;
        });
      } finally {
        lease.state.retireActiveWork = undefined;
        lease.release();
      }
    };
    try {
      await this.sessions.enqueue(
        address,
        sessionKey,
        () =>
          actual.recovered ? SessionStore.whileCheckingInterruption(storage, dispatch) : dispatch(),
        actual.platform === "slack" && !actual.recovered
          ? () => {
              void actual.signal?.("queued");
            }
          : undefined,
      );
    } catch (error) {
      await this.rethrowExecutionError(sessionKey, actual, error);
    }
    return response;
  }

  private runReceiptReply(
    state: ConversationState,
    message: ConversationMessage,
    actual: ReceiptRun,
  ) {
    return executeTurnOutput(
      actual.current,
      async (emit, finish) => {
        let refused = false;
        let deliveryGuidance: string | undefined;
        const info = await actual.messagingInfo?.();
        await actual.signal?.("typing");
        if (actual.platform === "telegram" || (actual.platform === "slack" && actual.thread))
          await actual.progress?.("Thinking…");
        await this.executeRunner(
          state,
          message,
          {
            react: actual.signal
              ? async (emoji) => {
                  if (emoji === "saluting_face") await actual.signal?.("acknowledge");
                }
              : undefined,
            get showsPartialAnswer() {
              return !!actual.progress && !deliveryGuidance && !refused;
            },
            respond: async (text) => {
              if (!deliveryGuidance && !refused) await emit({ kind: "partial", text });
            },
            replaceResponse: (text, options) => {
              if ((deliveryGuidance || refused) && options?.final !== false)
                return Promise.resolve();
              if (options?.final && options.suggestions)
                actual.finalSuggestions?.(
                  text + (actual.diagnosticNotice?.() ?? ""),
                  options.suggestions,
                );
              return (options?.final ? finish : emit)({ kind: "answer", text });
            },
            respondDiagnostic: async () => {},
            displayThinking: actual.displayThinking,
            attachmentRefused: () => {
              refused = true;
            },
          },
          info ?? {
            name: message.address.platform,
            formattingGuide: "Plain text",
            channels: [],
            users: [],
          },
          {
            attachBytes: async (...args) => {
              try {
                await actual.attachBytes(...args);
              } catch (error) {
                if (error instanceof LegacyFileReconciliation) deliveryGuidance = error.message;
                else
                  deliveryGuidance ??=
                    "File delivery is unconfirmed. Check the original conversation before deciding whether to resend.";
                throw error;
              }
            },
          },
        );
        await actual.signal?.("idle");
        const diagnosticNotice = actual.diagnosticNotice?.();
        if (diagnosticNotice) await finish({ kind: "partial", text: diagnosticNotice });
        if (deliveryGuidance || refused)
          await finish({
            kind: "answer",
            text:
              deliveryGuidance ??
              "I had trouble preparing an attachment. Check this chat for files already sent. If a file is missing, check that it's readable in the workspace and no larger than 100 MiB.",
          });
      },
      actual.progress,
    );
  }

  private async rethrowExecutionError(
    sessionKey: string,
    actual: ReceiptRun,
    error: unknown,
  ): Promise<never> {
    if (actual.current())
      await SessionStore.whileCheckingInterruption(actual.sessionStorage(), async () => {
        const pending = await SessionStore.engineRegistration(
          actual.sessionStorage(),
          sessionKey,
          actual.workId,
        );
        if (pending && actual.engineMatches(pending.instance, pending.conversation))
          throw new InterruptedReceiptExecution("Pi submission is still unfinished", {
            cause: error,
          });
      });
    throw error;
  }

  isRunning(address: OfficeAddress, sessionKey: string): boolean {
    return (
      this.sessions.get(address, sessionKey)?.running === true ||
      this.turnsAwaitingParent.has(awaitedTurnId(address, sessionKey))
    );
  }

  getRunningSessions(): RunningSession[] {
    const sessions: RunningSession[] = [];
    for (const state of this.sessions.runningStates()) {
      if (state.startedAt) {
        sessions.push({
          address: state.address,
          sessionKey: state.sessionKey,
          startedAt: state.startedAt,
          lastActivityAt: state.lastActivityAt,
        });
      }
    }
    return sessions;
  }

  async handleStop(
    address: OfficeAddress,
    sessionKey: string,
    bot: MessagingBot,
    replyTarget?: string | ((text: string) => Promise<string>),
  ): Promise<void> {
    assertSessionKeyBelongsToConversation(sessionKey, address.conversationId);
    const post =
      typeof replyTarget === "function"
        ? replyTarget
        : (text: string) =>
            replyTarget && bot.postInThread
              ? bot.postInThread(address.conversationId, replyTarget, text)
              : bot.postMessage(address.conversationId, text);
    const awaitingParent = this.turnsAwaitingParent.get(awaitedTurnId(address, sessionKey));
    if (awaitingParent) {
      awaitingParent.abort();
      await post(formatStopped(bot));
      return;
    }
    const states = this.stoppableStates(address, sessionKey);
    if (states.length === 0) {
      await post(formatNothingRunning(bot));
      return;
    }
    const settlements = states.map((state) => state.runSettlement);
    for (const state of states) {
      state.stopNoticeOwned = true;
      requestStop(state);
    }
    try {
      const ts = await post(formatStopping(bot));
      await Promise.allSettled(settlements);
      const stoppedText = formatStopped(bot);
      await bot.updateMessage(address.conversationId, ts, stoppedText);
    } finally {
      for (const state of states) state.stopNoticeOwned = false;
    }
  }

  private stoppableStates(address: OfficeAddress, sessionKey: string) {
    const target = this.sessions.get(address, sessionKey);
    const scheduledRuns = isThreadSessionKey(sessionKey)
      ? []
      : this.sessions
          .runningStates()
          .filter(
            (state) =>
              sameOffice(state.address, address) &&
              scheduledRunEventOf(state.sessionKey) !== undefined,
          );
    return [...(target?.running ? [target] : []), ...scheduledRuns];
  }

  forceStop(address: OfficeAddress, sessionKey: string): void {
    const state = this.sessions.get(address, sessionKey);
    if (state?.running) {
      log.logInfo(`[Force Stop] Force stopping session: ${sessionKey}`);
      requestStop(state);
    }
  }

  async handleCompactCommand(options: HandleCompactCommandOptions): Promise<CompactOutcome> {
    const { address, sessionKey, platform, instructions } = options;
    assertSessionKeyBelongsToConversation(sessionKey, address.conversationId);
    const lease = await this.acquireState({
      address,
      sessionKey,
      trustModel: platform.trustModel ?? "membership",
    });
    try {
      return await lease.state.controls.compact(instructions);
    } finally {
      lease.release();
    }
  }

  async handleEvent(
    event: ConversationEvent,
    bot: MessagingBot,
    context: ConversationContext,
  ): Promise<void> {
    const sessionKey = deriveSessionKey(event);
    await this.sessions.enqueue(event.address, sessionKey, () =>
      this.runSession({ event, bot, context }),
    );
  }

  async runSession(options: RunSessionOptions): Promise<void> {
    const { event } = options;
    const fileOnly = publicAdmission(options.context.message)?.fileOnly;
    if (
      !fileOnly &&
      (isRetiredNewCommand(event.text) || isRetiredNewCommand(options.context.message.text))
    )
      return;
    const conversationId = event.address.conversationId;
    if (this.isShuttingDown) {
      log.logInfo(
        `[${conversationId}] Rejected event during shutdown: ${event.text.substring(0, 50)}`,
      );
      return;
    }

    const sessionKey = deriveSessionKey(event);
    if (!fileOnly && (await this.dispatchSessionCommand(options, sessionKey))) return;
    const activeSettlement = this.sessions.get(event.address, sessionKey)?.runSettlement;
    if (activeSettlement) await activeSettlement;

    const history = admittedSessionHistory(options.context.message, event.address, sessionKey);
    if ((await this.waitForParentSession(options, sessionKey, history)) === "cancelled") return;

    const lease = await this.acquireRunLease(options, sessionKey);
    const { state } = lease;
    state.detachOnShutdown = options.context.platform.continuesInterruptedRuns === true;
    log.logInfo(`[${conversationId}] Starting run: ${event.text.substring(0, 50)}`);
    state.runTrigger = event.ts;
    const runPromise = this.sessions
      .settle(state, () => this.executeRun(options, sessionKey, state))
      .finally(() => {
        state.runTrigger = undefined;
      });
    lease.release();
    recordGauge("agent.sessions.active", this.sessions.settlementCount());
    await runPromise;
  }

  private async acquireRunLease(
    { event, context }: RunSessionOptions,
    sessionKey: string,
  ): Promise<{ state: ConversationState; release: () => void }> {
    let lease: { state: ConversationState; release: () => void } | undefined;
    try {
      const history = admittedSessionHistory(context.message, event.address, sessionKey);
      lease = await this.acquireState(
        {
          address: event.address,
          sessionKey,
          currentMessageId: event.ts,
          trustModel: context.platform.trustModel ?? "membership",
        },
        history,
      );
      const admission = publicAdmission(context.message);
      const delivery = admission?.slackDelivery;
      if (
        history &&
        (admission?.stagedAttachments || (delivery && this.options.registerSlackSubmission))
      ) {
        const original =
          admission?.stagedAttachments && context.message.requestId
            ? await SessionStore.receiptSubmission(
                history.sessionStorage(),
                sessionKey,
                context.message.requestId,
              )
            : await SessionStore.engineRegistration(history.sessionStorage(), sessionKey);
        if (original && "admitted" in original && original.admitted)
          throw new Error("Attachment request already submitted");
        if (delivery && this.options.registerSlackSubmission) {
          if (!original) throw new Error("Missing original Slack session instance");
          this.options.registerSlackSubmission(delivery, sessionKey, original.instance);
        }
        if (original && admission?.stagedAttachments)
          this.stagedInstances.set(context.message, original.instance);
      }
      const update = await this.chatSessionManager.readSessionUpdate({
        chat: history?.chat,
        sessionKey,
        currentMessageId: event.ts,
      });
      await lease.state.controls.syncChatHistory(update);
      return lease;
    } catch (err) {
      lease?.release();
      reportUserFacingError(new Error("Session setup failed"), {
        domain: "mikan",
        surface: "session_setup",
        operation: "get_or_create_state",
        severity: "error",
        platform: context.platform.name,
        context: {
          conversationId: event.address.conversationId,
          sessionKey,
          messageId: context.message.id,
          threadTs: context.message.threadTs,
          attachmentCount: context.message.attachments?.length ?? 0,
        },
      });
      throw err;
    }
  }

  private async executeRun(
    { event, bot, context }: RunSessionOptions,
    sessionKey: string,
    state: ConversationState,
  ): Promise<void> {
    const conversationId = event.address.conversationId;
    try {
      const result = await this.runWithInstrumentation(
        context,
        { conversationId, sessionKey, startedAt: state.startedAt },
        async () => {
          await context.responder.setTyping(true);
          await context.responder.setWorking(true);
          try {
            const input = context.message;
            const admission = publicAdmission(input);
            const message: ConversationMessage = {
              id: input.id,
              address: { ...state.address },
              sessionKey: state.sessionKey,
              conversationKind: input.conversationKind,
              userId: input.userId,
              userName: input.userName,
              text: input.text,
              threadTs: input.threadTs,
              requestId: input.requestId,
              attachments: input.attachments?.map(({ name, workspaceFile }) => ({
                name,
                workspaceFile,
              })),
              chat: admittedSessionHistory(input, state.address, state.sessionKey)?.chat,
              projection: admission?.projection,
              githubIssue: admission?.githubIssue,
              blockKit: admission?.blockKit,
              publicJob: admission?.job,
              teamGitHub: admission?.teamGitHub,
              teamMetabase: admission?.teamMetabase,
              continueInDm: admission?.continueInDm,
              turnEntry: {
                type: RUN_CAUSE_CUSTOM_TYPE,
                data: { messageId: context.message.id, userId: context.message.userId },
              },
            };
            return await this.executeRunner(state, message, context.responder, context.platform, {
              viewLink: await this.admittedSessionLink(input, state.address, state.sessionKey),
              attachBytes: publicFileReceipt(this, input)
                ? this.options.attachBytes?.bind(undefined, input)
                : undefined,
            });
          } finally {
            await context.responder.setWorking(false);
          }
        },
      );

      if (result?.stopReason === "aborted") {
        await postAbortNotice(state, bot, conversationId, context.platform.name);
      }
    } finally {
      recordGauge("agent.sessions.active", this.sessions.settlementCount() - 1);
    }
  }

  private async waitForParentSession(
    { event, context }: RunSessionOptions,
    sessionKey: string,
    history: ReturnType<typeof admittedSessionHistory>,
  ): Promise<"ready" | "cancelled"> {
    const { address } = event;
    const conversationId = address.conversationId;
    const id = awaitedTurnId(address, sessionKey);
    const cancellation = new AbortController();
    try {
      const waited = await waitForThreadSessionBootstrap({
        parentSessionKey: conversationId,
        sessionKey,
        signal: cancellation.signal,
        hasThreadSession: async () =>
          !!history && SessionStore.historyExists(history.sessionStorage(), sessionKey),
        rootReady: async () =>
          !!history &&
          this.sessions.get(address, conversationId)?.runTrigger !== platformThreadOf(sessionKey) &&
          threadRootRecorded(history.chat, sessionKey),
        parentRun: () => {
          const parent = this.sessions.get(address, conversationId);
          return parent?.running ? parent.runSettlement : undefined;
        },
        onWait: async () => {
          this.turnsAwaitingParent.set(id, cancellation);
          await context.responder.setTyping(true);
        },
      });
      if (waited)
        log.logInfo(
          `[${conversationId}] Thread waited for its root message or the main run: ${sessionKey}`,
        );
    } finally {
      this.turnsAwaitingParent.delete(id);
    }
    if (!cancellation.signal.aborted) return "ready";
    await context.responder.setWorking(false);
    return "cancelled";
  }

  private async dispatchSessionCommand(
    options: RunSessionOptions,
    sessionKey: string,
  ): Promise<boolean> {
    const { event, bot, context } = options;
    const settings = consumeSettingsOccurrence(options);
    if (matchCommand(event.text, settingsForms) && !settings) return true;
    const launch = this.options.openDesktop;
    const target = Object.freeze({
      projection: context.message.projection,
      address: Object.freeze({ ...event.address }),
    });
    return dispatchCommand(this.commandHandlers, {
      bot,
      responder: {
        setTyping: context.responder.setTyping.bind(context.responder),
        setWorking: context.responder.setWorking.bind(context.responder),
        respondDiagnostic: context.responder.respondDiagnostic.bind(context.responder),
      },
      platform: context.platform.name as PlatformName,
      address: Object.freeze({ ...event.address }),
      platformUserId: event.user,
      platformUserName: context.message.userName,
      conversationId: event.address.conversationId,
      sessionKey,
      commandText: event.text,
      privateConversation: isPrivateConversation(event),
      directConversation: event.conversationKind === "direct",
      verifiedMessage: false,
      owner: undefined,
      messagingInfo: context.platform,
      services: {
        ...this.commandServices,
        settings,
        issueSessionLink:
          matchCommand(event.text, slashForms("session")) &&
          publicAdmission(context.message)?.admitsLinkCommand(options)
            ? await this.admittedSessionLink(context.message, event.address, sessionKey)
            : undefined,
        openDesktop: launch
          ? async function () {
              if (arguments.length) throw new Error("Desktop launch accepts no selector");
              return launch(target);
            }
          : undefined,
      },
    });
  }

  private async runWithInstrumentation(
    context: ConversationContext,
    meta: {
      conversationId: string;
      sessionKey: string;
      startedAt: number;
    },
    body: () => Promise<RunResult>,
  ): Promise<RunResult | undefined> {
    const { conversationId, sessionKey, startedAt } = meta;
    const { message, platform } = context;

    const run = {
      conversationId,
      sessionKey,
      messageId: message.id,
      platform: platform.name,
      conversationKind: message.conversationKind,
      userId: message.userId,
      threadTs: message.threadTs,
    };
    const attribution = createRunAttributionAttributes(run);

    recordCounter("agent.run.started", 1, attribution);

    return withRunSpan(run, async () => {
      addLifecycleEvent("agent.run.started", {
        channel_id: attribution.channel_id,
        platform: platform.name,
        conversation_kind: message.conversationKind,
        has_attachments: (message.attachments?.length ?? 0) > 0,
      });

      try {
        const result = await body();
        const durationMs = Date.now() - startedAt;
        const completionAttrs = {
          ...attribution,
          stop_reason: result.stopReason,
        };
        recordDistribution("agent.run.duration", durationMs, {
          unit: "millisecond",
          attributes: completionAttrs,
        });
        recordCounter("agent.run.completed", 1, completionAttrs);
        addLifecycleEvent("agent.run.completed", {
          channel_id: attribution.channel_id,
          platform: platform.name,
          stop_reason: result.stopReason,
          duration_ms: durationMs,
        });
        return result;
      } catch (err) {
        reportUserFacingError(new Error("Conversation run failed"), {
          domain: "mikan",
          surface: "agent_run",
          operation: "run",
          severity: "error",
          platform: platform.name,
          context: {
            conversationId,
            sessionKey,
            messageId: message.id,
            threadTs: message.threadTs,
            attachmentCount: message.attachments?.length ?? 0,
          },
        });
        recordCounter("agent.run.errors", 1, attribution);
        log.logWarning(`[${conversationId}] Run error`);
        if (err instanceof ComputerProvisioningFailure) throw err;
        await context.responder
          .replaceResponse("Could not complete the request. Please reply to retry or revise it.")
          .catch(() => {});
        return undefined;
      }
    });
  }

  refreshConversation(address: OfficeAddress): boolean {
    const cleared = this.sessions.invalidateConversation(address);
    if (cleared) log.logInfo(`[${address.conversationId}] Cleared cached session runners`);
    return cleared;
  }

  refreshAllConversations(): { busy: OfficeAddress[] } {
    const offices = this.sessions.offices();
    const result = this.sessions.invalidateAll();
    const busyKeys = new Set(
      result.busy.map((address) => `${address.platform}:${address.conversationId}`),
    );
    for (const address of offices) {
      if (busyKeys.has(`${address.platform}:${address.conversationId}`)) continue;
      log.logInfo(
        `[${address.conversationId}] Global settings changed; cleared cached session runners`,
      );
    }
    return result;
  }

  private async admittedSessionLink(
    message: ConversationMessage,
    address: OfficeAddress,
    key: string,
  ) {
    const admission = publicAdmission(message);
    if (!admission?.viewer || !this.options.portalBaseUrl) return undefined;
    const history = admittedSessionHistory(message, address, key);
    if (!history) return undefined;
    const origin = await SessionStore.admittedViewer(history.sessionStorage(), key);
    return this.sessionLink(admission.viewer, origin, () => publicAdmission(message) === admission);
  }
  private sessionLink(
    view: NonNullable<ReturnType<typeof publicAdmission>>["viewer"],
    origin: object | undefined,
    current: () => boolean,
  ) {
    const base = this.options.portalBaseUrl;
    if (!view || !base || !origin) return undefined;
    const { address, sessionKey, userId, userName } = view;
    const facts = {
      origin,
      sessionKey,
      platform: address.platform,
      conversationId: address.conversationId,
      platformUserId: userId,
      platformUserName: userName,
    };
    let url: string | undefined;
    const store = this.options.sessionViewTokenStore;
    return function issueSessionLink() {
      if (arguments.length || !current())
        throw new Error("Session link admission retired or selector supplied");
      return (url ??= base + "/session?token=" + store.create(facts).token);
    };
  }
  private async executeRunner(
    state: ConversationState,
    message: ConversationMessage,
    responder: ReplyPort,
    platform: RunSessionOptions["context"]["platform"],
    { viewLink, attachBytes }: RunnerPresentation = {},
  ) {
    let live = true;
    const duringTurn =
      <A extends unknown[]>(send: (...args: A) => Promise<void>) =>
      async (...args: A) => {
        if (!live || state.stopRequested) throw new Error("Turn presentation retired");
        await send.apply(responder, args);
      };
    const link = viewLink
      ? function () {
          if (arguments.length || !live || state.stopRequested)
            throw new Error("Session link retired");
          return viewLink();
        }
      : undefined;
    const sink = {
      displayThinking: responder.displayThinking
        ? duringTurn(responder.displayThinking)
        : undefined,
      attachmentRefused: responder.attachmentRefused,
      eventSessionLink: message.id.startsWith("event:") ? link : undefined,
      get showsPartialAnswer() {
        return responder.showsPartialAnswer;
      },
      respond: duringTurn(responder.respond),
      replaceResponse: duringTurn(
        (text: string, options?: { final?: boolean; suggestions?: readonly string[] }) =>
          responder.replaceResponse(text, {
            final: options?.final,
            suggestions: options?.suggestions,
            createOverflowLink: options?.final ? link : undefined,
          }),
      ),
      respondDiagnostic: duringTurn(responder.respondDiagnostic),
      attachBytes: duringTurn(
        attachBytes ??
          (async () => {
            throw Error("No admitted file destination");
          }),
      ),
      react: responder.react ? duringTurn(responder.react) : undefined,
    };
    const signal = state.turnCancellation?.signal;
    if (!signal) throw new Error("No active turn");
    const display = {
      name: platform.name,
      formattingGuide: platform.formattingGuide,
      channels: platform.channels.map(({ id, name }) => ({ id, name })),
      users: platform.users.map(({ id, userName, displayName }) => ({ id, userName, displayName })),
      showsSuggestedReplies: platform.showsSuggestedReplies === true,
      diagnostics: { showUsageSummary: platform.diagnostics?.showUsageSummary === true },
    };
    const submit = this.submissions.get(state);
    if (!submit) throw new Error("Session has no bound submission");
    const bind = this.options.withRunPublisher;
    const run = (emit: (event: RunEvent) => void) =>
      submit(
        message,
        sink,
        display,
        {
          emit,
          dispatch: ({ execute, turn, boundTools }: PiTurnExecution) => {
            if (!live || state.stopRequested || signal.aborted)
              throw new Error("Turn execution retired");
            return execute(turn, boundTools, emit, signal);
          },
        },
        signal,
      );
    try {
      return await (bind ? bind(state.address, state.sessionKey, run) : run(() => {}));
    } finally {
      live = false;
    }
  }
  private async createCurrentRunner(
    options: SessionStateOptions,
    sessionScope: Awaited<ReturnType<ChatHistorySync["resolveSessionScope"]>>,
    signal: AbortSignal,
  ) {
    return this.options.runnerFactory({
      address: options.address,
      sessionKey: options.sessionKey,
      trustModel: options.trustModel,
      signal,
      threadSessionName: buildThreadSessionName(sessionScope.threadRootMessage),
    });
  }

  private acquireState(
    options: SessionStateOptions & { currentMessageId?: string },
    history?: {
      chat: Pick<ReceiptRun["chat"], "read">;
      sessionStorage: ReceiptRun["sessionStorage"];
    },
  ) {
    const { address, sessionKey } = options;
    return this.sessions.acquire(address, sessionKey, (signal) =>
      this.materializeState(options, signal, history),
    );
  }

  private async materializeState(
    options: SessionStateOptions & { currentMessageId?: string },
    signal: AbortSignal,
    history?: {
      chat: Pick<ReceiptRun["chat"], "read">;
      sessionStorage: ReceiptRun["sessionStorage"];
    },
  ): Promise<ConversationState> {
    signal.throwIfAborted();
    const { address, sessionKey, currentMessageId } = options;
    const sessionScope = history
      ? await this.chatSessionManager.resolveSessionScope({
          chat: history.chat,
          storage: history.sessionStorage(),
          sessionKey,
          currentMessageId,
        })
      : { threadRootMessage: null };
    signal.throwIfAborted();
    const runner = await this.createCurrentRunner(options, sessionScope, signal);
    const state: ConversationState = {
      address,
      sessionKey,
      running: false,
      controls: Object.freeze({
        captureSessionViewer: runner.captureSessionViewer?.bind(runner),
        compact: runner.compact.bind(runner),
        syncChatHistory: runner.syncChatHistory.bind(runner),
        dispose: runner.dispose.bind(runner),
      }),
      stopRequested: false,
      lastAccessedAt: Date.now(),
      startedAt: 0,
    };
    this.submissions.set(state, runner.run.bind(runner));
    return state;
  }

  async shutdown(timeoutMs = 30_000): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;
    log.logInfo("Shutting down gracefully...");
    await this.sessions.shutdown(timeoutMs);
  }
}

function admittedSurfaces(actual: ReceiptRun) {
  return {
    chat: { read: actual.chat.read },
    projection: actual.workspaceProjection(),
    blockKit: actual.platform === "slack" ? actual.slackBlockKitStore() : undefined,
  };
}
