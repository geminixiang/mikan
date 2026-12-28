import { confirmedPost, confirmedStreamMessage } from "./confirm-delivery.js";
import { nativeDisplay } from "../native-receipts.js";
import { privateSlackStream, stopSlackStream } from "./private-stream.js";
import { connectPublicListener, publicEventFields } from "../public-occurrence.js";
import { bindSlackIntake, type SlackIntakeProof } from "./intake-receipts.js";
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
  WorkSignal,
  MessagingBot,
  MessagingEventHandler,
  ConversationResponder,
  MessagingInfo,
} from "../../runtime/types.js";
import { assertConversationId, createOfficeAddress } from "../../office/index.js";
import { enrollmentCommandOf } from "../enrollment-commands.js";
import { COMMAND_MANIFEST, isPersonalCommand, isRetiredNewCommand } from "../commands/manifest.js";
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
  isSlackMessageTs,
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
  isSlackSharedChannelType,
  decideSlackInput,
  normalizeSlackMessage,
  slackActionInputId,
  unescapeSlackText,
} from "./input.js";
import type {
  ConversationKind,
  SlackRecentLine,
  SlackRouting,
  SlackIntakeMessage,
  SlackIntakeScope,
} from "../../office/types.js";
import type { SlackReceipts } from "./receipts.js";

const CHANNEL_LOGIN_GUIDANCE = "Run /pi-login in your DM with me.";

const UNUSED_AGENT_EVENTS = [
  "app_home_opened",
  "app_context_changed",
  "assistant_thread_started",
  "assistant_thread_context_changed",
];

const THREAD_READ_LIMIT = 200;

interface SlashPayload {
  trigger_id?: string;
  command?: string;
  text?: string;
  channel_id?: string;
  user_id?: string;
  user_name?: string;
  thread_ts?: string;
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
  if (!isRecord(value)) return;
  for (const key of ["text", "fallback", "title", "value", "fields", "elements", "blocks"]) {
    collectSlackText(value[key], parts);
  }
}

function buildSlackAppMessageText({ text, blocks, attachments }: SlackRawMessage): string {
  const parts: string[] = [];
  collectSlackText([text, blocks, attachments], parts);
  return unescapeSlackText([...new Set(parts)].join("\n"));
}

export function italicizeLines(text: string): string {
  return text
    .split("\n")
    .map((line) => (line.trim() ? `_${line}_` : line))
    .join("\n");
}

const MRKDWN_CONTEXT_TEXT_LIMIT = 3000;

function buildMrkdwnContextBlock(text: string): object {
  const blockText =
    text.length > MRKDWN_CONTEXT_TEXT_LIMIT
      ? text.substring(0, MRKDWN_CONTEXT_TEXT_LIMIT - 20) + "\n_(truncated)_"
      : text;
  return { type: "context", elements: [{ type: "mrkdwn", text: blockText }] };
}

export function slackDiagnosticContent(text: string, style?: "muted" | "error") {
  return {
    text: style === "error" ? italicizeLines(text) : text,
    blocks: style === "muted" ? [buildMrkdwnContextBlock(text)] : undefined,
  };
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

type SlackControlEntry = Pick<
  SlackIntakeMessage,
  "channel" | "ts" | "thread" | "user" | "text" | "userName" | "interaction" | "date"
>;
interface ReplyPlan {
  replyMode: SlackRouting["replyMode"];
  history: ReplyHistory;
}

interface SlackMessageSource {
  input: SlackInput;
  receipt: SlackIntakeMessage;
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
  private connectedBeforeStop = false;
  private readonly queues = new MessagingQueueMap("Slack", () => this.stopped);
  private intake = new MessagingIntakeTracker("Slack");
  private readonly channelStreams: SlackMessagingBotOptions["channelStreams"];
  private readonly receiptsByChannel = new Map<string, SlackReceipts>();
  private readonly joinReads = new Map<string, Promise<void>>();
  private eventScheduler: EventScheduler | null = null;

  readonly #replyHistory: SlackReplyHistory;
  readonly #bindIntake: ReturnType<typeof bindSlackIntake>;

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
    this.#bindIntake = bindSlackIntake(config.installIntake, this.#isCurrent);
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
    const writeOptions = { retryConfig: { retries: 0 }, fetch: config.fetch };
    this.webClient = config.webApi ?? new WebClient(config.botToken, writeOptions);
    this.readClient =
      config.webApi ??
      new WebClient(config.botToken, {
        retryConfig: retryPolicies.fiveRetriesInFiveMinutes,
        fetch: (input, init) => {
          if (this.stopped) throw new Error("Slack reads stopped");
          return this.fetchFn(input, init);
        },
      });
    const singleAttempt = { ...writeOptions, rejectRateLimitedCalls: true };
    this.statusClient = new WebClient(config.botToken, { ...singleAttempt, timeout: 3000 });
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
      : new WebClient(config.botToken, singleAttempt);
  }

  setEventScheduler(scheduler: EventScheduler): void {
    this.eventScheduler = scheduler;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.connectedBeforeStop = false;
    let history;
    try {
      const auth = await this.webClient.auth.test();
      if (this.stopped) return;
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
      if (this.stopped) return;
      const installation = auth.ok === true ? this.teamId : null;
      history = this.#installHistory?.(() =>
        installation && !this.stopped ? { installation, channels } : undefined,
      );
      if (this.stopped) return;
      log.logInfo(`Loaded ${this.channels.size} channels, ${this.users.size} users`);

      await this.closeInterruptedStreams();
      if (this.stopped) return;
      await this.setupEventHandlers();
      if (this.stopped) return;

      await this.socketClient.start();
    } catch (error) {
      if (this.stopped) return;
      throw error;
    }

    if (this.stopped) {
      if (this.connectedBeforeStop) return;
      try {
        await this.socketClient.disconnect();
      } catch {
        log.logWarning("Could not disconnect a Slack socket opened after shutdown");
      }
      return;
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

  private renderReply(text: string, suggestions?: readonly string[]) {
    return withSuggestedReplies(renderSlackBlocks(this.resolveMentions(text)), suggestions);
  }

  async postMessage(
    channel: string,
    text: string,
    threadTs?: string,
    suggestions?: readonly string[],
  ): Promise<string> {
    return slackRetry(async () => {
      const payload = { channel, thread_ts: threadTs, ...this.renderReply(text, suggestions) };
      const result = await this.webClient.chat.postMessage(payload);
      if (!confirmedPost(result, channel))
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
    const sent = await slackRetry(() =>
      this.webClient.chat.postMessage({
        channel,
        text,
        blocks: blocks as KnownBlock[],
        thread_ts: threadTs,
      }),
    );
    if (!confirmedPost(sent, channel)) throw new Error("Slack did not confirm the blocks");
    this.#replyHistory.posted(channel, sent.ts, threadTs);
    return sent.ts;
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
    const content = slackDiagnosticContent(text, options?.style);
    if (content.blocks)
      await this.postEphemeralBlocks(conversationId, userId, content.text, content.blocks);
    else await this.postEphemeral(conversationId, userId, content.text);
  }

  async updateMessage(
    channel: string,
    ts: string,
    text: string,
    suggestions?: readonly string[],
  ): Promise<void> {
    return slackRetry(async () => {
      const payload = { channel, ts, ...this.renderReply(text, suggestions) };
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
      const streamTs = confirmedStreamMessage(result, channel);
      if (!streamTs) throw Error("Slack did not confirm the stream");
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

  #bindResponse(event: SlackEvent, { replyMode, history }: ReplyPlan, source?: SlackMessageSource) {
    return this.#publicReceipt?.({
      ...publicEventFields(event, event.ts),
      replyInThread: replyMode === "thread",
      type: source ? event.type : "slack_action",
      ...(source ? this.#messageEvidence(source) : { materialize: async () => [] }),
      actorName: this.getUser(event.user)?.userName,
      bot: this,
      responder: createSlackResponder(event, this, { replyMode, history }),
    });
  }

  private createCommandResponder(
    destination: Pick<SlackControlEntry, "channel" | "user" | "thread">,
    history: ReplyHistory,
  ): ConversationResponder {
    const { channel: conversationId, user, thread: threadTs } = destination;
    const conversationKind = slackConversationKind(conversationId);
    const sendToPlatform = async (responseText: string, blocks?: object[]) => {
      if (conversationKind === "shared") {
        await this.postEphemeral(conversationId, user, responseText, threadTs, blocks);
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

    return {
      postNotice: respond,
      respond,
      replaceResponse: respond,
      respondDiagnostic: async (responseText, responseOptions) => {
        const content = slackDiagnosticContent(responseText, responseOptions?.style);
        await sendToPlatform(content.text, content.blocks);
      },
      setTyping: async () => {},
      setWorking: async () => {},
      uploadFile: async (filePath, title) => {
        await this.uploadFile(conversationId, filePath, title);
      },
      deleteResponse: async () => {},
    };
  }

  readonly #isCurrent = (installation: string) => !this.stopped && this.teamId === installation;

  #verifiedDmPeer(channel: string, installation: string) {
    return verifiedPeer({
      web: this.peerWeb(),
      installation,
      channel,
    });
  }
  async #withControlReceipt<T>(
    entry: SlackControlEntry,
    consume: (receipt: SlackIntakeScope, history: ReplyHistory) => T,
  ) {
    const installation = this.teamId;
    if (!installation || !this.#publicReceipt || !this.#bindIntake) return;
    const direct = entry.channel.startsWith("D");
    const peer = direct ? await this.#verifiedDmPeer(entry.channel, installation) : undefined;
    if ((direct && (!peer || peer !== entry.user)) || !this.#isCurrent(installation)) return;
    const proof = this.#bindIntake({
      ...entry,
      control: true,
      directPeer: peer,
      installation,
      files: Object.freeze([]),
      bot: false,
    });
    try {
      return await proof.enter(async (scope) =>
        consume(scope, this.#replyHistory.forTarget(scope)),
      );
    } finally {
      proof.release();
    }
  }

  private bindPrivateStream(channel: string, thread: string, peer: string, installation: string) {
    return privateSlackStream({
      channel,
      thread,
      peer,
      installation,
      current: () => this.#isCurrent(installation),
      apiCall: this.webClient.apiCall.bind(this.webClient),
      reserve: () => this.tryReserveStreamStart(),
      chunks: chunkStreamText,
    });
  }
  private peerWeb(): Pick<
    Parameters<typeof listenSlackReceipts>[0]["web"],
    "users" | "conversations"
  > {
    return {
      users: {
        info: (args) =>
          this.webClient.users.info
            ? this.webClient.users.info(args)
            : this.statusClient.users.info(args),
      },
      conversations: this.webClient.conversations,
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
    const messageTs = isSlackMessageTs(ts) ? ts : undefined;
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
      if (this.stopped) return;
      this.connectedBeforeStop = true;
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
      this.#handleBlockAction(body as SlackBlockActionBody, ack);
    on("app_mention", (payload) => this.#handleMessageEvent(payload, true));
    if (this.#connectLive) {
      const source = await listenSlackReceipts({
        socket: { on },
        web: {
          files: this.singleAttemptClient?.files ?? this.webClient.files,
          postOnce: this.singleAttemptClient?.chat.postMessage,
          auth: this.webClient.auth,
          ...this.peerWeb(),
          chat: this.webClient.chat,
        },
        stream: this.bindPrivateStream.bind(this),
        messagingInfo: () => nativeDisplay(this.getMessagingInfo()),
        renderReply: this.renderReply.bind(this),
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
        current: this.#isCurrent,
      });
      if (this.stopped) return;
      await this.#connectLive(source);
      if (this.stopped) return;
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
    history: readonly SlackRecentLine[],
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
      !isSlackSharedChannelType(input.message.channel_type)
    )
      return;
    const actor = await verifiedHuman({ info: users.info.bind(users) }, team, input.user);
    return actor && this.#isCurrent(team) ? true : undefined;
  }

  async #handleMessageEvent(
    { body, event, ack }: SlackSocketEventArgs,
    mention = false,
    peer?: string,
  ): Promise<void> {
    const message = event as SlackRawMessage;
    const input = message.channel ? this.normalize(message, message.channel, "live") : undefined;
    void ack();
    if (input?.kind === "join") {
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
    const fileShare = message.subtype === "file_share";
    const verifiedSlackFileShare = fileShare
      ? await this.#verifiedSharedFile(body, event, input)
      : undefined;
    if (fileShare && !verifiedSlackFileShare) return;
    if (!input) return;
    const claim = this.receipts(input.channel).claim(input, Date.now());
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
    let receipt: SlackIntakeMessage | undefined;
    if (
      installation &&
      this.#isCurrent(installation) &&
      isRecord(body) &&
      body.team_id === installation &&
      ((!!peer && peer === input.user && input.direct) ||
        (!input.direct &&
          (mention ||
            (message.channel_type === undefined && /^[CG]/.test(input.channel)) ||
            isSlackSharedChannelType(message.channel_type))))
    ) {
      receipt = {
        installation,
        control: peer ? true : undefined,
        verifiedSlackFileShare,
        directPeer: peer,
        channel: input.channel,
        ts: input.ts,
        thread: input.thread,
        ...this.projectMessage(input, this.getUser(input.user ?? "")),
        user: this.messageAuthor(input) ?? "bot",
        bot: input.sender !== "human",
        files: Object.freeze((message.files ?? []).map((file) => file.name)),
        items: this.fileItems(message.files ?? []),
      };
    }
    const proof = receipt && this.#bindIntake?.(receipt);
    try {
      await this.joinReads.get(input.channel);
      await this.#handleInput(input, claim, proof);
    } finally {
      proof?.release();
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
      await this.postEphemeral(input.channel, input.user, CHANNEL_LOGIN_GUIDANCE, input.thread);
  }

  #messageEvidence({ input, receipt }: SlackMessageSource) {
    return {
      nativeHumanInput: input.authority === "own_message" ? (true as const) : undefined,
      verifiedSlackFileShare: receipt.verifiedSlackFileShare,
      hasAttachments: !!receipt.files.length,
      materialize: async () => {
        if (!this.#bindIntake || !this.#isCurrent(receipt.installation))
          throw new Error("Inactive Slack receipt");
        if (!receipt.files.length) return [];
        const proof = this.#bindIntake(receipt);
        try {
          const { failed, saved } = await proof.enter((scope) => scope.stageFiles());
          return failed.length || saved.length !== receipt.files.length ? undefined : saved;
        } finally {
          proof.release();
        }
      },
    };
  }

  async #handleInput(
    input: SlackInput,
    claim: SlackReceiptClaim,
    proof?: SlackIntakeProof,
  ): Promise<void> {
    const receipts = this.receipts(input.channel);
    if (isRetiredNewCommand(input.text)) return receipts.finish(input.id, "record");
    if (!proof || enrollmentCommandOf(input.text)) {
      if (proof) await this.#guideChannelLogin(input);
      return receipts.finish(input.id, "record");
    }
    if (input.sender !== "human" || !input.user) {
      await proof.enter(async (scope) => scope.append());
      return receipts.finish(input.id, "record");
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
    const admitted = await proof.enter(async (scope) => {
      const outcome = resumedRun ? ("run" as const) : await this.decide(input, event, scope);
      scope.append();
      const runState =
        outcome !== "record" && claim === "resumed" ? await scope.requestState() : "unseen";
      return {
        decision: outcome,
        state: runState,
        replyMode: scope.routing.replyMode,
        history: this.#replyHistory.forTarget(scope),
      };
    });
    const { decision, state } = admitted;
    if (decision === "record") return receipts.finish(input.id, decision);

    receipts.decide(input.id, decision, event.sessionKey);
    if (state !== "unseen") return receipts.finish(input.id);
    if (input.delivery === "history")
      log.logInfo(`[${input.channel}] Answering ${input.ts}, missed while mikan was not running`);
    const settle = () => receipts.finish(input.id);
    await processMessageIntake({
      eventBase: event,
      commitPublic: this.#bindResponse(event, admitted, { input, receipt: proof.message }),
      addressed: decision === "run",
      magicWord: { addressed: addressesMikan(input), scopeFallback: "top-level" },
      busyPolicy: "queue",
      processAttachments: async () => [],
      queueKey: event.sessionKey,
      enqueue: (key, work) => this.queues.get(key).admit(() => work().finally(settle)),
      react: (emoji) => this.addReaction(event.channel, event.ts, emoji),
      handler: this.handler,
      bot: this,
      deferAttachmentsUntilRun: true,
    }).then(
      (outcome) => {
        if (outcome !== "enqueued") settle();
      },
      (err) => {
        log.logWarning("Slack message intake failed", String(err));
        settle();
      },
    );
  }

  private async decide(
    input: SlackInput,
    event: SlackEvent,
    { routing: { autoReply }, readRecent }: SlackIntakeScope,
  ): Promise<SlackReceiptDecision> {
    const decision = decideSlackInput(input, { autoReply, missed: false });
    if (decision !== "judge") return decision;
    return readRecent && (await this.evaluateJevAddressed(event, readRecent())) ? "run" : "record";
  }

  async #handleSlashCommand({ body, ack }: SlackSocketEventArgs): Promise<void> {
    const payload = body as SlashPayload;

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
      return ack({ response_type: "ephemeral", text: CHANNEL_LOGIN_GUIDANCE });
    await ack();

    if (
      (this.#publicReceipt && !payload.trigger_id) ||
      !payload.command ||
      !payload.channel_id ||
      !payload.user_id
    ) {
      return;
    }

    const {
      command,
      channel_id: conversation,
      user_id: actor,
      user_name: actorName,
      trigger_id,
    } = payload;
    const entry = COMMAND_MANIFEST.find((candidate) => candidate.slackCommand === command);
    const route = entry?.slackRoute;
    if (!route || isPersonalCommand(entry.name)) return;
    try {
      const kind = slackConversationKind(conversation);
      const ts = (new Date().getTime() / 1000).toFixed(6);
      const suffix = route.includeText ? payload.text?.trim() : undefined;
      const text = suffix ? `/${entry.name} ${suffix}` : `/${entry.name}`;
      const threadTs = route.thread ? payload.thread_ts : undefined;
      if (route.thread) resolveSlackSessionKey(conversation, threadTs);
      assertConversationId(conversation);
      if (!trigger_id?.trim()) return;
      const control = {
        channel: conversation,
        ts,
        thread: threadTs || undefined,
        text,
        user: actor,
        userName: actorName ?? this.getUser(actor)?.userName,
      };
      const history = await this.#withControlReceipt(control, (receipt, bound) => {
        receipt.append();
        return bound;
      });
      if (!history) return;
      const commit = this.#publicReceipt?.({
        conversation,
        thread: control.thread,
        kind,
        type: kind === "direct" ? "dm" : route.privateCommand ? "private_command" : "mention",
        occurrence: ts,
        nativeId: `slash:${trigger_id}`,
        nativeHumanInput: true,
        actor,
        actorName,
        text,
        materialize: async () => [],
        responder: this.createCommandResponder(control, history),
        bot: this,
      });
      if (commit) await commit();
    } catch (err) {
      log.logWarning("Slack slash command error", errorMessage(err));
    }
  }

  async #handleBlockAction(body: SlackBlockActionBody, ack: SlackSocketEventArgs["ack"]) {
    const action = body.actions?.[0];
    const channelId = body.container?.channel_id;
    const userId = body.user?.id;
    const nativeTs = action?.action_ts;
    const trigger = body.trigger_id;
    const occurrence = isSlackMessageTs(nativeTs)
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
      void ack();
      return;
    }
    await ack();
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
          replyMode: receipt.routing.replyMode,
          history,
        };
      },
    );
    if (!admitted) return;
    const { state } = admitted;
    const receipts = this.receipts(channelId);
    if (state !== "unseen") return receipts.finish(id);

    const conversationKind = slackConversationKind(channelId);
    const commit = this.#bindResponse(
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
      admitted,
    );
    this.queues.get(sessionKey).enqueue(async () => {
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

  private fileItems(files: NonNullable<SlackRawMessage["files"]>) {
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
    if (!this.#isCurrent(team)) return false;
    const room = await web.conversations.info({ channel });
    const c = room.channel;
    return Boolean(
      this.#isCurrent(team) &&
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
    if (!this.#isCurrent(team) || !web.users.info) return false;
    const [internal, person] = await Promise.all([
      this.verifyInternalChannel(team, channel),
      web.users.info({ user: actor }),
    ]);
    const u = person.user;
    return Boolean(
      internal &&
      this.#isCurrent(team) &&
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
    const channels = [
      {
        id: channel,
        kind: "shared" as const,
        fetch: () => this.readOfficeHistory(channel, latest),
      },
    ];
    const run = this.#installJoinedHistory?.(() =>
      this.stopped ? undefined : { installation, channels },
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
      return [
        {
          ts: input.ts,
          date: new Date(Number(input.ts) * 1000).toISOString(),
          threadTs: input.thread,
          ...this.projectMessage(input, this.users.get(input.user ?? "")),
          user: input.sender === "mikan" ? "bot" : this.messageAuthor(input),
          isMessagingBot: input.sender !== "human",
          attachments: [],
        },
      ];
    });
  }

  private messageAuthor({ sender, message, user }: SlackInput): string | undefined {
    if (sender !== "bot") return user;
    return message.bot_id ? "bot:" + message.bot_id : "external-bot";
  }

  private projectMessage({ sender, message, text }: SlackInput, person: SlackUser | undefined) {
    const external = sender === "bot";
    const botName = external
      ? (message.username ??
        message.bot_profile?.name ??
        message.bot_profile?.real_name ??
        message.bot_id)
      : undefined;
    return {
      text: external ? buildSlackAppMessageText(message) : text,
      userName: external ? botName : person?.userName,
      displayName: external ? botName : person?.displayName,
      botId: message.bot_id,
      appId: message.app_id ?? message.bot_profile?.app_id,
      subtype: message.subtype,
    };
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
      for (const u of result.members ?? []) {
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

  private listedChannel(
    c: { id?: string; name?: string; user?: string; is_member?: boolean },
    kind: "shared" | "direct",
  ): SlackChannel | undefined {
    if (!c.id) return;
    if (kind === "shared") return c.name && c.is_member ? { id: c.id, name: c.name } : undefined;
    const user = c.user ? this.users.get(c.user) : undefined;
    return { id: c.id, name: `DM:${user ? user.userName : c.id}`, peer: c.user };
  }

  private async fetchChannels() {
    this.channels.clear();
    const listed = new Map<string, "shared" | "direct">();
    for (const kind of ["shared", "direct"] as const) {
      const query =
        kind === "shared"
          ? { types: "public_channel,private_channel", exclude_archived: true }
          : { types: "im" };
      let cursor: string | undefined;
      do {
        const result = await this.readClient.conversations.list({ ...query, limit: 200, cursor });
        if (!result.ok)
          throw new Error(
            kind === "shared" ? "Slack channel listing failed" : "Slack DM listing failed",
          );
        for (const c of result.channels ?? []) {
          const entry = this.listedChannel(c, kind);
          if (!entry) continue;
          listed.set(entry.id, kind);
          this.channels.set(entry.id, entry);
        }
        cursor = result.response_metadata?.next_cursor;
      } while (cursor);
    }
    return [...listed].map(([id, kind]) => ({
      id,
      kind,
      fetch: () => this.readOfficeHistory(id),
    }));
  }
}
