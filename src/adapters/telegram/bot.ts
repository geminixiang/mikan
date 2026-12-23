import {
  privateResponseParts,
  telegramNoticeParts,
  telegramPlainLimit,
  telegramPlainParts,
  telegramTypingRefreshMs,
} from "../response-parts.js";
import type { NativeDelivery, NativeRecovery, WorkSignal } from "../types.js";
import { connectChatReceipt } from "../chat-receipt.js";
import { connectPublicListener } from "../public-occurrence.js";
import { OWNER_BUTTON_PREFIX, nativeOwnerButton, nativeButtonValue } from "../owner-button.js";
import { connectNativeReceipts, nativeDisplay } from "../native-receipts.js";
import type { ConfirmChatReply } from "../types.js";
import { basename } from "node:path";
import { Api, Bot as GrammyMessagingBot, InputFile } from "grammy";
import type { CallbackQuery, InlineKeyboardMarkup, Message } from "grammy/types";
import type { MessagingEventHandler, MessagingInfo, MessagingBot } from "../../runtime/types.js";
import type { ConversationKind } from "../../office/types.js";
import type { TelegramClient, TelegramEvent, TelegramMessagingBotOptions } from "./types.js";
import * as log from "../../log.js";
import { makeThreadSessionKey, resolveChatSessionKey } from "../../sessions/session-key.js";
import {
  MessagingQueueMap,
  MessagingIntakeTracker,
  downloadUrlToFile,
  withRetry,
  shortNameToUnicodeEmoji,
} from "../shared.js";
import type { IncomingAttachment, SavedAttachments } from "../../office/types.js";
import { enrollmentCommandOf } from "../enrollment-commands.js";
import { COMMAND_MANIFEST, telegramCommandMenu, isOrdinaryControl } from "../commands/manifest.js";
import { processMessageIntake } from "../intake.js";
import { createTelegramResponder } from "./context.js";
import {
  tappedKeyboard,
  tappedSuggestedReplyOf,
  TELEGRAM_TAP_TS_PREFIX,
  suggestedReplyKeyboard,
} from "./suggested-replies.js";
import { createOfficeAddress } from "../../office/index.js";
import { errorMessage } from "../../unknown-values.js";

function telegramIsRateLimited(err: Error): boolean {
  return (err as { error_code?: number }).error_code === 429;
}

const telegramRetry = <T>(fn: () => Promise<T>): Promise<T> =>
  withRetry(fn, { isRateLimited: telegramIsRateLimited });

function positiveMessageId(value: string | null) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 && String(id) === value ? id : undefined;
}

function confirmedMessageId(chatId: number, sent: Pick<Message, "chat" | "message_id">): number {
  if (sent.chat?.id !== chatId || !Number.isSafeInteger(sent.message_id) || sent.message_id <= 0)
    throw new Error("Telegram did not confirm a reply in this chat");
  return sent.message_id;
}

class PrivateSendRefused extends Error {}

function privateTextTransport(token: string) {
  const api = new Api(token, { baseFetchConfig: { redirect: "error" } });
  api.config.use(async (prev, method, payload, signal) => {
    const response = await prev(method, payload, signal);
    if (
      method === "sendMessage" &&
      response.ok === false &&
      response.error_code === 403 &&
      !("result" in response)
    )
      throw new PrivateSendRefused();
    return response;
  });
  return api;
}

interface PrivateReplyTarget {
  channel: string | number;
  topic: number | undefined;
  replyTo: number;
  signal: AbortSignal;
}

function isPrivateReplyReceipt(sent: Message, chatId: number, topic: number | undefined) {
  return (
    sent?.chat?.id === chatId &&
    Number.isSafeInteger(sent.message_id) &&
    sent.message_id > 0 &&
    (topic === undefined || sent.message_thread_id === topic)
  );
}

function fromNativeHuman(msg: Message) {
  return (
    msg.from?.is_bot === false &&
    Number.isSafeInteger(msg.from.id) &&
    msg.from.id > 0 &&
    !msg.via_bot &&
    !msg.sender_chat &&
    !msg.forward_origin &&
    !msg.business_connection_id &&
    (msg.chat.type !== "private" || msg.from.id === msg.chat.id)
  );
}

function telegramOccurrence(update: number | undefined, message: number) {
  return update !== undefined &&
    Number.isSafeInteger(update) &&
    update >= 0 &&
    Number.isSafeInteger(message) &&
    message > 0
    ? JSON.stringify([update, message])
    : undefined;
}
interface MessageContext {
  nativeId: string | undefined;
  msg: Message;
  text: string;
  chatId: string;
  chatType: string;
  conversationKind: ConversationKind;
  userId: string;
  userName: string;
  msgId: string;
  threadTs: string | undefined;
  sessionKey: string;
}

function richMessage(markdown: string): { markdown: string } {
  return { markdown };
}

function withKeyboard<T extends object>(
  other: T | undefined,
  keyboard: InlineKeyboardMarkup | undefined,
): (T & { reply_markup?: InlineKeyboardMarkup })[] {
  if (!keyboard) return other ? [other] : [];
  return [{ ...other, reply_markup: keyboard } as T & { reply_markup: InlineKeyboardMarkup }];
}

export class TelegramMessagingBot implements MessagingBot {
  private client: TelegramClient;
  private readonly privateTextApi: TelegramClient["api"];
  private handler: MessagingEventHandler;
  private botToken: string;
  readonly #connect: TelegramMessagingBotOptions["connectLive"];
  #capture: Awaited<ReturnType<typeof connectNativeReceipts>> | undefined;
  private botUserId: string | null = null;
  private botUsername: string | null = null;
  private stopped = false;
  private lifetime = new AbortController();
  private readonly queues = new MessagingQueueMap("Telegram");
  private intake = new MessagingIntakeTracker("Telegram");
  private startupTime: number = 0;
  private readonly onPollingFailure: (error: Error) => void;

  readonly #linkedComputer: TelegramMessagingBotOptions["linkedComputer"];
  readonly #record: ReturnType<typeof connectChatReceipt>;
  readonly #publicReceipt: ReturnType<typeof connectPublicListener> | undefined;
  constructor(handler: MessagingEventHandler, options: TelegramMessagingBotOptions) {
    options.installNoticeTarget?.(
      this.queues.noticeTarget({
        platform: "telegram",
        installation: () => this.botUserId,
        closed: () => this.stopped,
        kind: this.conversationKindOf.bind(this),
        post: async (channel, text) => {
          for (const part of telegramNoticeParts(text)) {
            await this.postMessage(channel, part);
          }
        },
        postInThread: (channel, thread, text) =>
          this.postReply(Number(channel), Number(thread), text),
      }),
    );
    this.#publicReceipt = options.connectPublic
      ? connectPublicListener("telegram", options.connectPublic, () => this.botUserId)
      : undefined;
    this.#linkedComputer = options.linkedComputer;
    this.#record = connectChatReceipt(options.installIntake, () =>
      this.stopped ? null : this.botUserId,
    );
    this.handler = handler;
    this.botToken = options.token;
    this.#connect = options.connectLive;
    this.client = options.client ?? new GrammyMessagingBot(options.token);
    this.privateTextApi = options.client?.api ?? privateTextTransport(options.token);
    this.onPollingFailure =
      options.onPollingFailure ?? (() => log.logWarning("Telegram polling error"));
    this.client.catch(() => {
      log.logWarning("Telegram error");
    });
  }

  private privateReply({
    channel,
    topic,
    replyTo,
    signal,
  }: PrivateReplyTarget): NativeDelivery["reply"] {
    return async (text, confirm, refused) => {
      signal.throwIfAborted();
      const api = refused ? this.privateTextApi : this.client.api;
      let sent: Message;
      try {
        sent = await api.sendMessage(channel, text, {
          ...(topic !== undefined ? { message_thread_id: topic } : {}),
          reply_parameters: { message_id: replyTo },
        });
      } catch (error) {
        if (refused && error instanceof PrivateSendRefused) return refused();
        throw error;
      }
      if (!isPrivateReplyReceipt(sent, Number(channel), topic)) return;
      if (sent.is_topic_message && topic === undefined) return;
      const parent = sent.reply_to_message;
      if (
        parent &&
        (parent.message_id !== replyTo || (parent.chat && parent.chat.id !== sent.chat.id))
      )
        return;
      confirm?.({ channel: String(sent.chat.id), message: String(sent.message_id) });
    };
  }

  private privateRoute(signal: AbortSignal): NonNullable<NativeRecovery["locate"]> {
    return async (channel, thread, occurrence) => {
      const topic = thread?.startsWith("topic-") ? Number(thread.slice(6)) : undefined;
      if (topic !== undefined && (!Number.isSafeInteger(topic) || topic <= 0)) return undefined;
      const chat = await this.client.api.getChat?.(channel);
      if (chat?.type !== "private" || String(chat.id) !== channel) return undefined;
      return {
        peer: String(chat.id),
        postDiagnostic: (text, _message, active) =>
          this.privateDiagnostic(chat.id, topic, text, () => active() && !signal.aborted),
        signal: (kind, active) => this.privateWorkSignal(chat.id, topic, occurrence, kind, active),
        editPreview: (message, text, buttons) =>
          this.editPrivatePreview(chat.id, topic, message, text, buttons),
        reply: this.privateReply({ channel: chat.id, topic, replyTo: Number(occurrence), signal }),
      };
    };
  }
  async start(): Promise<void> {
    this.stopped = false;
    this.lifetime.abort();
    this.lifetime = new AbortController();
    const { signal } = this.lifetime;
    const me = await this.client.api.getMe();
    this.botUserId = String(me.id);
    if (this.#connect)
      this.#capture = await connectNativeReceipts(this.#connect, {
        platform: "telegram",
        retired: () => signal.aborted,
        installation: this.botUserId,
        typingRefreshMs: telegramTypingRefreshMs,
        maxPreviewLength: telegramPlainLimit,
        planFinalParts: telegramPlainParts,
        messagingInfo: () => nativeDisplay(this.getMessagingInfo()),
        locateFile: async ({ office, peer, kind, thread, occurrence }) => {
          const chat = await this.client.api.getChat?.(office);
          if (
            this.stopped ||
            this.botUserId !== String(me.id) ||
            !chat ||
            String(chat.id) !== office
          )
            return;
          if (
            kind === "direct"
              ? chat.type !== "private" || peer !== office
              : peer !== "shared" || !["group", "supergroup", "channel"].includes(chat.type)
          )
            return;
          const inTopic = kind === "direct" && thread !== null && thread.startsWith("topic-");
          const topic = inTopic ? positiveMessageId(thread.slice(6)) : undefined;
          const reply = positiveMessageId(inTopic ? occurrence : (thread ?? occurrence));
          if (!reply || (inTopic && !topic)) return;
          return async (bytes, filename) => {
            const sent = await this.client.api.sendDocument(
              chat.id,
              new InputFile(Buffer.from(bytes), filename),
              {
                ...(topic !== undefined ? { message_thread_id: topic } : {}),
                reply_parameters: { message_id: reply },
              },
            );
            confirmedMessageId(chat.id, sent);
            if (
              !sent.document?.file_id ||
              (inTopic &&
                (sent.message_thread_id !== topic || sent.reply_to_message?.message_id !== reply))
            )
              throw Error("Unconfirmed Telegram document");
          };
        },
        deliverSharedFailure: async (channel, thread, occurrence, text, topic) => {
          if (topic === "telegram-topic")
            return this.#postTopicNotice(channel, Number(thread), Number(occurrence), text);
          const sent = await this.client.api.sendMessage(channel, text, {
            reply_parameters: { message_id: Number(thread ?? occurrence) },
          });
          confirmedMessageId(Number(channel), sent);
        },
        locate: this.privateRoute(signal),
      });
    this.botUsername = me.username ?? null;
    this.startupTime = Date.now();

    await this.client.api.setMyCommands(telegramCommandMenu());
    if (this.stopped) return;

    this.setupEventHandlers();

    this.client.start().catch((err: unknown) => {
      if (this.stopped) return;
      this.onPollingFailure(err instanceof Error ? err : new Error(String(err)));
    });

    log.logConnected("Telegram");
    log.logInfo(`Telegram bot started as @${this.botUsername ?? this.botUserId}`);
  }

  private async privateWorkSignal(
    chatId: number,
    topic: number | undefined,
    occurrence: string,
    kind: WorkSignal,
    active: () => boolean,
  ) {
    if (this.stopped || !active()) return;
    if (kind === "typing")
      await this.client.api.sendChatAction(
        chatId,
        "typing",
        topic === undefined ? {} : { message_thread_id: topic },
      );
    if (kind === "acknowledge")
      await this.client.api.setMessageReaction(chatId, Number(occurrence), [
        { type: "emoji", emoji: "🫡" },
      ]);
  }
  private async privateDiagnostic(
    chat: number,
    topic: number | undefined,
    text: string,
    active: () => boolean,
  ) {
    for (const part of privateResponseParts("telegram", text)) {
      if (!active()) return;
      await this.client.api.sendRichMessage(
        chat,
        richMessage(part),
        topic === undefined ? {} : { message_thread_id: topic },
      );
    }
  }
  private async editPrivatePreview(
    channel: number,
    topic: number | undefined,
    message: string,
    text: string,
    buttons?: readonly string[],
  ) {
    if (this.stopped) throw Error("Telegram stopped");
    try {
      const keyboard = buttons?.length
        ? suggestedReplyKeyboard(
            buttons,
            topic === undefined
              ? String(channel)
              : makeThreadSessionKey(String(channel), `topic-${topic}`),
          )
        : undefined;
      const edited = await this.client.api.editMessageText(
        channel,
        Number(message),
        text,
        ...withKeyboard(undefined, keyboard),
      );
      if (
        typeof edited !== "object" ||
        edited.chat.id !== channel ||
        String(edited.message_id) !== message ||
        (topic !== undefined && edited.message_thread_id !== topic)
      )
        throw Error("Unconfirmed Telegram preview edit");
    } catch (err) {
      if (
        !(
          err instanceof Error &&
          "error_code" in err &&
          err.error_code === 400 &&
          err.message.includes("message is not modified")
        )
      )
        throw err;
    }
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.lifetime.abort();
    try {
      await this.client.stop();
    } finally {
      await this.intake.close();
      await this.queues.close();
    }
  }

  async postMessage(channel: string, text: string): Promise<string> {
    const result = await this.postMessageRaw(parseInt(channel), text);
    return String(result);
  }

  async addReaction(channel: string, messageTs: string, emoji: string): Promise<void> {
    await telegramRetry(async () => {
      await this.client.api.setMessageReaction(parseInt(channel), parseInt(messageTs), [
        { type: "emoji", emoji: shortNameToUnicodeEmoji(emoji) as never },
      ]);
    });
  }

  async updateMessage(
    channel: string,
    ts: string,
    text: string,
    keyboard?: InlineKeyboardMarkup,
  ): Promise<void> {
    return telegramRetry(async () => {
      try {
        await this.client.api.editMessageText(
          parseInt(channel),
          parseInt(ts),
          richMessage(text),
          ...withKeyboard(undefined, keyboard),
        );
      } catch (err) {
        const msg = errorMessage(err);
        if (msg.includes("message is not modified")) return;
        throw err;
      }
    });
  }

  conversationKindOf(conversationId: string): ConversationKind {
    return conversationId.startsWith("-") ? "shared" : "direct";
  }

  async #submitDirect(
    mc: MessageContext,
    receipt: {
      hasAttachments: boolean;
      personalFiles: readonly IncomingAttachment[];
      materialize(): Promise<SavedAttachments["saved"] | undefined>;
    },
  ): Promise<boolean> {
    if (!this.#capture || mc.chatType !== "private") return false;
    const { signal } = this.lifetime;
    const { msg, chatId, msgId, userId, threadTs } = mc;
    if (!this.botUserId || !fromNativeHuman(msg)) return true;
    if (isOrdinaryControl(this.cleanText(mc.text))) return false;
    const copy = structuredClone(msg);
    const topic = copy.is_topic_message ? copy.message_thread_id : undefined;
    const target = {
      ...(topic !== undefined ? { message_thread_id: topic } : {}),
      reply_parameters: { message_id: copy.message_id },
    };
    await this.#capture(
      {
        office: createOfficeAddress("telegram", chatId),
        installation: this.botUserId,
        user: userId,
        peer: chatId,
        kind: "direct",
        occurrence: msgId,
        origin: "own_message",
      },
      {
        text: this.cleanText(mc.text),
        thread: topic !== undefined ? `topic-${topic}` : (threadTs ?? null),
        hasAttachments: receipt.hasAttachments,
        materialize: receipt.materialize,
        personalFiles: receipt.personalFiles,
        nativeComputerControl: true,
        replyWithButton: async (text, button) => {
          signal.throwIfAborted();
          const posted = await this.client.api.sendMessage(chatId, text, {
            ...target,
            reply_markup: {
              inline_keyboard: [
                [{ text: button.actionId, callback_data: nativeButtonValue(button) }],
              ],
            },
          });
          if (
            !isPrivateReplyReceipt(posted, Number(chatId), topic) ||
            Boolean(posted.is_topic_message) !== (topic !== undefined)
          )
            throw new Error("Telegram did not confirm the owner button");
          return { channel: String(posted.chat.id), message: String(posted.message_id) };
        },
        reply: this.privateReply({ channel: chatId, topic, replyTo: copy.message_id, signal }),
      },
    );
    return true;
  }

  getMessagingInfo(): MessagingInfo {
    return {
      name: "telegram",
      trustModel: "membership",
      showsSuggestedReplies: true,
      formattingGuide:
        "## Telegram Formatting (Markdown)\nWrite ordinary Markdown — headings, lists, tables, code fences, quotes and links all render natively. Nothing needs converting by hand.",
      channels: [],
      users: [],
    };
  }

  async #postTopicNotice(channel: string, topic: number, occurrence: number, text: string) {
    if (!Number.isSafeInteger(topic) || topic <= 0) throw new Error("Missing Telegram topic");
    const sent = await this.client.api.sendMessage(channel, text, {
      message_thread_id: topic,
      reply_parameters: { message_id: occurrence },
    });
    confirmedMessageId(Number(channel), sent);
  }

  async postMessageRaw(
    chatId: number,
    text: string,
    keyboard?: InlineKeyboardMarkup,
  ): Promise<number> {
    return telegramRetry(async () => {
      const result = await this.client.api.sendRichMessage(
        chatId,
        richMessage(text),
        ...withKeyboard(undefined, keyboard),
      );
      return confirmedMessageId(chatId, result);
    });
  }

  async postReply(
    chatId: number,
    replyToMessageId: number,
    text: string,
    keyboard?: InlineKeyboardMarkup,
  ): Promise<number> {
    return telegramRetry(async () => {
      const result = await this.client.api.sendRichMessage(
        chatId,
        richMessage(text),
        ...withKeyboard({ reply_parameters: { message_id: replyToMessageId } }, keyboard),
      );
      return confirmedMessageId(chatId, result);
    });
  }

  async deleteMessageRaw(chatId: number, messageId: number): Promise<void> {
    await this.client.api.deleteMessage(chatId, messageId);
  }

  async sendTyping(chatId: number): Promise<void> {
    await this.client.api.sendChatAction(chatId, "typing");
  }

  async uploadFile(channel: string, filePath: string, title?: string): Promise<void> {
    return telegramRetry(async () => {
      const fileName = title ?? basename(filePath);
      await this.client.api.sendDocument(parseInt(channel), new InputFile(filePath, fileName));
    });
  }

  #recordMessage(mc: MessageContext) {
    if (!mc.nativeId || !mc.msg.from || (mc.chatType === "private" && !fromNativeHuman(mc.msg)))
      return false;
    const items = this.#fileItems(mc.msg);
    const privateInput =
      mc.chatType === "private" &&
      (/^[!/]computer(?:\s|$)/i.test(this.cleanText(mc.text).trim()) ||
        (this.botUserId && this.#linkedComputer?.(this.botUserId, mc.chatId)));
    let receive: (() => Promise<SavedAttachments>) | undefined;
    const confirm = this.#record({
      attachments: {
        items,
        bind: (read) => {
          receive = read;
        },
      },
      nativeId: mc.nativeId,
      sessionKey: mc.sessionKey,
      channel: mc.chatId,
      direct: mc.chatType === "private",
      ts: mc.msgId,
      date: new Date(mc.msg.date * 1000).toISOString(),
      thread: mc.threadTs,
      user: mc.userId,
      userName: mc.userName,
      text: privateInput ? "[private computer]" : this.cleanText(mc.text),
      files: privateInput ? [] : Object.freeze(items.map((item) => item.name)),
    });
    if (!confirm) return false;
    return {
      confirm,
      hasAttachments: items.length > 0,
      personalFiles: items,
      materialize: async () => {
        if (!items.length) return [];
        if (!receive) throw new Error("Missing receipt file grant");
        const { saved, failed } = await receive();
        if (failed.length) return undefined;
        return saved;
      },
    };
  }

  #fileItems(message: Message) {
    const items: IncomingAttachment[] = [];

    const photo = message.photo?.[message.photo.length - 1];
    if (photo) {
      items.push(this.telegramFileItem(photo.file_id, `photo_${message.message_id}.jpg`));
    }
    if (message.document) {
      const doc = message.document;
      items.push(
        this.telegramFileItem(doc.file_id, doc.file_name ?? `document_${message.message_id}`),
      );
    }

    return items;
  }

  private telegramFileItem(fileId: string, name: string): IncomingAttachment {
    return {
      nativeId: fileId,
      name,
      download: async (destPath) => {
        const file = await this.client.api.getFile(fileId);
        if (!file.file_path) throw new Error(`Telegram file has no path: ${fileId}`);
        await downloadUrlToFile(
          `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`,
          destPath,
        );
      },
    };
  }

  private extractMessageContext(msg: Message, update: number | undefined): MessageContext | null {
    const nativeId = telegramOccurrence(update, msg.message_id);
    if (
      !Number.isSafeInteger(msg.message_id) ||
      msg.message_id < 1 ||
      (this.#publicReceipt && !nativeId)
    )
      return null;
    if (msg.date * 1000 < this.startupTime) return null;
    if (msg.from?.is_bot) return null;
    if (
      msg.is_topic_message &&
      (!msg.message_thread_id ||
        !Number.isSafeInteger(msg.message_thread_id) ||
        msg.message_thread_id < 1)
    )
      return null;

    const text = msg.text ?? msg.caption ?? "";
    if (!text && !msg.document && !msg.photo) return null;

    const chatId = String(msg.chat.id);
    const chatType = msg.chat.type;
    const userId = String(msg.from?.id ?? "unknown");
    const userName = msg.from?.username ?? msg.from?.first_name ?? userId;
    const msgId = String(msg.message_id);
    const replyToId = msg.reply_to_message?.message_id;
    const threadTs = replyToId ? String(replyToId) : undefined;
    const conversationKind = chatType === "private" ? "direct" : "shared";

    const sessionKey = resolveChatSessionKey({
      conversationId: chatId,
      conversationKind,
      messageId: msgId,
      threadTs,
    });

    return {
      nativeId,
      msg,
      text,
      chatId,
      chatType,
      conversationKind,
      userId,
      userName,
      msgId,
      threadTs,
      sessionKey,
    };
  }

  private isAddressedToMessagingBot(text: string, chatType: string): boolean {
    if (chatType === "private") return true;
    if (!this.botUsername) return false;
    return text.toLowerCase().includes(`@${this.botUsername.toLowerCase()}`);
  }

  private cleanText(text: string): string {
    if (!this.botUsername) return text.trim();
    return text.replace(new RegExp(`@${this.botUsername}`, "gi"), "").trim();
  }

  async #captureOwnerTap(query: CallbackQuery, ephemeral: (text: string) => Promise<void>) {
    const button = nativeOwnerButton(query.data ?? "");
    const msg = query.message;
    if (
      !button ||
      !this.#capture ||
      !this.botUserId ||
      !query.id.trim() ||
      !msg ||
      msg.chat.type !== "private" ||
      msg.chat.id !== query.from.id ||
      query.from.is_bot !== false ||
      !Number.isSafeInteger(msg.message_id) ||
      msg.message_id <= 0
    )
      return;
    const { signal } = this.lifetime;
    const topic = msg.is_topic_message ? msg.message_thread_id : undefined;
    if (msg.is_topic_message && (!Number.isSafeInteger(topic) || !topic || topic < 0)) return;
    const channel = String(msg.chat.id),
      message = String(msg.message_id);
    await this.#capture(
      {
        office: createOfficeAddress("telegram", channel),
        installation: this.botUserId,
        user: String(query.from.id),
        peer: channel,
        kind: "direct",
        origin: "owner_action",
        occurrence: `callback:${query.id}`,
        click: { ...button, channel, message },
      },
      {
        text: "",
        thread: topic === undefined ? null : `topic-${topic}`,
        materialize: async () => [],
        ephemeral,
        reply: this.privateReply({ channel, topic, replyTo: msg.message_id, signal }),
      },
    );
  }
  async #handleCallbackQuery(query: CallbackQuery, update: number | undefined): Promise<void> {
    if (query.data?.startsWith(OWNER_BUTTON_PREFIX)) {
      let hint: string | undefined;
      try {
        await this.#captureOwnerTap(query, async (text) => {
          hint = text;
        });
      } finally {
        if (hint) await this.client.api.answerCallbackQuery(query.id, { text: hint });
        else await this.client.api.answerCallbackQuery(query.id);
      }
      return;
    }
    await this.client.api.answerCallbackQuery(query.id);
    return this.#handleSuggestedReply(query, update);
  }

  async #handleSuggestedReply(query: CallbackQuery, update: number | undefined): Promise<void> {
    const tapped = tappedSuggestedReplyOf(query);
    const tappedMessage = query.message;
    if (!tapped || !tappedMessage || !query.id?.trim()) return;
    if (
      tappedMessage.chat.type === "private" &&
      (query.from.is_bot !== false || query.from.id !== tappedMessage.chat.id)
    )
      return;
    const nativeId = telegramOccurrence(update, tappedMessage.message_id);
    if (!nativeId || tapped.text.trim() === "/new") return;
    const chatId = String(tappedMessage.chat.id);
    const conversationKind = tappedMessage.chat.type === "private" ? "direct" : "shared";
    const userId = String(query.from.id);
    const userName = query.from.username ?? query.from.first_name;
    const ts = `${TELEGRAM_TAP_TS_PREFIX}${query.id}`;
    const threadTs = conversationKind === "shared" ? String(tappedMessage.message_id) : undefined;
    const original =
      "reply_to_message" in tappedMessage ? tappedMessage.reply_to_message?.message_id : undefined;
    const nativeThread = original === undefined ? threadTs : String(original);
    if (this.#publicReceipt && tapped.sessionSuffix && tapped.sessionSuffix !== nativeThread)
      return;
    const sessionKey = tapped.sessionSuffix
      ? makeThreadSessionKey(chatId, tapped.sessionSuffix)
      : chatId;

    const confirm = this.#record({
      nativeId,
      sessionKey,
      channel: chatId,
      direct: conversationKind === "direct",
      ts,
      date: new Date().toISOString(),
      thread: threadTs,
      user: userId,
      userName,
      text: tapped.text,
      files: [],
    });
    if (!confirm) return;
    const eventBase: TelegramEvent = {
      type: "message",
      address: createOfficeAddress("telegram", chatId),
      conversationKind,
      ts,
      thread_ts: threadTs,
      sessionKey,
      user: userId,
      userName,
      text: tapped.text,
    };

    await processMessageIntake({
      eventBase,
      commitPublic: this.#publicReceipt?.({
        conversation: chatId,
        thread: nativeThread,
        kind: conversationKind,
        type: eventBase.type,
        occurrence: ts,
        nativeId,
        actor: userId,
        actorName: userName,
        text: tapped.text,
        materialize: async () => [],
        responder: createTelegramResponder(eventBase, this, confirm),
        bot: this,
      }),
      addressed: true,
      magicWord: { addressed: true, scopeFallback: "always" },
      busyPolicy: "reject",
      processAttachments: async () => [],
      queueKey: sessionKey,
      enqueue: (queueKey, work) => this.queues.get(queueKey).admit(work),
      handler: this.handler,
      bot: this,
    });

    try {
      await this.client.api.editMessageReplyMarkup(
        tappedMessage.chat.id,
        tappedMessage.message_id,
        {
          reply_markup: tappedKeyboard(userName, tapped.text),
        },
      );
    } catch (err) {
      log.logWarning("Could not replace the suggested replies after a tap", errorMessage(err));
    }
  }

  async #dispatchCommand(mc: MessageContext, confirm: ConfirmChatReply) {
    const commandText = this.cleanText(mc.text);
    const event: TelegramEvent = {
      type: "command",
      address: createOfficeAddress("telegram", mc.chatId),
      conversationKind: mc.conversationKind,
      ts: mc.msgId,
      thread_ts: mc.threadTs,
      sessionKey: mc.sessionKey,
      user: mc.userId,
      userName: mc.userName,
      text: commandText,
      attachments: [],
    };
    const responder = createTelegramResponder(event, this, confirm);
    const commit = this.#publicReceipt?.({
      conversation: mc.chatId,
      thread: mc.threadTs,
      kind: mc.conversationKind,
      type: "command",
      occurrence: mc.msgId,
      nativeId: mc.nativeId,
      nativeHumanInput: true,
      actor: mc.userId,
      actorName: mc.userName,
      text: commandText,
      materialize: async () => [],
      responder,
      bot: this,
    });
    if (commit) await commit();
  }

  async #guideGroupLogin(mc: MessageContext) {
    if (
      !mc.nativeId ||
      !this.botUserId ||
      (mc.chatType !== "group" && mc.chatType !== "supergroup") ||
      !fromNativeHuman(mc.msg)
    )
      return;
    try {
      const peer = await this.client.api.getChat?.(mc.userId);
      if (peer?.type === "private" && String(peer.id) === mc.userId) {
        await this.client.api.sendMessage(
          peer.id,
          "Account setup is private. Send /login <service> here in this DM.",
        );
        return;
      }
    } catch {
      log.logWarning("Telegram private login guidance could not be delivered");
    }
    await this.client.api.sendMessage(mc.msg.chat.id, "Run /login in your DM with me.", {
      reply_parameters: { message_id: mc.msg.message_id },
    });
  }

  private setupEventHandlers(): void {
    this.client.on("callback_query:data", (ctx) =>
      this.intake.run(async () => {
        if (ctx.callbackQuery)
          await this.#handleCallbackQuery(ctx.callbackQuery, ctx.update?.update_id);
      }),
    );

    for (const entry of COMMAND_MANIFEST) {
      if (!entry.telegramCommand || entry.magicWord) continue;
      this.client.command(entry.name, (ctx) =>
        this.intake.run(async () => {
          const mc = ctx.message
            ? this.extractMessageContext(ctx.message, ctx.update?.update_id)
            : null;
          if (!mc || !fromNativeHuman(mc.msg)) return;
          const receipt = this.#recordMessage(mc);
          if (!receipt || (await this.#submitDirect(mc, receipt))) return;
          await this.#dispatchCommand(mc, receipt.confirm);
        }),
      );
    }

    this.client.on("message", (ctx) =>
      this.intake.run(async () => {
        const mc = ctx.message
          ? this.extractMessageContext(ctx.message, ctx.update?.update_id)
          : null;
        if (!mc) return;
        if (enrollmentCommandOf(this.cleanText(mc.text))) {
          if (mc.chatType !== "private") return this.#guideGroupLogin(mc);
          if (!this.#capture) return;
        }
        const receipt = this.#recordMessage(mc);
        if (!receipt || (await this.#submitDirect(mc, receipt))) return;
        const { confirm, materialize } = receipt;

        const cleanedText = this.cleanText(mc.text);
        const addressedToMessagingBot = this.isAddressedToMessagingBot(mc.text, mc.chatType);
        const addressed = mc.chatType === "private" || addressedToMessagingBot;

        const eventBase: TelegramEvent = {
          type: "message",
          address: createOfficeAddress("telegram", mc.chatId),
          conversationKind: mc.conversationKind,
          ts: mc.msgId,
          thread_ts: mc.threadTs,
          sessionKey: mc.sessionKey,
          user: mc.userId,
          userName: mc.userName,
          text: cleanedText,
        };

        const topic = mc.msg.is_topic_message ? mc.msg.message_thread_id : undefined;
        const responder = createTelegramResponder(eventBase, this, confirm);
        if (topic !== undefined)
          responder.postNotice = (text) =>
            this.#postTopicNotice(mc.chatId, topic, Number(mc.msgId), text);
        await processMessageIntake({
          eventBase,
          commitPublic: this.#publicReceipt?.({
            conversation: mc.chatId,
            thread: mc.threadTs,
            kind: mc.conversationKind,
            type: eventBase.type,
            occurrence: mc.msgId,
            nativeId: mc.nativeId,
            telegramTopic: topic,
            hasAttachments: receipt.hasAttachments,
            nativeHumanInput: fromNativeHuman(mc.msg) ? true : undefined,
            actor: mc.userId,
            actorName: mc.userName,
            text: cleanedText,
            materialize,
            responder,
            bot: this,
          }),
          addressed,
          magicWord: {
            addressed: addressedToMessagingBot || mc.chatType === "private",
            scopeFallback: "always",
          },
          busyPolicy: "reject",
          processAttachments: async () => [],
          queueKey: mc.sessionKey,
          enqueue: (queueKey, work) => this.queues.get(queueKey).admit(work),
          handler: this.handler,
          bot: this,
        });
      }),
    );
  }
}
