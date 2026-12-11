import { connectPublicListener } from "../public-occurrence.js";
import { listenSlackReceipts } from "./live-receipts.js";
import type { ConversationLogMessage, RunAnswer } from "../../office/types.js";
import { appendBotResponseLog, appendOfficeLog } from "../../office/log.js";
import { SessionStore } from "../../sessions/session-store.js";
import { continuedRunId } from "../../harness/continued-run.js";
import { SocketModeClient } from "@slack/socket-mode";
import type { KnownBlock } from "@slack/types";
import { WebAPIRateLimitedError, WebClient } from "@slack/web-api";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type {
  MessagingBot,
  ConversationContext,
  ConversationEvent,
  MessagingEventHandler,
  ConversationResponder,
  MessagingInfo,
} from "../../runtime/types.js";
import type { ConversationKind, OfficeAddress, PublishedAttachment } from "../../office/types.js";
import { createOfficeAddress, listRegisteredOffices } from "../../office/index.js";
import {
  createConversationEvent,
  createConversationMessage,
} from "../../runtime/conversation-input.js";
import type { Office, Workspace, PlatformChannelKind } from "../../office/types.js";
import { COMMAND_MANIFEST } from "../commands/manifest.js";
import type { SlackSlashRoute } from "../commands/types.js";
import {
  slackConversationAutoReplyMode,
  resolveConversationSettings,
} from "../../settings/index.js";
import { evaluateWithJev, JevNotConfiguredError } from "../../harness/jev.js";
import type { EventScheduler } from "../../events/scheduler.js";
import * as log from "../../log.js";
import { SlackSocketAgent } from "./socket-agent.js";
import type {
  SlackBlockAction,
  SlackBlockActionBody,
  SlackChannel,
  SlackEvent,
  SlackInput,
  SlackInputDelivery,
  SlackRawMessage,
  SlackReceiptClaim,
  SlackReceiptDecision,
  SlackMessagingBotOptions,
  SlackSocketConnection,
  SlackSocketEventArgs,
  SlackUser,
  SlackWebApi,
} from "./types.js";
import { readTextFileNoFollowIfExists } from "../../file-guards.js";
import { formatContinuingRun } from "../messages.js";
import {
  MessagingQueueMap,
  MessagingIntakeTracker,
  AttachmentRejectedError,
  writeResponseToFile,
  withRetry,
} from "../shared.js";
import { matchMagicWord, processMessageIntake } from "../intake.js";
import { readPlatformChannelKind, recordPlatformChannelKind } from "../../office/projection.js";
import { createSlackAdapters } from "./context.js";
import { registerThreadSession } from "../../sessions/chat-history-sync.js";
import {
  isSlackThreadSessionKey,
  parseSlackSessionKey,
  planSlackAdapterSession,
  planSlackEventAnchorRun,
  resolveSlackSessionKey,
  SLACK_ACTION_TS_PREFIX,
  slackConversationKind,
} from "./session.js";
import { reportUserFacingError } from "../../observability/index.js";
import { recordSlackUpdate } from "./update-diagnostics.js";
import { renderSlackBlocks, resolveSlackMentions } from "./blocks.js";
import {
  suggestedReplyOf,
  withTappedSuggestedReply,
  withSuggestedReplies,
} from "./suggested-replies.js";
import { buildAutoReplyState, JEV_ADDRESSED_INSTRUCTIONS } from "./auto-reply-context.js";
import { ownsBlockKitMessage, recordBlockKitMessage } from "./blockkit-ownership.js";
import { StreamStartLimiter } from "./stream-limits.js";
import { isRecord, errorMessage } from "../../unknown-values.js";
import {
  addressesMikan,
  decideSlackInput,
  MISSED_MENTION_WINDOW_SECONDS,
  missedSlackMentions,
  normalizeSlackMessage,
  slackActionInputId,
  unescapeSlackText,
} from "./input.js";
import { SlackReceipts } from "./receipts.js";

const SLACK_EVENT_ANCHOR_TEXT = "Working on it...";
const UNUSED_AGENT_EVENTS = [
  "app_home_opened",
  "app_context_changed",
  "assistant_thread_started",
  "assistant_thread_context_changed",
];

const THREAD_READ_LIMIT = 200;
const ACTIVE_THREAD_WINDOW_SECONDS = 24 * 60 * 60;

function newestSlackTs(timestamps: Iterable<string>): string | undefined {
  let newest: string | undefined;
  for (const ts of timestamps) {
    if (!Number.isFinite(Number(ts))) continue;
    if (newest === undefined || Number(ts) > Number(newest)) newest = ts;
  }
  return newest;
}

interface CommandAdapterInput {
  conversationId: string;
  userId: string;
  userName: string | undefined;
  text: string;
  ts: string;
  ephemeralChannelId?: string;
  threadTs?: string;
  sessionKey?: string;
}

const MAX_STREAM_TEXT_CHARS = 12_000;

export function chunkStreamText(text: string, limit = MAX_STREAM_TEXT_CHARS): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  for (let index = 0; index < text.length; index += limit) {
    chunks.push(text.slice(index, index + limit));
  }
  return chunks;
}

function slackIsRateLimited(err: Error): boolean {
  if (err instanceof WebAPIRateLimitedError) return true;
  if ((err as { code?: unknown }).code === "rate_limited") return true;
  const data = (err as { data?: { error?: string; response?: { status?: number } } }).data;
  return data?.error === "rate_limited" || data?.response?.status === 429;
}

const slackRetry = <T>(fn: () => Promise<T>): Promise<T> =>
  withRetry(fn, { isRateLimited: slackIsRateLimited });

function collectSlackText(value: unknown, parts: string[]): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) parts.push(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSlackText(item, parts);
    return;
  }
  if (typeof value !== "object") return;

  const obj = value as Record<string, unknown>;
  for (const key of ["text", "fallback", "title", "value"] as const) {
    collectSlackText(obj[key], parts);
  }
  collectSlackText(obj.fields, parts);
  collectSlackText(obj.elements, parts);
  collectSlackText(obj.blocks, parts);
}

function buildSlackAppMessageText(event: {
  text?: string;
  blocks?: unknown[];
  attachments?: unknown[];
}): string {
  const parts: string[] = [];
  collectSlackText(event.text, parts);
  collectSlackText(event.blocks, parts);
  collectSlackText(event.attachments, parts);
  const deduped = parts.filter((part, index) => parts.indexOf(part) === index);
  return unescapeSlackText(deduped.join("\n"));
}

export function italicizeLines(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.trim() ? `_${line}_` : line))
    .join("\n");
}

function withLoggedAck(event: string, payload: SlackSocketEventArgs): SlackSocketEventArgs {
  return {
    ...payload,
    ack: () =>
      payload.ack().catch((error: unknown) => {
        log.logWarning(
          `Slack ack failed for ${event}; Slack may redeliver it`,
          errorMessage(error),
        );
      }),
  };
}

const MRKDWN_CONTEXT_TEXT_LIMIT = 3000;

export function buildMrkdwnContextBlock(text: string): object {
  const blockText =
    text.length > MRKDWN_CONTEXT_TEXT_LIMIT
      ? text.substring(0, MRKDWN_CONTEXT_TEXT_LIMIT - 20) + "\n_(truncated)_"
      : text;
  return { type: "context", elements: [{ type: "mrkdwn", text: blockText }] };
}

class AttachmentDownloadHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function isRetryableAttachmentDownloadError(error: unknown): boolean {
  if (error instanceof AttachmentRejectedError) return false;
  if (!(error instanceof AttachmentDownloadHttpError)) return true;
  return error.status === 408 || error.status === 429 || error.status >= 500;
}

function assertSlackFileUrl(url: string): void {
  const { protocol, hostname } = new URL(url);
  if (protocol === "https:" && (hostname === "slack.com" || hostname.endsWith(".slack.com")))
    return;
  throw new AttachmentRejectedError(`refusing to send the bot token to ${hostname}`);
}

export class SlackMessagingBot implements MessagingBot {
  private socketClient: SlackSocketConnection;
  private webClient: SlackWebApi;
  private readonly statusClient: WebClient;
  private readonly fetchFn: typeof fetch;
  private readonly statusUpdates = new Map<string, Promise<void>>();
  private handler: MessagingEventHandler;
  readonly #connectLive: SlackMessagingBotOptions["connectLive"];
  private workspace: Workspace;
  private botToken: string;
  private botUserId: string | null = null;
  private botId: string | null = null;
  private teamId: string | null = null;

  private users = new Map<string, SlackUser>();
  private channels = new Map<string, SlackChannel>();
  private streamStarts = new StreamStartLimiter();
  private stopped = false;
  private readonly queues = new MessagingQueueMap("Slack", () => this.stopped);
  private intake = new MessagingIntakeTracker("Slack");
  private readonly receiptsByChannel = new Map<string, SlackReceipts>();
  private readonly joinReads = new Map<string, Promise<void>>();
  private eventScheduler: EventScheduler | null = null;

  private office(channelId: string): Office {
    return this.workspace.office(createOfficeAddress("slack", channelId));
  }

  private conversationDir(channelId: string): string {
    return this.office(channelId).dir;
  }

  private resolveReplyMode(address: OfficeAddress): "top-level" | "thread" {
    return (
      resolveConversationSettings(this.workspace.office(address)).slack?.replyMode ?? "top-level"
    );
  }

  private createContext(event: SlackEvent): ConversationContext {
    return createSlackAdapters(event, this, {
      replyMode: this.resolveReplyMode(event.address),
    });
  }

  readonly #publicReceipt: ReturnType<typeof connectPublicListener> | undefined;
  constructor(handler: MessagingEventHandler, config: SlackMessagingBotOptions) {
    this.#publicReceipt = config.connectPublic
      ? connectPublicListener("slack", config.connectPublic, () => this.teamId)
      : undefined;
    this.handler = handler;
    this.#connectLive = config.connectLive;
    this.workspace = config.workspace;
    this.botToken = config.botToken;
    this.fetchFn = config.fetch ?? ((input, init) => fetch(input, init));
    this.socketClient =
      config.socket ??
      new SocketModeClient({
        appToken: config.appToken,
        clientPingTimeout: 12_000,
        clientOptions: { agent: new SlackSocketAgent() },
      });
    this.webClient = config.webApi ?? new WebClient(config.botToken, { fetch: config.fetch });
    this.statusClient = new WebClient(config.botToken, {
      timeout: 3000,
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      fetch: config.fetch,
    });
  }

  setEventScheduler(scheduler: EventScheduler): void {
    this.eventScheduler = scheduler;
  }

  async start(): Promise<void> {
    this.stopped = false;
    const auth = await this.webClient.auth.test();
    this.botUserId = auth.user_id as string;
    this.botId = typeof auth.bot_id === "string" ? auth.bot_id : null;
    this.teamId = typeof auth.team_id === "string" ? auth.team_id : null;
    if (!this.teamId) {
      log.logWarning(
        "Slack did not return a workspace ID",
        "direct messages get no personal credentials",
      );
    }

    await Promise.all([this.fetchUsers(), this.fetchChannels()]);
    if (this.stopped) return;
    log.logInfo(`Loaded ${this.channels.size} channels, ${this.users.size} users`);
    this.backfillChannelKinds();

    await this.setupEventHandlers();
    await this.continueInterruptedRuns().catch((error) => {
      log.logWarning("Could not continue interrupted runs", errorMessage(error));
    });

    try {
      await this.socketClient.start();
    } catch (error) {
      if (this.stopped) return;
      throw error;
    }

    log.logConnected("Slack");

    void this.backfillAllChannels().catch((error) => {
      log.logWarning("Slack backfill failed", String(error));
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    try {
      await this.socketClient.disconnect();
    } finally {
      await this.intake.close();
      void this.queues.close();
    }
  }

  getUser(userId: string): SlackUser | undefined {
    return this.users.get(userId);
  }

  getChannel(channelId: string): SlackChannel | undefined {
    return this.channels.get(channelId);
  }

  getAllUsers(): SlackUser[] {
    return Array.from(this.users.values());
  }

  getAllChannels(): SlackChannel[] {
    return Array.from(this.channels.values());
  }

  resolveMentions(text: string): string {
    return resolveSlackMentions(text, this.users.values());
  }

  async postMessage(
    channel: string,
    text: string,
    threadTs?: string,
    suggestions?: readonly string[],
  ): Promise<string> {
    return slackRetry(async () => {
      const payload = {
        channel,
        thread_ts: threadTs,
        ...withSuggestedReplies(renderSlackBlocks(this.resolveMentions(text)), suggestions),
      };
      const result = await this.webClient.chat.postMessage(payload);
      return result.ts as string;
    });
  }

  async addReaction(channel: string, messageTs: string, emoji: string): Promise<void> {
    const name = emoji.replace(/^:|:$/g, "");
    await slackRetry(async () => {
      try {
        await this.webClient.reactions.add({ channel, timestamp: messageTs, name });
      } catch (err) {
        if ((err as { data?: { error?: string } })?.data?.error === "already_reacted") return;
        throw err;
      }
    });
  }

  async postEphemeral(
    channel: string,
    user: string,
    text: string,
    threadTs?: string,
    blocks?: object[],
  ): Promise<void> {
    return slackRetry(async () => {
      await this.webClient.chat.postEphemeral({
        channel,
        user,
        text,
        blocks: blocks as KnownBlock[] | undefined,
        thread_ts: threadTs || undefined,
      });
    });
  }

  async postEphemeralBlocks(
    channel: string,
    user: string,
    text: string,
    blocks: object[],
    threadTs?: string,
  ): Promise<void> {
    return this.postEphemeral(channel, user, text, threadTs, blocks);
  }

  async postMessageBlocks(
    channel: string,
    text: string,
    blocks: object[],
    threadTs?: string,
  ): Promise<string> {
    return slackRetry(async () => {
      const payload = {
        channel,
        text,
        blocks: blocks as KnownBlock[],
        thread_ts: threadTs,
      };
      const result = await this.webClient.chat.postMessage(payload);
      return result.ts as string;
    });
  }

  async updateMessageBlocks(
    channel: string,
    ts: string,
    text: string,
    blocks: object[],
  ): Promise<void> {
    return slackRetry(async () => {
      await this.webClient.chat.update({ channel, ts, text, blocks: blocks as KnownBlock[] });
    });
  }

  async postPrivate(conversationId: string, userId: string, text: string): Promise<void> {
    await this.postEphemeral(conversationId, userId, text);
  }

  async postPrivateDiagnostic(
    conversationId: string,
    userId: string,
    text: string,
    options?: { style?: "muted" | "error" },
  ): Promise<void> {
    if (options?.style !== "muted") {
      await this.postEphemeral(
        conversationId,
        userId,
        options?.style === "error" ? italicizeLines(text) : text,
      );
      return;
    }
    await this.postEphemeralBlocks(conversationId, userId, text, [buildMrkdwnContextBlock(text)]);
  }

  private async openDirectConversation(userId: string): Promise<string> {
    return slackRetry(async () => {
      const result = await this.webClient.conversations.open({ users: userId });
      const channelId = result.channel?.id;
      if (!channelId) {
        throw new Error(`Failed to open DM for user ${userId}`);
      }
      return channelId;
    });
  }

  async updateMessage(
    channel: string,
    ts: string,
    text: string,
    suggestions?: readonly string[],
  ): Promise<void> {
    return slackRetry(async () => {
      const payload = {
        channel,
        ts,
        ...withSuggestedReplies(renderSlackBlocks(this.resolveMentions(text)), suggestions),
      };
      try {
        await this.webClient.chat.update(payload);
      } catch (error) {
        recordSlackUpdate(this, { channel, ts }, text, payload, { error });
        throw error;
      }
      recordSlackUpdate(this, { channel, ts }, text, payload, { success: true });
    });
  }

  tryReserveStreamStart(): boolean {
    return this.streamStarts.tryReserve();
  }

  async startMessageStream(
    channel: string,
    text: string,
    threadTs?: string,
    recipientUserId?: string,
  ): Promise<string> {
    const [head, ...tail] = chunkStreamText(text);
    const ts = await slackRetry(async () => {
      const result = await this.webClient.apiCall("chat.startStream", {
        channel,
        markdown_text: this.resolveMentions(head ?? ""),
        thread_ts: threadTs || undefined,
        recipient_team_id: this.teamId || undefined,
        recipient_user_id: recipientUserId || undefined,
      });
      const streamTs = (result as { ts?: string }).ts;
      if (!streamTs) throw new Error("Slack chat.startStream did not return ts");
      return streamTs;
    });
    for (const part of tail) await this.appendStreamChunk(channel, ts, part);
    return ts;
  }

  async appendMessageStream(channel: string, ts: string, text: string): Promise<void> {
    for (const part of chunkStreamText(text)) {
      await this.appendStreamChunk(channel, ts, part);
    }
  }

  private async appendStreamChunk(channel: string, ts: string, text: string): Promise<void> {
    return slackRetry(async () => {
      await this.webClient.apiCall("chat.appendStream", {
        channel,
        ts,
        markdown_text: this.resolveMentions(text),
      });
    });
  }

  async stopMessageStream(channel: string, ts: string): Promise<void> {
    return slackRetry(async () => {
      await this.webClient.apiCall("chat.stopStream", { channel, ts });
    });
  }

  async deleteMessage(channel: string, ts: string): Promise<void> {
    return slackRetry(async () => {
      await this.webClient.chat.delete({ channel, ts });
    });
  }

  async setAssistantStatus(channel: string, threadTs: string, status: string): Promise<void> {
    const key = `${channel}:${threadTs}`;
    const previous = this.statusUpdates.get(key) ?? Promise.resolve();
    const update = previous
      .catch(() => undefined)
      .then(async () => {
        await this.statusClient.assistant.threads.setStatus({
          channel_id: channel,
          thread_ts: threadTs,
          status,
        });
      });
    this.statusUpdates.set(key, update);
    try {
      await update;
    } finally {
      if (this.statusUpdates.get(key) === update) this.statusUpdates.delete(key);
    }
  }

  async postInThread(channel: string, threadTs: string, text: string): Promise<string> {
    return this.postMessage(channel, text, threadTs);
  }

  async postInThreadBlocks(
    channel: string,
    threadTs: string,
    text: string,
    blocks: object[],
  ): Promise<string> {
    return this.postMessageBlocks(channel, text, blocks, threadTs);
  }

  async uploadFile(
    channel: string,
    filePath: string,
    title?: string,
    threadTs?: string,
  ): Promise<void> {
    return slackRetry(async () => {
      const fileName = title || basename(filePath);
      const fileContent = readFileSync(filePath);
      await this.webClient.files.uploadV2({
        channel_id: channel,
        file: fileContent,
        filename: fileName,
        title: fileName,
        ...(threadTs ? { thread_ts: threadTs } : {}),
      } as Parameters<SlackWebApi["files"]["uploadV2"]>[0]);
    });
  }

  logToFile(channel: string, entry: ConversationLogMessage): void {
    appendOfficeLog(this.workspace.office(createOfficeAddress("slack", channel)), entry);
  }

  logBotResponse(
    channel: string,
    text: string,
    ts: string,
    threadTs?: string,
    {
      slackBlocks,
      answer,
      suggestions,
    }: { slackBlocks?: object[]; answer?: RunAnswer; suggestions?: readonly string[] } = {},
  ): void {
    appendBotResponseLog(this.workspace.office(createOfficeAddress("slack", channel)), {
      text,
      ts,
      threadTs,
      answer,
      platform: "slack",
      slackBlocks,
      suggestions,
    });
  }

  recordBlockKitMessage(channel: string, ts: string, threadTs?: string): void {
    recordBlockKitMessage(this.office(channel), ts, threadTs);
  }

  ownsBlockKitMessage(channel: string, ts: string, threadTs?: string): boolean {
    return ownsBlockKitMessage(this.office(channel), ts, threadTs);
  }

  getMessagingInfo(): MessagingInfo {
    return {
      name: "slack",
      trustModel: "membership",
      continuesInterruptedRuns: true,
      showsSuggestedReplies: true,
      formattingGuide:
        '## Slack Formatting\nWrite standard Markdown/GFM: **bold**, _italic_, ~~strike~~, `code`, fenced code blocks, [links](url), lists, and pipe tables (rendered as native Slack tables).\nDo NOT use Slack mrkdwn syntax like *single-asterisk bold* or <url|label> links.\n## Slack Rendering\n- The Slack adapter renders responses natively from standard Markdown. Answer in normal Markdown/GFM.\n- Markdown pipe tables are rendered as native Slack tables.\n- For interactive elements (buttons, select menus), use the slack_blockkit tool; user interactions arrive as "[Slack action] <action_id>: <value>" messages.\n',
      channels: this.getAllChannels().map((c) => ({ id: c.id, name: c.name })),
      users: this.getAllUsers().map((u) => ({
        id: u.id,
        userName: u.userName,
        displayName: u.displayName,
      })),
      diagnostics: {
        showUsageSummary: true,
      },
    };
  }

  conversationKindOf(conversationId: string): ConversationKind {
    return slackConversationKind(conversationId);
  }

  enqueueEvent(event: ConversationEvent): boolean {
    if (this.stopped) return false;
    const conversationId = event.address.conversationId;
    if (event.sessionKey) {
      const session = parseSlackSessionKey(event.sessionKey);
      const inSession = {
        ...event,
        thread_ts: event.thread_ts ?? (session.kind === "thread" ? session.threadTs : undefined),
      };
      return this.queues.get(event.sessionKey).offerEvent(event, () => this.runEvent(inSession));
    }
    return this.queues.get(conversationId).offerEvent(event, async () => {
      let anchorTs: string | undefined;
      if (!event.thread_ts) {
        try {
          anchorTs = await this.postMessage(conversationId, SLACK_EVENT_ANCHOR_TEXT);
        } catch (err) {
          log.logWarning(
            `Failed to post Slack event anchor for ${conversationId}`,
            errorMessage(err),
          );
          reportUserFacingError(err, {
            domain: "events",
            surface: "event_delivery",
            operation: "slack_anchor_post",
            severity: "error",
            platform: "slack",
            context: {
              conversationId,
              conversationKind: event.conversationKind,
              eventTs: event.ts,
              textLength: event.text.length,
            },
          });
          throw err;
        }
      }
      const eventPlan = planSlackEventAnchorRun(event, anchorTs);
      const eventForRun = eventPlan.event;
      if (eventPlan.initialMessageTs && eventForRun.sessionKey) {
        await registerThreadSession({
          office: this.office(conversationId),
          sessionKey: eventForRun.sessionKey,
        });
      }

      const runQueueKey = planSlackAdapterSession(eventForRun, {
        initialMessageTs: eventPlan.initialMessageTs,
      }).sessionKey;
      const run = () => this.runEvent(eventForRun, eventPlan.initialMessageTs);
      const runQueue = this.queues.get(runQueueKey);
      if (!runQueue.enqueue(run)) {
        await runQueue.close();
        await run();
      }
    });
  }

  private runEvent(event: ConversationEvent, initialMessageTs?: string): Promise<void> {
    const conversationId = event.address.conversationId;
    const slackEvent = createConversationEvent({
      platform: "slack",
      address: event.address,
      type: event.type as SlackEvent["type"],
      conversationId,
      conversationKind: event.conversationKind,
      channel: conversationId,
      ts: event.ts,
      thread_ts: event.thread_ts,
      user: event.user,
      text: event.text,
      attachments: event.attachments,
      sessionKey: event.sessionKey,
    }) as SlackEvent;
    const context = createSlackAdapters(slackEvent, this, {
      initialMessageTs,
      replyMode: this.resolveReplyMode(event.address),
    });
    return this.handler.handleEvent(event, this, context);
  }

  private async resolveQueueKey(conversationId: string, sessionKey: string): Promise<string> {
    if (!isSlackThreadSessionKey(sessionKey)) return sessionKey;
    if (this.handler.isRunning(createOfficeAddress("slack", conversationId), sessionKey)) {
      return sessionKey;
    }
    return (await this.hasKnownThreadSession(conversationId, sessionKey))
      ? sessionKey
      : conversationId;
  }

  private async continueInterruptedRuns(): Promise<void> {
    let continued = 0;
    for (const channelId of this.channels.keys()) {
      if (this.stopped) return;
      const office = this.office(channelId);
      const sessionKeys = await SessionStore.continueInterrupted(office);
      if (sessionKeys.length === 0) continue;
      for (const sessionKey of sessionKeys) {
        const ref = parseSlackSessionKey(sessionKey);
        const threadTs = ref.kind === "thread" ? ref.threadTs : undefined;
        const direct = this.channelKindFor(channelId) === "im";
        this.enqueueContinuation({
          type: direct ? "dm" : "mention",
          conversationKind: direct ? "direct" : "shared",
          address: createOfficeAddress("slack", channelId),
          channel: channelId,
          user: "",
          ts: continuedRunId(sessionKey),
          thread_ts: threadTs,
          sessionKey,
          text: formatContinuingRun(this),
        });
        continued += 1;
      }
    }
    log.logInfo(`Continued ${continued} interrupted runs`);
  }

  private enqueueContinuation(event: SlackEvent & { sessionKey: string }): void {
    void (
      event.thread_ts
        ? this.postInThread(event.channel, event.thread_ts, event.text)
        : this.postMessage(event.channel, event.text)
    ).catch((error) =>
      log.logWarning("Could not post the continuation notice", errorMessage(error)),
    );
    this.queues
      .get(event.sessionKey)
      .enqueue(() =>
        this.handler.handleEvent(
          { ...event, attachments: undefined },
          this,
          this.createContext(event),
        ),
      );
  }

  private hasKnownThreadSession(conversationId: string, sessionKey: string): Promise<boolean> {
    return SessionStore.exists(this.office(conversationId), sessionKey);
  }

  private channelKindFor(channelId: string): PlatformChannelKind | undefined {
    if (channelId.startsWith("D")) return "im";
    const channel = this.channels.get(channelId);
    if (!channel) return undefined;
    if (channel.name.startsWith("DM:")) return "im";
    if (channel.isExternallyShared) return "external";
    if (channel.isPrivate === true) return "private_channel";
    if (channel.isPrivate === false) return "public_channel";
    return undefined;
  }

  private backfillChannelKinds(): void {
    let recorded = 0;
    for (const record of listRegisteredOffices(this.workspace.stateDir)) {
      if (record.platform !== "slack") continue;
      const kind = this.channelKindFor(record.conversationId);
      if (!kind) continue;
      try {
        const office = this.workspace.office(record);
        if (readPlatformChannelKind(office) === kind) continue;
        recordPlatformChannelKind(office, kind);
        recorded++;
      } catch (err) {
        log.logWarning("Failed to backfill Slack channel kind", String(err));
      }
    }
    if (recorded > 0) log.logInfo(`Recorded channel kind for ${recorded} Slack offices`);
  }

  private processSlackMessageIntake(options: {
    event: SlackEvent;
    attachmentsPromise: Promise<PublishedAttachment[]>;
    commitPublic?: () => Promise<void>;
    queueKey: string;
    addressed: boolean;
    magicWordAddressed: boolean;
    settle: () => void;
  }): Promise<void> {
    const kind = this.channelKindFor(options.event.address.conversationId);
    if (kind) {
      try {
        recordPlatformChannelKind(this.workspace.office(options.event.address), kind);
      } catch (err) {
        log.logWarning("Failed to record Slack channel kind", String(err));
      }
    }
    const absorbAttachmentFailure = () => {
      void options.attachmentsPromise.catch((err) => {
        log.logWarning("Failed to log Slack message", String(err));
      });
    };
    return processMessageIntake({
      commitPublic: options.commitPublic,
      eventBase: options.event as unknown as ConversationEvent,
      addressed: options.addressed,
      magicWord: {
        addressed: options.magicWordAddressed,
        scopeFallback: "top-level",
      },
      busyPolicy: "queue",
      logEntryBase: {},
      processAttachments: () => options.attachmentsPromise,
      queueKey: options.queueKey,
      enqueue: (queueKey, work) =>
        this.queues.get(queueKey).admit(() => work().finally(options.settle)),
      react: (emoji) => this.addReaction(options.event.channel, options.event.ts, emoji),
      handler: this.handler,
      bot: this,
      createContext: (event) => this.createContext(event as SlackEvent),
      deferAttachmentsUntilRun: true,
    }).then(
      (outcome) => {
        if (outcome === "enqueued") return;
        absorbAttachmentFailure();
        options.settle();
      },
      (err) => {
        log.logWarning("Slack message intake failed", String(err));
        absorbAttachmentFailure();
        options.settle();
      },
    );
  }

  private createCommandAdapters(input: CommandAdapterInput): ConversationContext {
    const { conversationId, userId, userName, text, ts, ...options } = input;
    const message = createConversationMessage({
      platform: "slack",
      conversationId,
      id: ts,
      sessionKey: options.sessionKey ?? conversationId,
      conversationKind: options.ephemeralChannelId ? "shared" : "direct",
      userId,
      userName,
      text,
      attachments: [],
    });

    const respond = async (responseText: string, blocks?: object[]) => {
      if (options.ephemeralChannelId) {
        await this.postEphemeral(
          options.ephemeralChannelId,
          userId,
          responseText,
          options.threadTs,
          blocks,
        );
        return;
      }
      const messageTs = blocks
        ? await this.postMessageBlocks(conversationId, responseText, blocks)
        : await this.postMessage(conversationId, responseText);
      this.logBotResponse(conversationId, responseText, messageTs);
    };

    const responder: ConversationResponder = {
      respond,
      replaceResponse: (responseText) => respond(responseText),
      respondDiagnostic: async (
        responseText: string,
        responseOptions?: { style?: "muted" | "error" },
      ) => {
        if (responseOptions?.style === "muted") {
          await respond(responseText, [buildMrkdwnContextBlock(responseText)]);
          return;
        }
        await respond(
          responseOptions?.style === "error" ? italicizeLines(responseText) : responseText,
        );
      },
      setTyping: async () => {},
      setWorking: async () => {},
      uploadFile: async (filePath: string, title?: string) => {
        await this.uploadFile(conversationId, filePath, title);
      },
      deleteResponse: async () => {},
    };

    return {
      address: message.address,
      message,
      responder,
      platform: this.getMessagingInfo(),
    };
  }

  private buildSlashCommandEvent(
    payload: {
      command: string;
      text?: string;
      channel_id: string;
      user_id: string;
      user_name?: string;
      thread_ts?: string;
    },
    options: { type?: ConversationEvent["type"]; includeText?: boolean; thread?: boolean } = {},
  ): { event: ConversationEvent; context: ConversationContext } {
    const conversationId = payload.channel_id;
    const isDirectMessage = conversationId.startsWith("D");
    const createdAt = new Date();
    const eventTs = (createdAt.getTime() / 1000).toFixed(6);
    const userName = payload.user_name ?? this.getUser(payload.user_id)?.userName;
    const commandSuffix = options.includeText ? payload.text?.trim() : undefined;
    const commandText = commandSuffix ? `${payload.command} ${commandSuffix}` : payload.command;
    const threadTs = options.thread ? payload.thread_ts : undefined;
    const sessionKey = options.thread
      ? resolveSlackSessionKey(conversationId, threadTs)
      : conversationId;

    this.logToFile(conversationId, {
      date: createdAt.toISOString(),
      ts: eventTs,
      user: payload.user_id,
      userName,
      text: commandText,
      attachments: [],
      isMessagingBot: false,
      threadTs: threadTs || undefined,
    });

    const event = createConversationEvent({
      platform: "slack",
      conversationId,
      type: options.type ?? (isDirectMessage ? "dm" : "mention"),
      conversationKind: isDirectMessage ? "direct" : "shared",
      ts: eventTs,
      user: payload.user_id,
      text: commandText,
      attachments: [],
      thread_ts: threadTs || undefined,
      sessionKey,
    });

    const context = this.createCommandAdapters({
      conversationId,
      userId: payload.user_id,
      userName,
      text: commandText,
      ts: eventTs,
      ephemeralChannelId: isDirectMessage ? undefined : conversationId,
      threadTs,
      sessionKey,
    });

    return { event, context };
  }

  async #routeSlashCommand(
    route: SlackSlashRoute,
    payload: {
      trigger_id?: string;
      command: string;
      text?: string;
      channel_id: string;
      user_id: string;
      user_name?: string;
      thread_ts?: string;
    },
  ): Promise<void> {
    const { event, context } = this.buildSlashCommandEvent(payload, {
      includeText: route.includeText,
      thread: route.thread,
      type: route.privateCommand
        ? payload.channel_id.startsWith("D")
          ? ("dm" as const)
          : ("private_command" as const)
        : undefined,
    });
    const commit = this.#publicReceipt?.({
      conversation: payload.channel_id,
      thread: event.thread_ts,
      kind: event.conversationKind,
      type: event.type,
      occurrence: event.ts,
      nativeId: payload.trigger_id && `slash:${payload.trigger_id}`,
      actor: payload.user_id,
      actorName: payload.user_name,
      text: event.text,
      materialize: async () => [],
      responder: context.responder,
      bot: this,
    });
    if (commit) await commit();
    else await this.handler.handleEvent(event, this, context);
  }

  private async setupEventHandlers(): Promise<void> {
    this.socketClient.on("error", (err: unknown) => {
      log.logWarning("Slack socket error", err ? String(err) : "");
    });
    let connectionLostAt: number | undefined;
    this.socketClient.on("close", () => {
      if (this.stopped || connectionLostAt !== undefined) return;
      connectionLostAt = Date.now();
      log.logWarning("Slack connection lost; reconnecting");
    });
    this.socketClient.on("connected", () => {
      if (connectionLostAt === undefined) return;
      const seconds = Math.round((Date.now() - connectionLostAt) / 1000);
      connectionLostAt = undefined;
      log.logInfo(`Slack reconnected after ${seconds}s`);
    });

    const on = (event: string, handle: (args: SlackSocketEventArgs) => Promise<void> | void) =>
      this.socketClient.on(event, (payload) =>
        this.intake.run(async () => {
          const { body } = payload;
          const installation = isRecord(body)
            ? (body.team_id ?? (isRecord(body.team) ? body.team.id : undefined))
            : undefined;
          if (this.#publicReceipt && (!this.teamId || installation !== this.teamId)) {
            await payload.ack();
            return;
          }
          await handle(withLoggedAck(event, payload));
        }),
      );
    on("app_mention", (payload) => this.#handleMessageEvent(payload));
    if (this.#connectLive) {
      await this.#connectLive(
        await listenSlackReceipts({
          socket: { on },
          web: {
            auth: this.webClient.auth,
            users: {
              info: (args) =>
                this.webClient.users.info
                  ? this.webClient.users.info(args)
                  : this.statusClient.users.info(args),
            },
            conversations: this.webClient.conversations,
            chat: this.webClient.chat,
          },
          ordinaryChannel: (payload) => this.#handleMessageEvent(payload),
          publishFiles: (channel, files) =>
            this.processAttachments(
              channel,
              files.map(({ id, name, url }) => ({ id, name, url_private_download: url })),
            ),
        }),
      );
    } else on("message", (payload) => this.#handleMessageEvent(payload));
    on("slash_commands", (payload) => this.#handleSlashCommand(payload));
    for (const event of UNUSED_AGENT_EVENTS) on(event, ({ ack }) => void ack());
    const blockAction = ({ body, ack }: SlackSocketEventArgs) =>
      this.#handleBlockAction({ body: body as SlackBlockActionBody, ack });
    on("block_actions", blockAction);
    on("interactive", blockAction);
  }

  private async evaluateJevAddressed(event: SlackEvent): Promise<boolean> {
    if (!event.text.trim() || matchMagicWord(event.text) === "stop") return false;

    try {
      const user = this.users.get(event.user);
      const state = buildAutoReplyState(this.conversationDir(event.channel), event, {
        speaker: user?.displayName ?? user?.userName,
        resolveName: (id) => this.users.get(id)?.displayName ?? this.users.get(id)?.userName,
        botUserId: this.botUserId,
      });
      const result = await evaluateWithJev(
        state,
        { addressed: { type: "boolean", instructions: JEV_ADDRESSED_INSTRUCTIONS } },
        { caller: "slack_auto_reply" },
      );
      const probability = result.answers.addressed.probability;
      log.logInfo(
        `[${event.channel}] jev auto-reply: probability=${probability.toFixed(2)} addressed=${probability > 0.5} text="${event.text.slice(0, 80)}"`,
      );
      return probability > 0.5;
    } catch (err) {
      if (err instanceof JevNotConfiguredError) {
        log.logWarning(
          "Slack auto-reply jev mode has no Jev provider key; treating message as unaddressed",
          String(err),
        );
        return false;
      }
      reportUserFacingError(err, {
        domain: "chat_platform",
        surface: "slack_auto_reply_jev",
        operation: "evaluate",
        severity: "warning",
        context: { conversationId: event.address.conversationId },
      });
      return false;
    }
  }

  async #handleMessageEvent({ event, ack }: SlackSocketEventArgs): Promise<void> {
    const message = event as SlackRawMessage;
    const input = message.channel ? this.normalize(message, message.channel, "live") : undefined;
    const claim = input && this.receipts(input.channel).claim(input, Date.now());
    ack();
    if (!input) return;
    if (!claim) {
      log.logInfo(`[${input.channel}] Ignoring redelivered message ${input.ts}`);
      return;
    }
    if (input.kind !== "join") await this.afterJoinRead(input.channel);
    await this.#handleInput(input, claim, { missed: false, logged: false });
  }

  private normalize(
    message: SlackRawMessage,
    channel: string,
    delivery: SlackInputDelivery,
  ): SlackInput | undefined {
    return normalizeSlackMessage(message, {
      channel,
      delivery,
      botUserId: this.botUserId,
      botId: this.botId,
      isHuman: (userId) => this.users.get(userId)?.isBot === false,
    });
  }

  private receipts(channelId: string): SlackReceipts {
    let receipts = this.receiptsByChannel.get(channelId);
    if (!receipts) {
      receipts = SlackReceipts.open(this.office(channelId).stateDir, Date.now());
      this.receiptsByChannel.set(channelId, receipts);
    }
    return receipts;
  }

  async #handleInput(
    input: SlackInput,
    claim: SlackReceiptClaim,
    history: { missed: boolean; logged: boolean },
  ): Promise<void> {
    const receipts = this.receipts(input.channel);
    if (input.kind === "join") {
      this.readHistoryOnJoin(input.channel, input.ts);
      receipts.finish(input.id, "record");
      return;
    }
    if (input.sender !== "human" || !input.user) {
      if (!history.logged) await this.logOtherSender(input);
      receipts.finish(input.id, "record");
      return;
    }

    const event = createConversationEvent({
      platform: "slack",
      conversationId: input.channel,
      type: (input.direct ? "dm" : "mention") as SlackEvent["type"],
      conversationKind: input.direct ? "direct" : "shared",
      ts: input.ts,
      thread_ts: input.thread,
      user: input.user,
      text: input.text,
      sessionKey: resolveSlackSessionKey(input.channel, input.thread),
      channel: input.channel,
      files: input.message.files,
      requestId: input.id,
    }) as SlackEvent & { sessionKey: string };

    const resumedRun =
      claim === "resumed" && input.delivery === "live" && receipts.decisionOf(input.id) === "run";
    const decision = resumedRun ? "run" : await this.decide(input, event, history.missed);
    if (decision === "record") {
      if (!history.logged) await this.logUserMessage(event);
      receipts.finish(input.id, "record");
      return;
    }

    receipts.decide(input.id, decision, event.sessionKey);
    if (
      claim === "resumed" &&
      (await SessionStore.hasRequest(this.office(input.channel), event.sessionKey, input.id))
    ) {
      log.logInfo(`[${input.channel}] Already answered ${input.ts}`);
      receipts.finish(input.id);
      return;
    }
    if (input.delivery === "history") {
      log.logInfo(`[${input.channel}] Answering ${input.ts}, missed while mikan was not running`);
    }
    const attachmentsPromise = this.logUserMessage(event, history.logged);
    await this.processSlackMessageIntake({
      event,
      attachmentsPromise,
      commitPublic: this.#publicReceipt?.({
        conversation: input.channel,
        thread: input.thread,
        kind: event.conversationKind,
        type: event.type,
        occurrence: input.ts,
        nativeId: input.ts,
        actor: input.user,
        actorName: this.getUser(input.user)?.userName,
        text: input.text,
        materialize: () => attachmentsPromise,
        bot: this,
        responder: this.createContext(event).responder,
      }),
      queueKey: await this.resolveQueueKey(input.channel, event.sessionKey),
      addressed: decision === "run",
      magicWordAddressed: addressesMikan(input),
      settle: () => receipts.finish(input.id),
    });
  }

  private async decide(
    input: SlackInput,
    event: SlackEvent,
    missed: boolean,
  ): Promise<SlackReceiptDecision> {
    const decision = decideSlackInput(input, {
      autoReply: slackConversationAutoReplyMode(this.workspace.office(event.address)),
      missed,
    });
    if (decision !== "judge") return decision;
    return (await this.evaluateJevAddressed(event)) ? "run" : "record";
  }

  async #handleSlashCommand({ body, ack }: SlackSocketEventArgs): Promise<void> {
    const payload = body as {
      trigger_id?: string;
      command?: string;
      text?: string;
      channel_id?: string;
      user_id?: string;
      user_name?: string;
      thread_ts?: string;
    };

    await ack();

    if (
      (this.#publicReceipt && !payload.trigger_id) ||
      !payload.command ||
      !payload.channel_id ||
      !payload.user_id
    ) {
      return;
    }

    const { command, text, channel_id, user_id, user_name, thread_ts } = payload;
    const entry = COMMAND_MANIFEST.find((candidate) => candidate.slackCommand === command);
    if (!entry) return;

    if (!entry.slackRoute) return;
    try {
      await this.#routeSlashCommand(entry.slackRoute, {
        trigger_id: payload.trigger_id,
        command,
        text,
        channel_id,
        user_id,
        user_name,
        thread_ts,
      });
    } catch (err) {
      log.logWarning("Slack slash command error", errorMessage(err));
    }
  }

  async #handleBlockAction({
    body,
    ack,
  }: {
    body: SlackBlockActionBody;
    ack: () => void;
  }): Promise<void> {
    const action = body.actions?.[0];
    const channelId = body.container?.channel_id;
    const userId = body.user?.id;
    const nativeTs = action?.action_ts;
    const trigger = body.trigger_id;
    const messageTs = body.container?.message_ts;
    const anchor =
      typeof trigger === "string" && trigger.trim()
        ? ["trigger", trigger]
        : typeof messageTs === "string" && messageTs.trim()
          ? ["message", messageTs, userId]
          : undefined;
    const occurrence =
      typeof nativeTs === "string" && /^\d+\.\d+$/.test(nativeTs)
        ? nativeTs
        : anchor && typeof action?.action_id === "string" && action.action_id.trim()
          ? JSON.stringify([...anchor, action.action_id])
          : undefined;
    if (!action || !channelId || !userId || !occurrence) {
      ack();
      return;
    }
    const id = slackActionInputId(channelId, occurrence);
    const receivedAt = Date.now();
    const claim = this.receipts(channelId).claim(
      {
        id,
        ts: occurrence === nativeTs ? nativeTs : String(receivedAt / 1000),
        thread: body.container?.thread_ts,
      },
      receivedAt,
    );
    ack();
    if (!claim) {
      log.logInfo(`[${channelId}] Ignoring redelivered action ${occurrence}`);
      return;
    }
    await this.#handleSlackInteraction(body, action, { channelId, userId, id, occurrence, claim });
  }

  async #handleSlackInteraction(
    body: SlackBlockActionBody,
    action: SlackBlockAction,
    tap: {
      channelId: string;
      userId: string;
      id: string;
      occurrence: string;
      claim: SlackReceiptClaim;
    },
  ): Promise<void> {
    const { channelId, userId } = tap;
    const container = body.container ?? {};
    const receipts = this.receipts(channelId);

    const selectedOption = action.selected_option;
    const selectedOptions = Array.isArray(action.selected_options)
      ? action.selected_options
      : undefined;
    const threadTs = container.thread_ts;
    const sessionKey = resolveSlackSessionKey(channelId, threadTs);

    const selectedText = selectedOption?.text?.text ?? selectedOption?.value;
    const selectedTexts = selectedOptions?.map((option) => option.text?.text ?? option.value);
    const valueText = selectedTexts?.length
      ? selectedTexts.join(", ")
      : (selectedText ?? action.value ?? action.action_id);
    const suggestedReply = suggestedReplyOf(action);
    const text = suggestedReply ?? `[Slack action] ${action.action_id}: ${valueText}`;
    const ts = `${SLACK_ACTION_TS_PREFIX}${tap.occurrence}`;

    receipts.decide(tap.id, "run", sessionKey);
    if (tap.claim === "new") {
      this.logSlackInteraction(body, action, { channelId, userId, ts, text });
    } else if (await SessionStore.hasRequest(this.office(channelId), sessionKey, tap.id)) {
      receipts.finish(tap.id);
      return;
    }

    const event = createConversationEvent({
      platform: "slack",
      conversationId: channelId,
      type: "slack_action",
      conversationKind: channelId.startsWith("D") ? "direct" : "shared",
      ts,
      user: userId,
      text,
      attachments: [],
      thread_ts: threadTs || undefined,
      sessionKey,
      requestId: tap.id,
    });

    const slackEvent: SlackEvent = {
      ...createConversationEvent({
        platform: "slack",
        conversationId: channelId,
        type: (event.conversationKind === "direct" ? "dm" : "mention") as SlackEvent["type"],
        conversationKind: event.conversationKind,
        ts,
        thread_ts: threadTs,
        user: userId,
        text,
        attachments: [],
        sessionKey,
        requestId: tap.id,
      }),
      channel: channelId,
      attachments: [],
    };
    const context = this.createContext(slackEvent);
    const commit = this.#publicReceipt?.({
      conversation: channelId,
      thread: threadTs,
      kind: event.conversationKind,
      type: event.type,
      occurrence: ts,
      nativeId: ts,
      actor: userId,
      text,
      materialize: async () => [],
      responder: context.responder,
      bot: this,
    });
    this.queues.get(await this.resolveQueueKey(channelId, sessionKey)).enqueue(async () => {
      try {
        if (commit) await commit();
        else await this.handler.handleEvent(event, this, context);
      } finally {
        receipts.finish(tap.id);
      }
    });
    if (suggestedReply !== undefined) {
      await this.showTappedSuggestedReply(channelId, body.message, {
        userId,
        text: suggestedReply,
      });
    }
  }

  private logSlackInteraction(
    body: SlackBlockActionBody,
    action: SlackBlockAction,
    tap: { channelId: string; userId: string; ts: string; text: string },
  ): void {
    const { channelId, userId, ts, text } = tap;
    const container = body.container ?? {};
    const selectedOption = action.selected_option;
    const selectedOptions = Array.isArray(action.selected_options)
      ? action.selected_options
      : undefined;
    this.logToFile(channelId, {
      date: new Date().toISOString(),
      ts,
      threadTs: container.thread_ts || undefined,
      user: userId,
      userName: body.user?.username ?? body.user?.name,
      text,
      attachments: [],
      isMessagingBot: false,
      platform: "slack",
      slackInteraction: {
        type: "block_actions",
        actionId: action.action_id,
        blockId: action.block_id,
        actionType: action.type,
        value: action.value,
        selectedOption: selectedOption
          ? { text: selectedOption.text?.text, value: selectedOption.value }
          : undefined,
        selectedOptions: selectedOptions?.map((option) => ({
          text: option.text?.text,
          value: option.value,
        })),
        messageTs: container.message_ts,
      },
    });
  }

  private async showTappedSuggestedReply(
    channelId: string,
    message: SlackBlockActionBody["message"],
    tap: { userId: string; text: string },
  ): Promise<void> {
    if (!message?.ts || !Array.isArray(message.blocks)) return;
    try {
      await this.updateMessageBlocks(
        channelId,
        message.ts,
        message.text ?? "",
        withTappedSuggestedReply(message.blocks, tap),
      );
    } catch (err) {
      log.logWarning("Could not replace the suggested replies after a tap", errorMessage(err));
    }
  }

  private async processAttachments(
    channelId: string,
    files: Array<{
      id?: string;
      name?: string;
      url_private_download?: string;
      url_private?: string;
    }>,
  ): Promise<PublishedAttachment[]> {
    const items = [];
    for (const file of files) {
      const url = file.url_private_download || file.url_private;
      if (!url) continue;
      if (!file.name) {
        throw new Error(`Attachment missing name for URL: ${url}`);
      }
      items.push({
        name: file.name,
        nativeId: file.id ?? url,
        download: (destPath: string) => this.downloadSlackFile(url, destPath),
      });
    }

    const office = this.workspace.office(createOfficeAddress("slack", channelId));
    const { saved, failed } = await office.receiveFiles(items);
    const firstFailure = failed[0];
    if (firstFailure) {
      const { name, error } = firstFailure;
      const errorMsg = errorMessage(error);
      throw new Error(`Failed to download attachment ${name}: ${errorMsg}`, { cause: error });
    }
    return saved;
  }

  private async downloadSlackFile(url: string, destPath: string): Promise<void> {
    assertSlackFileUrl(url);
    await withRetry(
      async () => {
        const response = await this.fetchFn(url, {
          headers: { Authorization: `Bearer ${this.botToken}` },
        });
        if (!response.ok) {
          throw new AttachmentDownloadHttpError(
            `HTTP ${response.status}: ${response.statusText}`,
            response.status,
          );
        }
        await writeResponseToFile(response, destPath);
      },
      { maxAttempts: 3, baseDelayMs: 250, isRateLimited: isRetryableAttachmentDownloadError },
    );
  }

  private async logUserMessage(
    event: SlackEvent,
    alreadyLogged = false,
  ): Promise<PublishedAttachment[]> {
    const user = this.users.get(event.user);
    let attachments: PublishedAttachment[] = [];
    let attachmentError: unknown;
    if (event.files) {
      try {
        attachments = await this.processAttachments(event.channel, event.files);
      } catch (err) {
        attachmentError = err;
      }
    }
    if (!alreadyLogged) {
      this.logToFile(event.channel, {
        date: new Date(parseFloat(event.ts) * 1000).toISOString(),
        ts: event.ts,
        threadTs: event.thread_ts,
        user: event.user,
        userName: user?.userName,
        displayName: user?.displayName,
        text: event.text,
        attachments,
        isMessagingBot: false,
      });
    }
    if (attachmentError) throw attachmentError;
    return attachments;
  }

  private async logOtherSender(input: SlackInput): Promise<void> {
    const { message, channel, ts } = input;
    if (input.sender === "bot") {
      await this.logExternalMessagingBotMessage({
        ...message,
        channel,
        ts,
        thread_ts: input.thread,
      });
      return;
    }
    const attachments = message.files ? await this.processAttachments(channel, message.files) : [];
    this.logToFile(channel, {
      date: new Date(parseFloat(ts) * 1000).toISOString(),
      ts,
      threadTs: input.thread,
      user: "bot",
      text: input.text,
      attachments,
      isMessagingBot: true,
    });
  }

  private async logExternalMessagingBotMessage(event: {
    channel: string;
    ts: string;
    thread_ts?: string;
    text?: string;
    subtype?: string;
    bot_id?: string;
    app_id?: string;
    username?: string;
    bot_profile?: { app_id?: string; name?: string; real_name?: string };
    blocks?: unknown[];
    attachments?: unknown[];
    files?: Array<{ name: string; url_private_download?: string; url_private?: string }>;
  }): Promise<PublishedAttachment[]> {
    const attachments = event.files
      ? await this.processAttachments(event.channel, event.files)
      : [];
    const botName =
      event.username ?? event.bot_profile?.name ?? event.bot_profile?.real_name ?? event.bot_id;
    this.logToFile(event.channel, {
      date: new Date(parseFloat(event.ts) * 1000).toISOString(),
      ts: event.ts,
      threadTs: event.thread_ts,
      user: event.bot_id ? `bot:${event.bot_id}` : "external-bot",
      userName: botName,
      displayName: botName,
      text: buildSlackAppMessageText(event),
      attachments,
      isMessagingBot: true,
      botId: event.bot_id,
      appId: event.app_id ?? event.bot_profile?.app_id,
      subtype: event.subtype,
    });
    return attachments;
  }

  private loggedTimestamps(channelId: string): Set<string> {
    const { logPath } = this.office(channelId);
    const timestamps = new Set<string>();
    const content = readTextFileNoFollowIfExists(logPath);
    if (content === undefined) return timestamps;
    const lines = content.trim().split("\n").filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      try {
        const entry = JSON.parse(lines[i] ?? "");
        if (entry.ts) timestamps.add(entry.ts);
      } catch (err) {
        log.logWarning(`Skipping malformed log entry at ${logPath}:${i + 1}`, errorMessage(err));
      }
    }
    return timestamps;
  }

  private async readHistory(
    channelId: string,
    joinTs?: string,
  ): Promise<{ count: number; threads: string[]; fetched: number; oldest: string | undefined }> {
    const logged = this.loggedTimestamps(channelId);
    const startup = joinTs === undefined;
    const oldest = startup
      ? (this.receipts(channelId).resumeFrom(Date.now() / 1000 - MISSED_MENTION_WINDOW_SECONDS) ??
        newestSlackTs(logged))
      : undefined;

    const allMessages: SlackRawMessage[] = [];

    let cursor: string | undefined;
    let pageCount = 0;
    const maxPages = 3;

    do {
      const result = await this.webClient.conversations.history({
        channel: channelId,
        oldest,
        latest: joinTs,
        inclusive: startup,
        limit: 1000,
        cursor,
      });
      if (result.messages) {
        allMessages.push(...(result.messages as SlackRawMessage[]));
      }
      cursor = result.response_metadata?.next_cursor;
      pageCount++;
    } while (cursor && pageCount < maxPages);

    const threads = allMessages.flatMap((msg) =>
      msg.ts && msg.thread_ts === msg.ts && (msg.reply_count ?? 0) > 0 ? [msg.ts] : [],
    );
    const count = await this.recordHistory(channelId, allMessages.toReversed(), logged, startup);
    return { count, threads, fetched: allMessages.length, oldest };
  }

  private async readThreadReplies(
    channelId: string,
    threads: readonly string[],
    range: { oldest?: string; latest?: string },
    answerMissed: boolean,
  ): Promise<number> {
    const logged = this.loggedTimestamps(channelId);
    let count = 0;
    for (const thread of threads) {
      try {
        const replies: SlackRawMessage[] = [];
        let cursor: string | undefined;
        do {
          const result = await this.webClient.conversations.replies({
            channel: channelId,
            ts: thread,
            oldest: range.oldest,
            latest: range.latest,
            inclusive: range.oldest !== undefined,
            limit: 1000,
            cursor,
          });
          replies.push(...((result.messages ?? []) as SlackRawMessage[]));
          cursor = result.response_metadata?.next_cursor;
        } while (cursor);
        count += await this.recordHistory(
          channelId,
          replies.filter((msg) => msg.ts !== thread),
          logged,
          answerMissed,
        );
      } catch (error) {
        log.logWarning(`Failed to read the replies of ${channelId}:${thread}`, String(error));
      }
    }
    return count;
  }

  private async recordHistory(
    channelId: string,
    messages: readonly SlackRawMessage[],
    logged: Set<string>,
    answerMissed: boolean,
  ): Promise<number> {
    const receipts = this.receipts(channelId);
    const claimed = new Map<
      string,
      { input: SlackInput; claim: SlackReceiptClaim; logged: boolean }
    >();
    for (const message of messages) {
      const input = this.normalize(message, channelId, "history");
      const claim = input && receipts.claim(input, Date.now());
      if (input && claim) claimed.set(input.id, { input, claim, logged: logged.has(input.ts) });
    }
    const inputs = [...claimed.values()];
    const missed = answerMissed
      ? missedSlackMentions(
          inputs.map(({ input }) => input),
          {
            now: Date.now(),
            candidate: (input) => {
              const seen = claimed.get(input.id);
              if (seen?.claim !== "resumed") return !seen?.logged && addressesMikan(input);
              const decided = receipts.decisionOf(input.id);
              return decided === "run" || (decided === undefined && addressesMikan(input));
            },
          },
        )
      : new Set<string>();

    let recorded = 0;
    for (const { input, claim, logged: alreadyLogged } of inputs) {
      logged.add(input.ts);
      await this.#handleInput(input, claim, {
        missed: missed.has(input.id),
        logged: alreadyLogged,
      });
      if (!alreadyLogged) recorded += 1;
    }
    return recorded;
  }

  private readHistoryOnJoin(channelId: string, joinTs: string): void {
    log.logInfo(`[${channelId}] Joined at ${joinTs}`);
    if (this.joinReads.has(channelId)) return;
    const read = this.readHistory(channelId, joinTs)
      .then(
        ({ count, threads, fetched, oldest }) => {
          log.logInfo(
            `[${channelId}] Read ${fetched} messages before the join (after ${oldest ?? "the start"}); recorded ${count}, ${threads.length} threads`,
          );
          if (threads.length > 0) void this.readJoinThreads(channelId, threads, joinTs);
        },
        (error) => {
          log.logWarning(`Failed to record earlier messages of ${channelId}`, String(error));
        },
      )
      .finally(() => this.joinReads.delete(channelId));
    this.joinReads.set(channelId, read);
  }

  private async readJoinThreads(
    channelId: string,
    threads: readonly string[],
    joinTs: string,
  ): Promise<void> {
    const read = threads.slice(0, THREAD_READ_LIMIT);
    const count = await this.readThreadReplies(channelId, read, { latest: joinTs }, false);
    const skipped = threads.length - read.length;
    log.logInfo(
      `[${channelId}] Recorded ${count} replies in ${read.length} earlier threads${skipped > 0 ? `; ${skipped} older threads not read` : ""}`,
    );
  }

  private afterJoinRead(channelId: string): Promise<void> {
    return this.joinReads.get(channelId) ?? Promise.resolve();
  }

  private async readMissedHistory(channelId: string): Promise<number> {
    const { count, threads, oldest } = await this.readHistory(channelId);
    const active = this.receipts(channelId).threadsSince(
      Date.now() / 1000 - ACTIVE_THREAD_WINDOW_SECONDS,
    );
    const read = [...new Set([...threads, ...active])].slice(-THREAD_READ_LIMIT);
    if (read.length === 0) return count;
    return count + (await this.readThreadReplies(channelId, read, { oldest }, true));
  }

  private async backfillAllChannels(): Promise<void> {
    const startTime = Date.now();

    const channelsToBackfill: Array<[string, SlackChannel]> = [];
    for (const [channelId, channel] of this.channels) {
      if (existsSync(this.office(channelId).logPath)) {
        channelsToBackfill.push([channelId, channel]);
      }
    }

    log.logBackfillStart(channelsToBackfill.length);

    let totalMessages = 0;
    for (const [channelId, channel] of channelsToBackfill) {
      try {
        const count = await this.readMissedHistory(channelId);
        if (count > 0) log.logBackfillChannel(channel.name, count);
        totalMessages += count;
      } catch (error) {
        log.logWarning(`Failed to backfill #${channel.name}`, String(error));
      }

      if (channelId !== channelsToBackfill[channelsToBackfill.length - 1]?.[0]) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }

    const durationMs = Date.now() - startTime;
    log.logBackfillComplete(totalMessages, durationMs);
  }

  private async fetchUsers(): Promise<void> {
    let cursor: string | undefined;
    do {
      const result = await this.webClient.users.list({ limit: 200, cursor });
      const members = result.members as
        | Array<{
            id?: string;
            name?: string;
            real_name?: string;
            deleted?: boolean;
            is_bot?: boolean;
          }>
        | undefined;
      for (const u of members ?? []) {
        if (!u.id || !u.name || u.deleted) continue;
        this.users.set(u.id, {
          id: u.id,
          userName: u.name,
          displayName: u.real_name || u.name,
          isBot: !!u.is_bot,
        });
      }
      cursor = result.response_metadata?.next_cursor;
    } while (cursor);
  }

  private async fetchChannels(): Promise<void> {
    let cursor: string | undefined;
    do {
      const result = await this.webClient.conversations.list({
        types: "public_channel,private_channel",
        exclude_archived: true,
        limit: 200,
        cursor,
      });
      const channels = result.channels as
        | Array<{
            id?: string;
            name?: string;
            is_member?: boolean;
            is_private?: boolean;
            is_shared?: boolean;
            is_ext_shared?: boolean;
          }>
        | undefined;
      for (const c of channels ?? []) {
        if (!c.id || !c.name || !c.is_member) continue;
        this.channels.set(c.id, {
          id: c.id,
          name: c.name,
          isPrivate: typeof c.is_private === "boolean" ? c.is_private : undefined,
          isExternallyShared: c.is_shared || c.is_ext_shared ? true : undefined,
        });
      }
      cursor = result.response_metadata?.next_cursor;
    } while (cursor);

    cursor = undefined;
    do {
      const result = await this.webClient.conversations.list({
        types: "im",
        limit: 200,
        cursor,
      });
      const ims = result.channels as Array<{ id?: string; user?: string }> | undefined;
      for (const im of ims ?? []) {
        if (!im.id) continue;
        const user = im.user ? this.users.get(im.user) : undefined;
        const name = user ? `DM:${user.userName}` : `DM:${im.id}`;
        this.channels.set(im.id, { id: im.id, name, peer: im.user });
      }
      cursor = result.response_metadata?.next_cursor;
    } while (cursor);
  }
}
