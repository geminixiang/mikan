import { nativeDisplay } from "../native-receipts.js";
import { privateSlackStream, stopSlackStream } from "./private-stream.js";
import type { WorkSignal } from "../types.js";
import { connectPublicListener } from "../public-occurrence.js";
import type { NativeEvent } from "../types.js";
import {
  humanFileShare,
  listenSlackReceipts,
  verifiedHuman,
  verifiedPeer,
} from "./live-receipts.js";
import { SlackReplyHistory } from "./reply-history.js";
type ReplyHistory = ReturnType<SlackReplyHistory["forTarget"]>;
import { SocketModeClient } from "@slack/socket-mode";
import type { KnownBlock } from "@slack/types";
import { WebAPIRateLimitedError, WebClient, retryPolicies } from "@slack/web-api";
import { createReadStream } from "node:fs";
import { basename } from "node:path";
import type {
  MessagingBot,
  MessagingEventHandler,
  ConversationResponder,
  MessagingInfo,
} from "../../runtime/types.js";
import type { ConversationKind } from "../../office/types.js";
import { createOfficeAddress } from "../../office/index.js";
import { enrollmentCommandOf } from "../enrollment-commands.js";
import { COMMAND_MANIFEST, isPersonalCommand, isRetiredNewCommand } from "../commands/manifest.js";
import type { SlackSlashRoute } from "../commands/types.js";
import { evaluateWithJev, JevNotConfiguredError } from "../../harness/jev.js";
import type { EventScheduler } from "../../events/scheduler.js";
import * as log from "../../log.js";
import { SlackSocketAgent } from "./socket-agent.js";
import { DmHandoffs } from "./dm-handoff.js";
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
  ToolBlockTarget,
} from "./types.js";
import {
  MessagingQueueMap,
  MessagingIntakeTracker,
  AttachmentRejectedError,
  writeResponseToFile,
  withRetry,
} from "../shared.js";
import { matchMagicWord, processMessageIntake } from "../intake.js";
import { createSlackResponder } from "./context.js";
import {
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
import { StreamStartLimiter } from "./stream-limits.js";
import { isRecord, errorMessage } from "../../unknown-values.js";
import {
  addressesMikan,
  decideSlackInput,
  normalizeSlackMessage,
  slackActionInputId,
  unescapeSlackText,
} from "./input.js";
import type { RecentLine, SlackRouting } from "./types.js";
import type { SlackReceipts } from "./receipts.js";

const UNUSED_AGENT_EVENTS = [
  "app_home_opened",
  "app_context_changed",
  "assistant_thread_started",
  "assistant_thread_context_changed",
];

const THREAD_READ_LIMIT = 200;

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
    ack: (...args) =>
      payload.ack(...args).catch(() => {
        log.logWarning(`Slack ack failed for ${event}; Slack may redeliver it`);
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

function slackActionContent(action: SlackBlockAction, messageTs: string | undefined) {
  const selectedOption = action.selected_option;
  const selectedOptions = Array.isArray(action.selected_options)
    ? action.selected_options
    : undefined;
  const selectedText = selectedOption?.text?.text ?? selectedOption?.value;
  const selectedTexts = selectedOptions?.map((option) => option.text?.text ?? option.value);
  const valueText = selectedTexts?.length
    ? selectedTexts.join(", ")
    : (selectedText ?? action.value ?? action.action_id);
  const suggestedReply = suggestedReplyOf(action);
  const text = suggestedReply ?? `[Slack action] ${action.action_id}: ${valueText}`;
  return {
    text,
    suggestedReply,
    interaction: {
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
      messageTs: messageTs,
    },
  };
}

interface SlackControlEntry {
  channel: string;
  ts: string;
  thread?: string;
  user: string;
  text: string;
  userName?: string;
  interaction?: Readonly<Record<string, unknown>>;
  date?: string;
}

export class SlackMessagingBot implements MessagingBot {
  private socketClient: SlackSocketConnection;
  private webClient: SlackWebApi;
  private readonly readClient: Pick<SlackWebApi, "conversations" | "users">;
  private readonly statusClient: WebClient;
  private readonly singleAttemptClient: WebClient | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly statusUpdates = new Map<string, Promise<void>>();
  private handler: MessagingEventHandler;
  readonly #installHistory: SlackMessagingBotOptions["installHistory"];
  readonly #installJoinedHistory: SlackMessagingBotOptions["installJoinedHistory"];
  readonly #connectLive: SlackMessagingBotOptions["connectLive"];
  readonly #installIntake: SlackMessagingBotOptions["installIntake"];
  readonly #installHost: SlackMessagingBotOptions["installHost"];
  readonly handoffs: DmHandoffs | undefined;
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
  private readonly channelStreams: SlackMessagingBotOptions["channelStreams"];
  private readonly receiptsByChannel = new Map<string, SlackReceipts>();
  private readonly joinReads = new Map<string, Promise<void>>();
  private eventScheduler: EventScheduler | null = null;

  readonly #replyHistory: SlackReplyHistory;
  readonly #liveMessages = new WeakMap<
    object,
    NonNullable<ReturnType<Parameters<NonNullable<SlackMessagingBotOptions["installIntake"]>>[0]>>
  >();
  readonly #withIntake:
    | ReturnType<NonNullable<SlackMessagingBotOptions["installIntake"]>>
    | undefined;

  readonly #claimPersonalSlash: SlackMessagingBotOptions["claimPersonalSlash"];
  readonly #receiptJournal: SlackMessagingBotOptions["receiptJournal"];
  readonly #publicReceipt: ReturnType<typeof connectPublicListener> | undefined;
  constructor(handler: MessagingEventHandler, config: SlackMessagingBotOptions) {
    config.installNoticeTarget?.(
      this.queues.noticeTarget({
        platform: "slack",
        installation: () => this.teamId,
        closed: () => this.stopped,
        kind: this.conversationKindOf.bind(this),
        post: this.postMessage.bind(this),
        postInThread: this.postInThread.bind(this),
      }),
    );
    this.#publicReceipt = config.connectPublic
      ? connectPublicListener("slack", config.connectPublic, () => this.teamId)
      : undefined;
    this.#receiptJournal = config.receiptJournal;
    this.channelStreams = config.channelStreams;
    this.#claimPersonalSlash = config.claimPersonalSlash;
    this.handler = handler;
    this.#connectLive = config.connectLive;
    this.#installHistory = config.installHistory;
    this.#replyHistory = new SlackReplyHistory(config.installReplyHistory, () =>
      this.stopped ? null : this.teamId,
    );
    this.#withIntake = config.installIntake?.((actual) => {
      const message = this.#liveMessages.get(actual);
      return !this.stopped && message?.installation === this.teamId ? message : undefined;
    });
    this.#installJoinedHistory = config.installJoinedHistory;
    this.#installIntake = config.installIntake;
    this.#installHost = config.installHost;
    this.botToken = config.botToken;
    this.fetchFn = config.fetch ?? ((input, init) => fetch(input, init));
    this.socketClient =
      config.socket ??
      new SocketModeClient({
        appToken: config.appToken,
        clientPingTimeout: 12_000,
        clientOptions: { agent: new SlackSocketAgent() },
      });
    this.webClient =
      config.webApi ??
      new WebClient(config.botToken, { retryConfig: { retries: 0 }, fetch: config.fetch });
    this.readClient =
      config.webApi ??
      new WebClient(config.botToken, {
        retryConfig: retryPolicies.fiveRetriesInFiveMinutes,
        fetch: (input, init) => {
          if (this.stopped) throw new Error("Slack reads stopped");
          return this.fetchFn(input, init);
        },
      });
    this.statusClient = new WebClient(config.botToken, {
      timeout: 3000,
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      fetch: config.fetch,
    });
    this.handoffs =
      config.handoff &&
      new DmHandoffs({
        ...config.handoff,
        web: this.statusClient,
        name: (user) => this.getUser(user)?.userName ?? user,
        verify: this.verifyTeamChannel.bind(this),
      });
    this.singleAttemptClient = config.webApi
      ? undefined
      : new WebClient(config.botToken, {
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
    this.teamId = auth.ok && typeof auth.team_id === "string" ? auth.team_id : null;
    if (!this.teamId) {
      log.logWarning(
        "Slack did not return a workspace ID",
        "direct messages get no personal credentials",
      );
    }

    const [, channels] = await Promise.all([this.fetchUsers(), this.fetchChannels()]);
    const installation = auth.ok === true ? this.teamId : null;
    const history = this.#installHistory?.(() =>
      installation && !this.stopped ? { installation, channels } : undefined,
    );
    if (this.stopped) return;
    log.logInfo(`Loaded ${this.channels.size} channels, ${this.users.size} users`);

    await this.closeInterruptedStreams();
    if (this.stopped) return;
    await this.setupEventHandlers();

    try {
      await this.socketClient.start();
    } catch (error) {
      if (this.stopped) return;
      throw error;
    }

    log.logConnected("Slack");

    void this.backfillAllChannels(history).catch((error) => {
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
      if (!result.ok || result.channel !== channel || !result.ts)
        throw new Error("Slack did not confirm the reply in this channel");
      this.#replyHistory.posted(channel, result.ts, threadTs);
      return result.ts;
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
      const result = await this.webClient.chat.postEphemeral({
        channel,
        user,
        text,
        blocks: blocks as KnownBlock[] | undefined,
        thread_ts: threadTs || undefined,
      });
      if (!result.ok) throw new Error("Slack did not accept the private reply");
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
    const sent = await this.postBlocksReceipt(channel, text, blocks, threadTs);
    if (!sent.ok || sent.channel !== channel || !sent.ts)
      throw new Error("Slack did not confirm the blocks");
    this.#replyHistory.posted(channel, sent.ts, threadTs);
    return sent.ts;
  }

  private postBlocksReceipt(channel: string, text: string, blocks: object[], threadTs?: string) {
    return slackRetry(() =>
      this.webClient.chat.postMessage({
        channel,
        text,
        blocks: blocks as KnownBlock[],
        thread_ts: threadTs,
      }),
    );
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

  private async closeInterruptedStreams() {
    const team = this.teamId,
      bot = this.botUserId;
    if (!team || !bot || !this.channelStreams) return;
    const budget = AbortSignal.timeout(10000);
    for (const { channel, ts } of this.channelStreams.pending(team, bot)) {
      if (budget.aborted) {
        log.logWarning("Slack stream reconciliation deferred until next startup");
        return;
      }
      if (this.stopped || this.teamId !== team || this.botUserId !== bot) return;
      try {
        await this.finishChannelStream(
          channel,
          ts,
          this.singleAttemptClient ? this.statusClient : this.webClient,
        );
      } catch {
        log.logWarning("Could not confirm interrupted Slack stream closure");
      }
    }
  }
  private async finishChannelStream(
    channel: string,
    ts: string,
    client: Pick<SlackWebApi, "apiCall">,
  ) {
    const team = this.teamId,
      bot = this.botUserId;
    await stopSlackStream(client, channel, ts);
    if (team && bot && team === this.teamId && bot === this.botUserId && !this.stopped)
      this.channelStreams?.closed(team, bot, channel, ts);
  }
  async startMessageStream(
    channel: string,
    text: string,
    threadTs?: string,
    recipientUserId?: string,
  ): Promise<string> {
    if (text.length > MAX_STREAM_TEXT_CHARS) throw Error("Text exceeds one Slack stream");
    return slackRetry(async () => {
      const result = await this.webClient.apiCall("chat.startStream", {
        channel,
        markdown_text: this.resolveMentions(text),
        thread_ts: threadTs || undefined,
        recipient_team_id: this.teamId || undefined,
        recipient_user_id: recipientUserId || undefined,
      });
      if (
        !result.ok ||
        !("channel" in result) ||
        result.channel !== channel ||
        !("ts" in result) ||
        typeof result.ts !== "string" ||
        !result.ts
      )
        throw Error("Slack did not confirm the stream");
      const streamTs = result.ts;
      if (this.teamId && this.botUserId && /^[CG]/.test(channel))
        this.channelStreams?.opened(this.teamId, this.botUserId, channel, streamTs);
      this.#replyHistory.posted(channel, streamTs, threadTs);
      return streamTs;
    });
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
    return slackRetry(() =>
      this.finishChannelStream(channel, ts, this.singleAttemptClient ?? this.webClient),
    );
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
      await this.webClient.files.uploadV2({
        channel_id: channel,
        file: createReadStream(filePath),
        filename: fileName,
        title: fileName,
        ...(threadTs ? { thread_ts: threadTs } : {}),
      } as Parameters<SlackWebApi["files"]["uploadV2"]>[0]);
    });
  }

  async postToolBlocks(store: ToolBlockTarget, text: string, blocks: object[]) {
    this.checkToolTarget(store);
    const history = this.#replyHistory.forTarget(store);
    const ts = await history.post(() =>
      this.postMessageBlocks(store.channel, text, blocks, store.thread),
    );
    this.checkToolTarget(store);
    history.finish(text, ts);
    return ts;
  }

  async updateToolBlocks(store: ToolBlockTarget, ts: string, text: string, blocks: object[]) {
    this.checkToolTarget(store);
    await this.updateMessageBlocks(store.channel, ts, text, blocks);
  }

  private checkToolTarget(store: ToolBlockTarget) {
    if (this.stopped || !this.teamId || this.teamId !== store.installation)
      throw new Error("Slack tool post is not for this installation");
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
        showUsageSummary: false,
      },
    };
  }

  conversationKindOf(conversationId: string): ConversationKind {
    return slackConversationKind(conversationId);
  }

  private processSlackMessageIntake(options: {
    event: SlackEvent;
    commitPublic?: () => Promise<void>;
    queueKey: string;
    addressed: boolean;
    magicWordAddressed: boolean;
    settle: () => void;
  }): Promise<void> {
    return processMessageIntake({
      commitPublic: options.commitPublic,
      eventBase: options.event,
      addressed: options.addressed,
      magicWord: {
        addressed: options.magicWordAddressed,
        scopeFallback: "top-level",
      },
      busyPolicy: "queue",
      processAttachments: async () => [],
      queueKey: options.queueKey,
      enqueue: (queueKey, work) =>
        this.queues.get(queueKey).admit(() => work().finally(options.settle)),
      react: (emoji) => this.addReaction(options.event.channel, options.event.ts, emoji),
      handler: this.handler,
      bot: this,
      deferAttachmentsUntilRun: true,
    }).then(
      (outcome) => {
        if (outcome === "enqueued") return;
        options.settle();
      },
      (err) => {
        log.logWarning("Slack message intake failed", String(err));
        options.settle();
      },
    );
  }

  private createCommandResponder(
    input: CommandAdapterInput,
    history: ReplyHistory,
  ): ConversationResponder {
    const { conversationId, userId, ...options } = input;

    const sendToPlatform = async (responseText: string, blocks?: object[]) => {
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
      return blocks
        ? this.postMessageBlocks(conversationId, responseText, blocks)
        : this.postMessage(conversationId, responseText);
    };
    const respond = async (responseText: string) => {
      const messageTs = await history.post(() => sendToPlatform(responseText));
      if (messageTs) history.finish(responseText, messageTs);
    };

    const responder: ConversationResponder = {
      postNotice: respond,
      respond,
      replaceResponse: (responseText) => respond(responseText),
      respondDiagnostic: async (
        responseText: string,
        responseOptions?: { style?: "muted" | "error" },
      ) => {
        if (responseOptions?.style === "muted") {
          await sendToPlatform(responseText, [buildMrkdwnContextBlock(responseText)]);
          return;
        }
        await sendToPlatform(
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

    return responder;
  }

  #buildSlashCommandEvent(
    payload: {
      command: string;
      text?: string;
      channel_id: string;
      user_id: string;
      user_name?: string;
      thread_ts?: string;
    },
    options: { type?: string; includeText?: boolean; thread?: boolean } = {},
  ): { event: NativeEvent; responder: (history: ReplyHistory) => ConversationResponder } {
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

    const event: NativeEvent = {
      address: createOfficeAddress("slack", conversationId),
      type: options.type ?? (isDirectMessage ? "dm" : "mention"),
      conversationKind: isDirectMessage ? "direct" : "shared",
      ts: eventTs,
      user: payload.user_id,
      text: commandText,
      attachments: [],
      thread_ts: threadTs || undefined,
      sessionKey,
    };

    const responder = (history: ReplyHistory) =>
      this.createCommandResponder(
        {
          conversationId,
          userId: payload.user_id,
          userName,
          text: commandText,
          ts: eventTs,
          ephemeralChannelId: isDirectMessage ? undefined : conversationId,
          threadTs,
          sessionKey,
        },
        history,
      );

    return { event, responder };
  }

  #verifiedDmPeer(channel: string, installation: string) {
    return verifiedPeer({
      web: {
        conversations: this.webClient.conversations,
        users: {
          info: (args) =>
            this.webClient.users.info
              ? this.webClient.users.info(args)
              : this.statusClient.users.info(args),
        },
      },
      installation,
      channel,
    });
  }
  async #withControlReceipt<T>(
    entry: SlackControlEntry,
    consume: (
      receipt: Parameters<
        Parameters<ReturnType<NonNullable<SlackMessagingBotOptions["installIntake"]>>>[1]
      >[0],
      history: ReplyHistory,
    ) => T,
  ) {
    const installation = this.teamId;
    if (!installation || !this.#publicReceipt || !this.#withIntake) return;
    const direct = entry.channel.startsWith("D");
    const peer = direct ? await this.#verifiedDmPeer(entry.channel, installation) : undefined;
    if ((direct && (!peer || peer !== entry.user)) || this.teamId !== installation || this.stopped)
      return;
    const actual = Object.freeze({});
    this.#liveMessages.set(
      actual,
      Object.freeze({
        ...entry,
        control: true,
        directPeer: peer,
        installation,
        files: Object.freeze([]),
        bot: false,
      }),
    );
    try {
      return await this.#withIntake(actual, async (scope) =>
        consume(scope, this.#replyHistory.forTarget(scope)),
      );
    } finally {
      this.#liveMessages.delete(actual);
    }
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
    const { event, responder } = this.#buildSlashCommandEvent(payload, {
      includeText: route.includeText,
      thread: route.thread,
      type: route.privateCommand
        ? payload.channel_id.startsWith("D")
          ? ("dm" as const)
          : ("private_command" as const)
        : undefined,
    });
    if (!payload.trigger_id?.trim()) return;
    const history = await this.#withControlReceipt(
      {
        channel: payload.channel_id,
        ts: event.ts,
        thread: event.thread_ts,
        text: event.text,
        user: payload.user_id,
        userName: payload.user_name ?? this.getUser(payload.user_id)?.userName,
      },
      (receipt, bound) => {
        receipt.append();
        return bound;
      },
    );
    if (!history) return;
    const commit = this.#publicReceipt?.({
      conversation: payload.channel_id,
      thread: event.thread_ts,
      kind: event.conversationKind,
      type: event.type,
      occurrence: event.ts,
      nativeId: payload.trigger_id && `slash:${payload.trigger_id}`,
      nativeHumanInput: true,
      actor: payload.user_id,
      actorName: payload.user_name,
      text: event.text,
      materialize: async () => [],
      responder: responder(history),
      bot: this,
    });
    if (commit) await commit();
  }

  private bindPrivateStream(channel: string, thread: string, peer: string, installation: string) {
    return privateSlackStream({
      channel,
      thread,
      peer,
      installation,
      current: () => !this.stopped && this.teamId === installation,
      apiCall: this.webClient.apiCall.bind(this.webClient),
      reserve: () => this.tryReserveStreamStart(),
      chunks: chunkStreamText,
    });
  }
  private receiptWeb(): Parameters<typeof listenSlackReceipts>[0]["web"] {
    return {
      files: this.singleAttemptClient?.files ?? this.webClient.files,
      postOnce: this.singleAttemptClient?.chat.postMessage,
      auth: this.webClient.auth,
      users: {
        info: (args) =>
          this.webClient.users.info
            ? this.webClient.users.info(args)
            : this.statusClient.users.info(args),
      },
      conversations: this.webClient.conversations,
      chat: this.webClient.chat,
    };
  }
  private async privateWorkSignal(
    channel: string,
    thread: string | null,
    occurrence: string,
    kind: WorkSignal,
    active: () => boolean,
  ) {
    if (!active()) return;
    const prefix = `slack:${channel}:`;
    const fromMessage = occurrence.startsWith(prefix);
    const ts = fromMessage ? occurrence.slice(prefix.length) : occurrence;
    const messageTs = /^\d+\.\d+$/.test(ts) ? ts : undefined;
    const root = thread ?? messageTs;
    if (kind === "acknowledge" || kind === "queued") {
      if (kind === "queued" && !(fromMessage && messageTs)) return;
      await this.webClient.reactions.add({
        channel,
        timestamp: ts,
        name: kind === "queued" ? "hourglass_flowing_sand" : "saluting_face",
      });
    } else if (root) {
      await this.statusClient.assistant.threads.setStatus({
        channel_id: channel,
        thread_ts: root,
        status: kind === "typing" ? "Thinking" : "",
      });
    }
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
    const blockAction = ({ body, ack }: SlackSocketEventArgs) =>
      this.#handleBlockAction({ body: body as SlackBlockActionBody, ack });
    on("app_mention", (payload) => this.#handleMessageEvent(payload, true));
    if (this.#connectLive) {
      await this.#connectLive(
        await listenSlackReceipts({
          socket: { on },
          web: this.receiptWeb(),
          stream: this.bindPrivateStream.bind(this),
          messagingInfo: () => nativeDisplay(this.getMessagingInfo()),
          renderReply: (text, suggestions) =>
            withSuggestedReplies(renderSlackBlocks(this.resolveMentions(text)), suggestions),
          workSignal: this.privateWorkSignal.bind(this),
          slash: {
            ordinary: (args) => this.#handleSlashCommand(args),
            claim: this.#claimPersonalSlash,
          },
          ordinaryAction: blockAction,
          ordinaryChannel: (payload, peer) => this.#handleMessageEvent(payload, false, peer),
          installIntake: this.#installIntake,
          installHost: this.#installHost,
          handoffs: this.handoffs,
          download: this.downloadSlackFile.bind(this),
          current: (installation) => !this.stopped && this.teamId === installation,
        }),
      );
    } else {
      on("message", (payload) => this.#handleMessageEvent(payload));
      on("block_actions", blockAction);
      on("interactive", blockAction);
      on("slash_commands", (payload) => this.#handleSlashCommand(payload));
    }
    for (const event of UNUSED_AGENT_EVENTS) on(event, ({ ack }) => void ack());
  }

  private async evaluateJevAddressed(
    event: SlackEvent,
    history: readonly RecentLine[],
  ): Promise<boolean> {
    if (!event.text.trim() || matchMagicWord(event.text) === "stop") return false;

    try {
      const user = this.users.get(event.user);
      const state = buildAutoReplyState(history, event, {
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

  async #verifiedSharedFile(body: unknown, event: unknown, input?: SlackInput) {
    const team = this.teamId;
    const users = this.webClient.users;
    if (
      !input?.user ||
      input.direct ||
      !team ||
      !users.info ||
      !humanFileShare(body, event, input.text, team) ||
      !/^[CG]/.test(input.channel) ||
      !["channel", "group", "mpim"].includes(String(input.message.channel_type))
    )
      return;
    const actor = await verifiedHuman({ info: users.info.bind(users) }, team, input.user);
    return actor && this.teamId === team && !this.stopped ? true : undefined;
  }

  async #handleMessageEvent(
    { body, event, ack }: SlackSocketEventArgs,
    mention = false,
    peer?: string,
  ): Promise<void> {
    const message = event as SlackRawMessage;
    const input = message.channel ? this.normalize(message, message.channel, "live") : undefined;
    if (input?.kind === "join") {
      void ack();
      if (
        !this.#installJoinedHistory ||
        !this.teamId ||
        !isRecord(body) ||
        body.team_id !== this.teamId ||
        this.joinReads.has(input.channel)
      )
        return;
      const read = this.verifyJoinedHistory(input.channel, input.ts, this.teamId)
        .catch((err) => log.logWarning("Join history unavailable", errorMessage(err)))
        .finally(() => this.joinReads.delete(input.channel));
      this.joinReads.set(input.channel, read);
      await read;
      return;
    }
    void ack();
    const fileShare = message.subtype === "file_share";
    const verifiedSlackFileShare = fileShare
      ? await this.#verifiedSharedFile(body, event, input)
      : undefined;
    if (fileShare && !verifiedSlackFileShare) return;
    const claim = input && this.receipts(input.channel).claim(input, Date.now());
    if (!input) return;
    if (!claim) {
      log.logInfo(`[${input.channel}] Ignoring redelivered message ${input.ts}`);
      return;
    }
    const installation = this.teamId;
    if (
      input.direct &&
      !peer &&
      !this.#connectLive &&
      installation &&
      isRecord(body) &&
      body.team_id === installation
    )
      peer = await this.#verifiedDmPeer(input.channel, installation);
    if (
      installation &&
      this.teamId === installation &&
      !this.stopped &&
      isRecord(body) &&
      body.team_id === installation &&
      ((!!peer && peer === input.user && input.direct) ||
        (!input.direct &&
          (mention ||
            (message.channel_type === undefined && /^[CG]/.test(input.channel)) ||
            ["channel", "group", "mpim"].includes(String(message.channel_type)))))
    ) {
      const external = input.sender === "bot";
      const person = this.getUser(input.user ?? "");
      const name =
        message.username ??
        message.bot_profile?.name ??
        message.bot_profile?.real_name ??
        message.bot_id;
      this.#liveMessages.set(
        input,
        Object.freeze({
          installation: this.teamId,
          control: peer ? true : undefined,
          verifiedSlackFileShare,
          directPeer: peer,
          channel: input.channel,
          ts: input.ts,
          thread: input.thread,
          user: external
            ? message.bot_id
              ? "bot:" + message.bot_id
              : "external-bot"
            : (input.user ?? "bot"),
          text: external ? buildSlackAppMessageText(message) : input.text,
          bot: input.sender !== "human",
          botId: message.bot_id,
          appId: message.app_id ?? message.bot_profile?.app_id,
          subtype: message.subtype,
          userName: external ? name : person?.userName,
          displayName: external ? name : person?.displayName,
          files: Object.freeze((message.files ?? []).map((file) => file.name)),
          items: this.fileItems(message.files ?? []),
        }),
      );
    }
    try {
      await this.joinReads.get(input.channel);
      await this.#handleInput(input, claim);
    } finally {
      this.#liveMessages.delete(input);
    }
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
      if (!this.teamId) throw new Error("Slack receipts need the verified installation");
      receipts = this.#receiptJournal.open(this.teamId, channelId, Date.now());
      this.receiptsByChannel.set(channelId, receipts);
    }
    return receipts;
  }

  async #guideChannelLogin(input: SlackInput) {
    if (
      !input.direct &&
      input.authority === "own_message" &&
      input.user &&
      this.users.get(input.user)?.isBot === false
    )
      await this.postEphemeral(
        input.channel,
        input.user,
        "Run /pi-login in your DM with me.",
        input.thread,
      );
  }

  #messageAttachments(input: SlackInput) {
    const receipt = this.#liveMessages.get(input);
    const enter = this.#withIntake;
    return {
      hasAttachments: !!receipt?.files.length,
      materialize: async () => {
        if (!enter || !receipt || this.stopped || this.teamId !== receipt.installation)
          throw new Error("Inactive Slack receipt");
        if (!receipt.files.length) return [];
        const handle = Object.freeze({});
        this.#liveMessages.set(handle, receipt);
        try {
          const staged = await enter(handle, (scope) => scope.stageFiles());
          return staged.failed.length || staged.saved.length !== receipt.files.length
            ? undefined
            : staged.saved;
        } finally {
          this.#liveMessages.delete(handle);
        }
      },
    };
  }

  async #handleInput(input: SlackInput, claim: SlackReceiptClaim): Promise<void> {
    const receipts = this.receipts(input.channel);
    if (isRetiredNewCommand(input.text)) {
      receipts.finish(input.id, "record");
      return;
    }
    const withIntake = this.#liveMessages.has(input) ? this.#withIntake : undefined;
    if (!withIntake || enrollmentCommandOf(input.text)) {
      if (withIntake) await this.#guideChannelLogin(input);
      receipts.finish(input.id, "record");
      return;
    }
    if (input.sender !== "human" || !input.user) {
      await withIntake(input, async (scope) => scope.append());
      receipts.finish(input.id, "record");
      return;
    }

    const event: SlackEvent & { sessionKey: string } = {
      address: createOfficeAddress("slack", input.channel),
      type: input.direct ? "dm" : "mention",
      conversationKind: input.direct ? "direct" : "shared",
      ts: input.ts,
      thread_ts: input.thread,
      user: input.user,
      text: input.text,
      sessionKey: resolveSlackSessionKey(input.channel, input.thread),
      channel: input.channel,
      files: input.message.files,
      requestId: input.id,
    };

    const resumedRun =
      claim === "resumed" && input.delivery === "live" && receipts.decisionOf(input.id) === "run";
    const admitted = await withIntake(input, async (scope) => {
      const outcome = resumedRun
        ? ("run" as const)
        : await this.decide(input, event, scope.routing.autoReply, scope.readRecent);
      scope.append();
      const runState =
        outcome !== "record" && claim === "resumed" ? await scope.requestState() : "unseen";
      return {
        decision: outcome,
        state: runState,
        queueKey: input.thread ? event.sessionKey : input.channel,
        replyMode: scope.routing.replyMode,
        history: this.#replyHistory.forTarget(scope),
      };
    });
    const { decision, replyMode, history, queueKey, state } = admitted;
    if (decision === "record") {
      receipts.finish(input.id, "record");
      return;
    }

    receipts.decide(input.id, decision, event.sessionKey);
    if (state !== "unseen") {
      receipts.finish(input.id);
      return;
    }
    if (input.delivery === "history")
      log.logInfo(`[${input.channel}] Answering ${input.ts}, missed while mikan was not running`);
    await this.processSlackMessageIntake({
      event,
      commitPublic: this.#publicReceipt?.({
        conversation: input.channel,
        thread: input.thread,
        replyInThread: replyMode === "thread",
        kind: event.conversationKind,
        type: event.type,
        occurrence: input.ts,
        nativeId: input.ts,
        ...this.#messageAttachments(input),
        nativeHumanInput: input.authority === "own_message" ? true : undefined,
        verifiedSlackFileShare: this.#liveMessages.get(input)?.verifiedSlackFileShare,
        actor: input.user,
        actorName: this.getUser(input.user)?.userName,
        text: input.text,
        bot: this,
        responder: createSlackResponder(event, this, { replyMode, history }),
      }),
      queueKey,
      addressed: decision === "run",
      magicWordAddressed: addressesMikan(input),
      settle: () => receipts.finish(input.id),
    });
  }

  private async decide(
    input: SlackInput,
    event: SlackEvent,
    autoReply: SlackRouting["autoReply"],
    read?: () => readonly RecentLine[],
  ): Promise<SlackReceiptDecision> {
    const decision = decideSlackInput(input, {
      autoReply,
      missed: false,
    });
    if (decision !== "judge") return decision;
    return read && (await this.evaluateJevAddressed(event, read())) ? "run" : "record";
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

    if (
      this.teamId &&
      !this.stopped &&
      isRecord(body) &&
      body.team_id === this.teamId &&
      payload.command === "/pi-login" &&
      payload.trigger_id?.trim() &&
      payload.user_id?.trim() &&
      /^[CG]/.test(payload.channel_id ?? "")
    )
      return ack({ response_type: "ephemeral", text: "Run /pi-login in your DM with me." });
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

    if (!entry.slackRoute || isPersonalCommand(entry.name)) return;
    try {
      await this.#routeSlashCommand(entry.slackRoute, {
        trigger_id: payload.trigger_id,
        command: `/${entry.name}`,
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
    const occurrence =
      typeof nativeTs === "string" && /^\d+\.\d+$/.test(nativeTs)
        ? nativeTs
        : typeof trigger === "string" && trigger.trim()
          ? "trigger:" + trigger
          : undefined;
    if (
      !action ||
      !channelId ||
      !userId ||
      !occurrence ||
      (body.channel !== undefined && body.channel?.id !== channelId) ||
      (body.message !== undefined &&
        (!body.message?.ts || body.message.ts !== body.container?.message_ts))
    ) {
      ack();
      return;
    }
    await ack();
    await this.#dispatchTap(body, action, channelId, userId, occurrence);
  }

  async #dispatchTap(
    body: SlackBlockActionBody,
    action: SlackBlockAction,
    channelId: string,
    userId: string,
    occurrence: string,
  ) {
    const id = slackActionInputId(channelId, occurrence);
    const receivedAt = Date.now();
    const container = body.container ?? {};
    const threadTs = container.thread_ts;
    const sessionKey = resolveSlackSessionKey(channelId, threadTs);

    const { text, suggestedReply, interaction } = slackActionContent(action, container.message_ts);
    const ts = `${SLACK_ACTION_TS_PREFIX}${occurrence}`;
    const admitted = await this.#withControlReceipt(
      {
        channel: channelId,
        ts,
        date: new Date(receivedAt).toISOString(),
        thread: threadTs,
        user: userId,
        userName: body.user?.username ?? body.user?.name,
        text,
        interaction,
      },
      async (receipt, history) => {
        const receipts = this.receipts(channelId);
        const result = receipts.claim(
          {
            id,
            ts: occurrence === action.action_ts ? occurrence : String(receivedAt / 1000),
            thread: threadTs,
          },
          receivedAt,
        );
        if (!result) return;
        receipts.decide(id, "run", sessionKey);
        if (result === "new") receipt.append();
        return {
          state: result === "resumed" ? await receipt.requestState() : "unseen",
          queueKey: threadTs ? sessionKey : channelId,
          replyMode: receipt.routing.replyMode,
          history,
        };
      },
    );
    if (!admitted) return;
    const { state, queueKey, replyMode, history } = admitted;
    const receipts = this.receipts(channelId);
    if (state !== "unseen") {
      receipts.finish(id);
      return;
    }

    const conversationKind = channelId.startsWith("D") ? "direct" : "shared";
    const responder = createSlackResponder(
      {
        address: createOfficeAddress("slack", channelId),
        type: conversationKind === "direct" ? "dm" : "mention",
        conversationKind,
        channel: channelId,
        ts,
        thread_ts: threadTs,
        user: userId,
        text,
        attachments: [],
        sessionKey,
        requestId: id,
      },
      this,
      { replyMode, history },
    );
    const commit = this.#publicReceipt?.({
      conversation: channelId,
      thread: threadTs,
      replyInThread: replyMode === "thread",
      kind: conversationKind,
      type: "slack_action",
      occurrence: ts,
      nativeId: ts,
      actor: userId,
      actorName: this.getUser(userId)?.userName,
      text,
      materialize: async () => [],
      responder,
      bot: this,
    });
    this.queues.get(queueKey).enqueue(async () => {
      try {
        if (commit) await commit();
      } finally {
        receipts.finish(id);
      }
    });
    if (suggestedReply !== undefined) {
      await this.showTappedSuggestedReply(channelId, body.message, {
        userId,
        text: suggestedReply,
      });
    }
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

  private fileItems(
    files: Array<{
      id?: string;
      name?: string;
      url_private_download?: string;
      url_private?: string;
    }>,
  ) {
    const items = [];
    for (const file of files) {
      const url = file.url_private_download || file.url_private;
      if (!url || !file.name) continue;
      items.push({
        name: file.name,
        nativeId: file.id ?? url,
        download: (destPath: string) => this.downloadSlackFile(url, destPath),
      });
    }

    return items;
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

  async verifyInternalChannel(team: string, channel: string) {
    const web = this.singleAttemptClient ? this.statusClient : this.webClient;
    if (this.stopped || team !== this.teamId) return false;
    const room = await web.conversations.info({ channel });
    const c = room.channel;
    return Boolean(
      !this.stopped &&
      this.teamId === team &&
      room.ok &&
      c?.id === channel &&
      c.context_team_id === team &&
      (c.is_channel === true || (c.is_group === true && c.is_private === true)) &&
      c.is_member === true &&
      c.is_archived === false &&
      c.is_shared === false &&
      c.is_ext_shared === false &&
      c.is_org_shared === false &&
      c.is_pending_ext_shared === false &&
      !c.is_im &&
      !c.is_mpim,
    );
  }
  async verifyTeamChannel(team: string, channel: string, actor: string) {
    const web = this.singleAttemptClient ? this.statusClient : this.webClient;
    if (this.stopped || team !== this.teamId || !web.users.info) return false;
    const [internal, person] = await Promise.all([
      this.verifyInternalChannel(team, channel),
      web.users.info({ user: actor }),
    ]);
    const u = person.user;
    return Boolean(
      internal &&
      !this.stopped &&
      this.teamId === team &&
      person.ok &&
      u?.id === actor &&
      u.team_id === team &&
      u.is_bot === false &&
      u.deleted === false &&
      !u.is_stranger &&
      u.is_restricted === false &&
      u.is_ultra_restricted === false &&
      u.is_app_user === false,
    );
  }
  private async verifyJoinedHistory(channel: string, latest: string, installation: string) {
    const response = await this.webClient.conversations.info({ channel });
    if (
      !response.ok ||
      response.channel?.id !== channel ||
      response.channel.is_member !== true ||
      response.channel.is_archived ||
      response.channel.context_team_id !== installation ||
      this.stopped
    )
      return;
    const run = this.#installJoinedHistory?.(() =>
      this.stopped
        ? undefined
        : {
            installation,
            channels: [
              {
                id: channel,
                kind: "shared",
                fetch: () => this.readOfficeHistory(channel, latest),
              },
            ],
          },
    );
    await this.backfillAllChannels(run);
  }

  private async readOfficeHistory(channel: string, latest?: string) {
    try {
      return await this.fetchHistoryEntries(channel, latest);
    } catch (error) {
      throw new Error(`${channel}: ${errorMessage(error)}`, { cause: error });
    }
  }

  private async fetchHistoryEntries(channel: string, latest?: string) {
    const messages: SlackRawMessage[] = [];
    const threads = new Set<string>();
    const collect = async (thread?: string) => {
      let cursor: string | undefined;
      for (let page = 0; page < 3; page++) {
        const args = { channel, cursor, latest, limit: 1000 };
        if (this.stopped) throw new Error("Slack reads stopped");
        const response = thread
          ? await this.readClient.conversations.replies({ ...args, ts: thread })
          : await this.readClient.conversations.history(args);
        if (!response.ok) throw new Error("Cannot fetch Slack history");
        for (const message of response.messages ?? []) {
          if (!message.ts || (thread && message.ts === thread)) continue;
          if (!thread && (message.reply_count ?? 0) > 0) threads.add(message.ts);
          messages.push(message as SlackRawMessage);
        }
        cursor = response.response_metadata?.next_cursor;
        if (!cursor) break;
      }
    };
    await collect();
    messages.reverse();
    for (const thread of [...threads].slice(0, THREAD_READ_LIMIT)) await collect(thread);
    return messages.flatMap((message) => {
      const input = this.normalize(message, channel, "history");
      if (!input) return [];
      const external = input.sender === "bot";
      const name = external
        ? (message.username ??
          message.bot_profile?.name ??
          message.bot_profile?.real_name ??
          message.bot_id)
        : this.users.get(input.user ?? "")?.userName;
      return [
        {
          ts: input.ts,
          date: new Date(Number(input.ts) * 1000).toISOString(),
          threadTs: input.thread,
          user: external
            ? message.bot_id
              ? "bot:" + message.bot_id
              : "external-bot"
            : input.sender === "mikan"
              ? "bot"
              : input.user,
          text: external ? buildSlackAppMessageText(message) : input.text,
          userName: name,
          displayName: external ? name : this.users.get(input.user ?? "")?.displayName,
          botId: message.bot_id,
          appId: message.app_id ?? message.bot_profile?.app_id,
          subtype: message.subtype,
          isMessagingBot: input.sender !== "human",
          attachments: [],
        },
      ];
    });
  }

  private async backfillAllChannels(
    history?: ReturnType<NonNullable<SlackMessagingBotOptions["installHistory"]>>,
  ) {
    if (!history) return;
    const start = Date.now();
    let count = 0;
    for await (const handle of history()) {
      if (this.stopped) return;
      try {
        count += await handle.appendFetched();
      } catch (error) {
        if (this.stopped) return;
        log.logWarning("Slack history not read; the next start tries again", errorMessage(error));
      }
    }
    log.logBackfillComplete(count, Date.now() - start);
  }

  private async fetchUsers(): Promise<void> {
    let cursor: string | undefined;
    do {
      const result = await this.readClient.users.list({ limit: 200, cursor });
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

  private async fetchChannels() {
    this.channels.clear();
    const listed = new Map<string, "shared" | "direct">();
    let cursor: string | undefined;
    do {
      const result = await this.readClient.conversations.list({
        types: "public_channel,private_channel",
        exclude_archived: true,
        limit: 200,
        cursor,
      });
      if (!result.ok) throw new Error("Slack channel listing failed");
      const channels = result.channels as
        | Array<{
            id?: string;
            name?: string;
            is_member?: boolean;
            is_private?: boolean;
          }>
        | undefined;
      for (const c of channels ?? []) {
        if (!c.id || !c.name || !c.is_member) continue;
        listed.set(c.id, "shared");
        this.channels.set(c.id, {
          id: c.id,
          name: c.name,
        });
      }
      cursor = result.response_metadata?.next_cursor;
    } while (cursor);

    cursor = undefined;
    do {
      const result = await this.readClient.conversations.list({
        types: "im",
        limit: 200,
        cursor,
      });
      if (!result.ok) throw new Error("Slack DM listing failed");
      const ims = result.channels as Array<{ id?: string; user?: string }> | undefined;
      for (const im of ims ?? []) {
        if (!im.id) continue;
        listed.set(im.id, "direct");
        const user = im.user ? this.users.get(im.user) : undefined;
        const name = user ? `DM:${user.userName}` : `DM:${im.id}`;
        this.channels.set(im.id, { id: im.id, name, peer: im.user });
      }
      cursor = result.response_metadata?.next_cursor;
    } while (cursor);
    return [...listed].map(([id, kind]) => ({
      id,
      kind,
      fetch: () => this.readOfficeHistory(id),
    }));
  }
}
