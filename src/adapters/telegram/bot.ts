import {
  privateResponseParts,
  telegramNoticeParts,
  telegramPlainLimit,
  telegramPlainParts,
  telegramTypingRefreshMs,
} from "../response-parts.js";
import type { NativeDelivery, NativeRecovery, ConfirmChatReply } from "../types.js";
import { createChatIntake } from "../chat-intake.js";
import { publicEventFields } from "../public-occurrence.js";
import { OWNER_BUTTON_PREFIX, nativeOwnerButton, nativeButtonValue } from "../owner-button.js";
import { connectNativeReceipts, nativeDisplay } from "../native-receipts.js";
import { basename } from "node:path";
import { Api, Bot as GrammyMessagingBot, InputFile } from "grammy";
import type { CallbackQuery, InlineKeyboardMarkup, Message } from "grammy/types";
import type { MessagingEventHandler, MessagingInfo, MessagingBot } from "../../runtime/types.js";
import type { ConversationKind, NativeChatMessage } from "../../office/types.js";
import type {
  TelegramClient,
  TelegramEvent,
  TelegramMessagingBotOptions,
  TelegramUpdateHandler,
} from "./types.js";
import * as log from "../../log.js";
import { makeThreadSessionKey, resolveChatSessionKey } from "../../sessions/session-key.js";
import { downloadUrlToFile, withRetry, shortNameToUnicodeEmoji } from "../shared.js";
import type { IncomingAttachment, SavedAttachments } from "../../office/types.js";
import { enrollmentCommandOf } from "../enrollment-commands.js";
import {
  COMMAND_MANIFEST,
  telegramCommandMenu,
  isOrdinaryControl,
  isRetiredNewCommand,
} from "../commands/manifest.js";
import {
  createTelegramResponder,
  telegramIsRateLimited,
  telegramNoticeFailure,
} from "./context.js";
import {
  tappedKeyboard,
  tappedSuggestedReplyOf,
  TELEGRAM_TAP_TS_PREFIX,
  suggestedReplyKeyboard,
} from "./suggested-replies.js";
import { createOfficeAddress } from "../../office/index.js";
import { errorMessage } from "../../unknown-values.js";

const telegramRetry = <T>(fn: () => Promise<T>): Promise<T> =>
  withRetry(fn, { isRateLimited: telegramIsRateLimited });

function validId(id: number | undefined) {
  return id !== undefined && Number.isSafeInteger(id) && id > 0;
}

function positiveMessageId(value: string | null) {
  const id = Number(value);
  return validId(id) && String(id) === value ? id : undefined;
}

function confirmedMessageId(chatId: number, sent: Pick<Message, "chat" | "message_id">): number {
  if (sent.chat?.id !== chatId || !validId(sent.message_id))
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
    validId(sent.message_id) &&
    (topic === undefined || sent.message_thread_id === topic)
  );
}

function fromNativeHuman(msg: Message) {
  return (
    msg.from?.is_bot === false &&
    validId(msg.from.id) &&
    !msg.via_bot &&
    !msg.sender_chat &&
    !msg.forward_origin &&
    !msg.business_connection_id &&
    (msg.chat.type !== "private" || msg.from.id === msg.chat.id)
  );
}

function telegramOccurrence(update: number | undefined, message: number) {
  return update !== undefined && Number.isSafeInteger(update) && update >= 0 && validId(message)
    ? JSON.stringify([update, message])
    : undefined;
}
type MessageFields = Required<
  Pick<NativeChatMessage, "channel" | "direct" | "sessionKey" | "ts" | "user" | "userName" | "text">
> & { thread?: string };
interface MessageDelivery {
  event: SessionEvent;
  confirm: ConfirmChatReply;
  topic: number | undefined;
  messageId: number;
}
interface MessageContext {
  nativeId: string | undefined;
  msg: Message;
  chatType: Message["chat"]["type"];
  fields: MessageFields;
  addressed: boolean;
}

type SessionEvent = TelegramEvent & { sessionKey: string };

function telegramEvent(type: TelegramEvent["type"], fields: MessageFields): SessionEvent {
  const { channel, direct, thread, ...message } = fields;
  return {
    type,
    address: createOfficeAddress("telegram", channel),
    conversationKind: direct ? "direct" : "shared",
    thread_ts: thread,
    ...message,
  };
}

function topicOptions(topic?: number) {
  return topic === undefined ? {} : { message_thread_id: topic };
}

function replyOptions(message_id: number, topic?: number) {
  return { ...topicOptions(topic), reply_parameters: { message_id } };
}

function withKeyboard(keyboard?: InlineKeyboardMarkup) {
  return keyboard ? [{ reply_markup: keyboard }] : [];
}

export class TelegramMessagingBot implements MessagingBot {
  private client: TelegramClient;
  private readonly privateTextApi: TelegramClient["api"];
  private botToken: string;
  readonly #connect: TelegramMessagingBotOptions["connectLive"];
  #capture: Awaited<ReturnType<typeof connectNativeReceipts>> | undefined;
  private botUserId: string | null = null;
  private botUsername: string | null = null;
  readonly #chat;
  private startupTime: number = 0;
  private readonly onPollingFailure: (error: Error) => void;

  constructor(handler: MessagingEventHandler, options: TelegramMessagingBotOptions) {
    this.#chat = createChatIntake(
      {
        platform: "telegram",
        bot: this,
        handler,
        installed: () => this.botUserId,
        post: (channel, text) => this.#postNotice(channel, text),
        postInThread: (channel, thread, text) => this.#postNotice(channel, text, thread),
      },
      options,
    );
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

  private privateReply(target: PrivateReplyTarget): NativeDelivery["reply"] {
    const { channel, topic, replyTo, signal } = target;
    return async (text, confirm, refused) => {
      signal.throwIfAborted();
      const api = refused ? this.privateTextApi : this.client.api;
      let sent: Message;
      try {
        sent = await api.sendMessage(channel, text, replyOptions(replyTo, topic));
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

  private privateRoute(signal: AbortSignal): NativeRecovery["locate"] {
    return async (channel, thread, occurrence) => {
      const topic = thread?.startsWith("topic-") ? Number(thread.slice(6)) : undefined;
      if (topic !== undefined && !validId(topic)) return undefined;
      const chat = await this.client.api.getChat?.(channel);
      if (chat?.type !== "private" || String(chat.id) !== channel) return undefined;
      return {
        peer: String(chat.id),
        postDiagnostic: async (text, _message, active) => {
          for (const markdown of privateResponseParts("telegram", text)) {
            if (!active() || signal.aborted) return;
            await this.client.api.sendRichMessage(chat.id, { markdown }, topicOptions(topic));
          }
        },
        signal: async (kind, active) => {
          if (this.#chat.stopped || !active()) return;
          if (kind === "typing")
            await this.client.api.sendChatAction(chat.id, "typing", topicOptions(topic));
          if (kind === "acknowledge")
            await this.client.api.setMessageReaction(chat.id, Number(occurrence), [
              { type: "emoji", emoji: "🫡" },
            ]);
        },
        editPreview: (message, text, buttons) =>
          this.editPrivatePreview(chat.id, topic, message, text, buttons),
        reply: this.privateReply({ channel: chat.id, topic, replyTo: Number(occurrence), signal }),
      };
    };
  }
  async start(): Promise<void> {
    const signal = this.#chat.start();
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
            this.#chat.stopped ||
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
          const inTopic = thread !== null && thread.startsWith("topic-");
          if (inTopic && kind === "shared" && !chat.is_forum) return;
          const topic = inTopic ? positiveMessageId(thread.slice(6)) : undefined;
          const reply = positiveMessageId(inTopic ? occurrence : (thread ?? occurrence));
          if (!reply || (inTopic && !topic)) return;
          return async (bytes, filename) => {
            const sent = await this.client.api.sendDocument(
              chat.id,
              new InputFile(Buffer.from(bytes), filename),
              replyOptions(reply, topic),
            );
            confirmedMessageId(chat.id, sent);
            if (
              !sent.document?.file_id ||
              (inTopic &&
                (sent.message_thread_id !== topic ||
                  sent.reply_to_message?.message_id !== reply ||
                  sent.reply_to_message.chat.id !== chat.id))
            )
              throw Error("Unconfirmed Telegram document");
          };
        },
        deliverSharedFailure: async (channel, thread, occurrence, text, topic) => {
          if (topic === "telegram-topic") {
            await this.#postTopicNotice(channel, Number(thread), Number(occurrence), text);
            return;
          }
          const sent = await this.client.api
            .sendMessage(channel, text, replyOptions(Number(thread ?? occurrence)))
            .catch(telegramNoticeFailure);
          confirmedMessageId(Number(channel), sent);
        },
        locate: this.privateRoute(signal),
      });
    this.botUsername = me.username ?? null;
    this.startupTime = Date.now();

    await this.client.api.setMyCommands(telegramCommandMenu());
    if (this.#chat.stopped) return;

    this.setupEventHandlers();

    this.client.start().catch((err: unknown) => {
      if (this.#chat.stopped) return;
      this.onPollingFailure(err instanceof Error ? err : new Error(String(err)));
    });

    log.logConnected("Telegram");
    log.logInfo(`Telegram bot started as @${this.botUsername ?? this.botUserId}`);
  }

  private async editPrivatePreview(
    channel: number,
    topic: number | undefined,
    message: string,
    text: string,
    buttons?: readonly string[],
  ) {
    if (this.#chat.stopped) throw Error("Telegram stopped");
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
        ...withKeyboard(keyboard),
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
  stop() {
    return this.#chat.stop(() => this.client.stop());
  }

  async postMessage(channel: string, text: string): Promise<string> {
    return String(await this.postMessageRaw(parseInt(channel), text));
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
          { markdown: text },
          ...withKeyboard(keyboard),
        );
      } catch (err) {
        if (!errorMessage(err).includes("message is not modified")) throw err;
      }
    });
  }

  conversationKindOf(conversationId: string): ConversationKind {
    return conversationId.startsWith("-") ? "shared" : "direct";
  }

  async #submitDirect(
    mc: MessageContext,
    receipt: Pick<NativeDelivery, "hasAttachments" | "materialize">,
  ): Promise<boolean> {
    if (!this.#capture || !mc.fields.direct) return false;
    const { signal } = this.#chat;
    const { msg, fields } = mc;
    const { channel: chatId, user, ts, thread } = fields;
    if (!this.botUserId || !fromNativeHuman(msg)) return true;
    if (isOrdinaryControl(fields.text)) return false;
    const { message_id: replyTo, is_topic_message, message_thread_id } = structuredClone(msg);
    const topic = is_topic_message ? message_thread_id : undefined;
    await this.#capture(
      this.#chat.direct(this.botUserId, { channel: chatId, user, peer: chatId, occurrence: ts }),
      {
        text: fields.text,
        thread: topic !== undefined ? `topic-${topic}` : (thread ?? null),
        hasAttachments: receipt.hasAttachments,
        materialize: receipt.materialize,
        replyWithButton: async (text, button) => {
          signal.throwIfAborted();
          const posted = await this.client.api.sendMessage(chatId, text, {
            ...replyOptions(replyTo, topic),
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
        reply: this.privateReply({ channel: chatId, topic, replyTo, signal }),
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

  async #postNotice(channel: string, text: string, thread?: string) {
    const topic = thread?.startsWith("topic-");
    const id = thread && positiveMessageId(topic ? thread.slice(6) : thread);
    if (thread && !id) throw new Error("Invalid Telegram notice destination");
    const target = id ? (topic ? { topic: id } : { replyToMessageId: id }) : undefined;
    let first: number | undefined;
    for (const part of telegramNoticeParts(text)) {
      const posted = await this.#sendRich(Number(channel), part, undefined, target);
      first ??= posted;
    }
    return first === undefined ? undefined : String(first);
  }

  async #postTopicNotice(channel: string, topic: number, occurrence: number, text: string) {
    if (!validId(topic)) throw new Error("Missing Telegram topic");
    const sent = await this.client.api
      .sendMessage(channel, text, replyOptions(occurrence, topic))
      .catch(telegramNoticeFailure);
    return String(confirmedMessageId(Number(channel), sent));
  }

  async postMessageRaw(
    chatId: number,
    text: string,
    keyboard?: InlineKeyboardMarkup,
  ): Promise<number> {
    return this.#sendRich(chatId, text, keyboard);
  }

  async postReply(
    chatId: number,
    replyToMessageId: number,
    text: string,
    keyboard?: InlineKeyboardMarkup,
    topic?: number,
  ): Promise<number> {
    return this.#sendRich(chatId, text, keyboard, { replyToMessageId, topic });
  }

  #sendRich(
    chatId: number,
    markdown: string,
    keyboard?: InlineKeyboardMarkup,
    reply?: { replyToMessageId?: number; topic?: number },
  ) {
    return telegramRetry(async () => {
      const destination = reply
        ? [
            {
              ...(reply.replyToMessageId === undefined
                ? topicOptions(reply.topic)
                : replyOptions(reply.replyToMessageId, reply.topic)),
              ...(keyboard ? { reply_markup: keyboard } : {}),
            },
          ]
        : withKeyboard(keyboard);
      const sent = await this.client.api.sendRichMessage(chatId, { markdown }, ...destination);
      if (reply?.topic !== undefined && sent.message_thread_id !== reply.topic)
        throw Error("Unconfirmed Telegram topic reply");
      return confirmedMessageId(chatId, sent);
    });
  }

  async deleteMessageRaw(chatId: number, messageId: number): Promise<void> {
    await this.client.api.deleteMessage(chatId, messageId);
  }

  async sendTyping(chatId: number, topic?: number): Promise<void> {
    await this.client.api.sendChatAction(chatId, "typing", topicOptions(topic));
  }

  async uploadFile(
    channel: string,
    filePath: string,
    title?: string,
    topic?: number,
  ): Promise<void> {
    return telegramRetry(async () => {
      const fileName = title ?? basename(filePath);
      await this.client.api.sendDocument(
        parseInt(channel),
        new InputFile(filePath, fileName),
        topicOptions(topic),
      );
    });
  }

  #recordMessage(mc: MessageContext) {
    const { fields, msg, nativeId } = mc;
    if (!nativeId || !msg.from || (fields.direct && !fromNativeHuman(msg))) return false;
    const items = this.#fileItems(msg);
    let receive: (() => Promise<SavedAttachments>) | undefined;
    const { text } = fields;
    const confirm = this.#chat.record({
      ...fields,
      attachments: {
        items,
        bind: (read) => {
          receive = read;
        },
      },
      nativeId,
      date: new Date(msg.date * 1000).toISOString(),
      text: /^[!/]computer(?:\s|$)/i.test(text) ? "[retired command]" : text,
      files: Object.freeze(items.map((item) => item.name)),
    });
    if (!confirm) return false;
    return {
      confirm,
      hasAttachments: items.length > 0,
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

    const { photo, document, message_id } = message;
    const largest = photo?.[photo.length - 1];
    if (largest) items.push(this.telegramFileItem(largest.file_id, `photo_${message_id}.jpg`));
    if (document)
      items.push(
        this.telegramFileItem(document.file_id, document.file_name ?? `document_${message_id}`),
      );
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
    if (!validId(msg.message_id) || (this.#chat.publicReceipt && !nativeId)) return null;
    if (msg.date * 1000 < this.startupTime) return null;
    if (msg.from?.is_bot) return null;
    if (msg.is_topic_message && !validId(msg.message_thread_id)) return null;

    const content = msg.text ?? msg.caption ?? "";
    if (!content && !msg.document && !msg.photo) return null;
    const raw = content.trim();
    const username = this.botUsername?.toLowerCase();
    const text = raw
      .replace(/(^\/[\w-]+|(?<!\w))@(\w+)/g, (match, prefix, name) =>
        name.toLowerCase() === username ? prefix : match,
      )
      .trim();

    const channel = String(msg.chat.id);
    const chatType = msg.chat.type;
    const direct = chatType === "private";
    const user = String(msg.from?.id ?? "unknown");
    const userName = msg.from?.username ?? msg.from?.first_name ?? user;
    const ts = String(msg.message_id);
    const replyToId = msg.reply_to_message?.message_id;
    const thread = replyToId ? String(replyToId) : undefined;
    const sessionKey = resolveChatSessionKey({
      conversationId: channel,
      conversationKind: direct ? "direct" : "shared",
      threadTs:
        msg.is_topic_message && msg.message_thread_id ? `topic-${msg.message_thread_id}` : thread,
    });
    return {
      nativeId,
      msg,
      chatType,
      addressed: direct || text !== raw,
      fields: { channel, direct, ts, thread, sessionKey, user, userName, text },
    };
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
      !validId(msg.message_id)
    )
      return;
    const { signal } = this.#chat;
    const topic = msg.is_topic_message ? msg.message_thread_id : undefined;
    if (msg.is_topic_message && !validId(topic)) return;
    const channel = String(msg.chat.id),
      message = String(msg.message_id);
    await this.#capture(
      this.#chat.direct(this.botUserId, {
        channel,
        user: String(query.from.id),
        peer: channel,
        occurrence: `callback:${query.id}`,
        tap: { ...button, message },
      }),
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

  #messageDelivery({ event, confirm, topic, messageId }: MessageDelivery) {
    const responder = createTelegramResponder(event, this, confirm, topic);
    const replyToTopic =
      topic === undefined
        ? undefined
        : (notice: string) =>
            this.#postTopicNotice(event.address.conversationId, topic, messageId, notice);
    if (replyToTopic)
      responder.postNotice = async (notice) => {
        await replyToTopic(notice);
      };
    return { responder, replyToTopic };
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
    if (!nativeId || isRetiredNewCommand(tapped.text)) return;
    const channel = String(tappedMessage.chat.id);
    const direct = tappedMessage.chat.type === "private";
    const user = String(query.from.id);
    const userName = query.from.username ?? query.from.first_name;
    const ts = `${TELEGRAM_TAP_TS_PREFIX}${query.id}`;
    const topic = tappedMessage.is_topic_message ? tappedMessage.message_thread_id : undefined;
    if (tappedMessage.is_topic_message && !validId(topic)) return;
    const parentMessageId = String(tappedMessage.message_id);
    const thread = direct && topic === undefined ? undefined : parentMessageId;
    const original =
      "reply_to_message" in tappedMessage ? tappedMessage.reply_to_message?.message_id : undefined;
    const nativeThread = original === undefined ? thread : String(original);
    if (topic !== undefined) {
      const rootButton = direct && tapped.sessionSuffix === undefined;
      if (!rootButton && tapped.sessionSuffix !== `topic-${topic}`) return;
    } else if (
      this.#chat.publicReceipt &&
      tapped.sessionSuffix &&
      tapped.sessionSuffix !== nativeThread
    )
      return;
    const sessionKey = tapped.sessionSuffix
      ? makeThreadSessionKey(channel, tapped.sessionSuffix)
      : channel;
    const fields = { channel, direct, ts, thread, sessionKey, user, userName, text: tapped.text };
    const confirm = this.#chat.record({
      ...fields,
      nativeId,
      date: new Date().toISOString(),
      files: [],
    });
    if (!confirm) return;
    const event = telegramEvent("message", fields);
    const { responder, replyToTopic } = this.#messageDelivery({
      event,
      confirm,
      topic,
      messageId: tappedMessage.message_id,
    });
    await this.#chat.enqueue({
      eventBase: event,
      addressed: true,
      replyToParentMessage: replyToTopic,
      commitPublic: this.#chat.publicReceipt?.({
        ...publicEventFields(event, nativeId),
        thread: topic === undefined ? nativeThread : tapped.sessionSuffix,
        telegramTopic: topic,
        parentMessageId,
        materialize: async () => [],
        responder,
        bot: this,
      }),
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
    const { fields } = mc;
    const event = { ...telegramEvent("command", fields), attachments: [] };
    const topic = mc.msg.is_topic_message ? mc.msg.message_thread_id : undefined;
    const responder = createTelegramResponder(event, this, confirm, topic);
    const commit = this.#chat.publicReceipt?.({
      ...publicEventFields(event, mc.nativeId),
      telegramTopic: topic,
      nativeHumanInput: true,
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
      const peer = await this.client.api.getChat?.(mc.fields.user);
      if (peer?.type === "private" && String(peer.id) === mc.fields.user) {
        await this.client.api.sendMessage(
          peer.id,
          "Account setup is private. Send /login <service> here in this DM.",
        );
        return;
      }
    } catch {
      log.logWarning("Telegram private login guidance could not be delivered");
    }
    await this.client.api.sendMessage(
      mc.msg.chat.id,
      "Run /login in your DM with me.",
      replyOptions(mc.msg.message_id),
    );
  }

  private setupEventHandlers(): void {
    this.client.on("callback_query:data", (ctx) =>
      this.#chat.run(async () => {
        if (ctx.callbackQuery)
          await this.#handleCallbackQuery(ctx.callbackQuery, ctx.update?.update_id);
      }),
    );

    for (const entry of COMMAND_MANIFEST) {
      if (entry.telegramCommand && !entry.magicWord)
        this.client.command(entry.name, this.#receive("command"));
    }
    this.client.on("message", this.#receive("message"));
  }

  #receive(type: TelegramEvent["type"]): TelegramUpdateHandler {
    return (ctx) =>
      this.#chat.run(async () => {
        if (!ctx.message) return;
        const mc = this.extractMessageContext(ctx.message, ctx.update?.update_id);
        if (!mc || (type === "command" && !fromNativeHuman(mc.msg))) return;
        const { fields, msg, nativeId, addressed } = mc;
        if (type === "message") {
          const { text } = fields;
          if (isRetiredNewCommand(text)) return;
          if (enrollmentCommandOf(text)) {
            if (!fields.direct) return this.#guideGroupLogin(mc);
            if (!this.#capture) return;
          }
        }
        const receipt = this.#recordMessage(mc);
        if (!receipt || (await this.#submitDirect(mc, receipt))) return;
        if (type === "command") {
          await this.#dispatchCommand(mc, receipt.confirm);
          return;
        }
        const event = telegramEvent(type, fields);
        const topic = msg.is_topic_message ? msg.message_thread_id : undefined;
        const { responder, replyToTopic } = this.#messageDelivery({
          event,
          confirm: receipt.confirm,
          topic,
          messageId: msg.message_id,
        });
        await this.#chat.enqueue({
          replyToParentMessage: replyToTopic,
          eventBase: event,
          addressed,
          commitPublic: this.#chat.publicReceipt?.({
            ...publicEventFields(event, nativeId),
            telegramTopic: topic,
            hasAttachments: receipt.hasAttachments,
            nativeHumanInput: fromNativeHuman(msg) ? true : undefined,
            materialize: receipt.materialize,
            responder,
            bot: this,
          }),
        });
      });
  }
}
