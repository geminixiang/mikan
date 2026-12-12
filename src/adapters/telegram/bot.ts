import { connectPublicListener } from "../public-occurrence.js";
import { OWNER_BUTTON_PREFIX, nativeOwnerButton, nativeButtonValue } from "../owner-button.js";
import { connectNativeReceipts } from "../native-receipts.js";
import type { RunAnswer } from "../../office/types.js";
import { appendBotResponseLog } from "../../office/log.js";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { Bot as GrammyMessagingBot, InputFile } from "grammy";
import type { CallbackQuery, InlineKeyboardMarkup, Message } from "grammy/types";
import type { MessagingEventHandler, MessagingInfo, MessagingBot } from "../../runtime/types.js";
import type { ConversationKind } from "../../office/types.js";
import type {
  TelegramClient,
  TelegramEvent,
  TelegramMessagingBotOptions,
  TelegramIntakeMessage,
} from "./types.js";
import * as log from "../../log.js";
import { makeThreadSessionKey, resolveChatSessionKey } from "../../sessions/session-key.js";
import {
  MessagingQueueMap,
  MessagingIntakeTracker,
  downloadUrlToFile,
  withRetry,
  shortNameToUnicodeEmoji,
} from "../shared.js";
import type { IncomingAttachment } from "../../office/types.js";
import { COMMAND_MANIFEST, telegramCommandMenu, isOrdinaryControl } from "../commands/manifest.js";
import { processMessageIntake } from "../intake.js";
import { createTelegramResponder } from "./context.js";
import {
  tappedKeyboard,
  tappedSuggestedReplyOf,
  TELEGRAM_TAP_TS_PREFIX,
} from "./suggested-replies.js";
import { createOfficeAddress } from "../../office/index.js";
import type { Workspace } from "../../office/types.js";
import { errorMessage } from "../../unknown-values.js";

function telegramIsRateLimited(err: Error): boolean {
  return (err as { error_code?: number }).error_code === 429;
}

const telegramRetry = <T>(fn: () => Promise<T>): Promise<T> =>
  withRetry(fn, { isRateLimited: telegramIsRateLimited });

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
  private handler: MessagingEventHandler;
  private botToken: string;
  readonly #connect: TelegramMessagingBotOptions["connectLive"];
  #capture: Awaited<ReturnType<typeof connectNativeReceipts>> | undefined;
  private workspace: Workspace;
  private botUserId: string | null = null;
  private botUsername: string | null = null;
  private stopped = false;
  private readonly queues = new MessagingQueueMap("Telegram");
  private intake = new MessagingIntakeTracker("Telegram");
  private startupTime: number = 0;
  private readonly onPollingFailure: (error: Error) => void;

  readonly #receipts = new WeakMap<object, TelegramIntakeMessage>();
  readonly #append:
    | ReturnType<NonNullable<TelegramMessagingBotOptions["installIntake"]>>
    | undefined;
  readonly #publicReceipt: ReturnType<typeof connectPublicListener> | undefined;
  constructor(handler: MessagingEventHandler, options: TelegramMessagingBotOptions) {
    options.installNoticeTarget?.(
      this.queues.noticeTarget({
        platform: "telegram",
        closed: () => this.stopped,
        kind: this.conversationKindOf.bind(this),
        post: this.postMessage.bind(this),
        postInThread: (channel, thread, text) =>
          this.postReply(Number(channel), Number(thread), text),
      }),
    );
    this.#publicReceipt = options.connectPublic
      ? connectPublicListener("telegram", options.connectPublic, () => this.botUserId)
      : undefined;
    this.#append = options.installIntake?.((actual) =>
      this.stopped ? undefined : this.#receipts.get(actual),
    );
    this.handler = handler;
    this.botToken = options.token;
    this.#connect = options.connectLive;
    this.workspace = options.workspace;
    this.client = options.client ?? new GrammyMessagingBot(options.token);
    this.onPollingFailure =
      options.onPollingFailure ??
      ((error) => log.logWarning("Telegram polling error", error.message));
    this.client.catch((err) => {
      log.logWarning("Telegram error", errorMessage(err));
    });
  }

  async start(): Promise<void> {
    this.stopped = false;
    const me = await this.client.api.getMe();
    this.botUserId = String(me.id);
    if (this.#connect)
      this.#capture = await connectNativeReceipts(this.#connect, {
        platform: "telegram",
        installation: this.botUserId,
        locate: async (channel, _thread, occurrence) => {
          const chat = await this.client.api.getChat?.(channel);
          if (chat?.type !== "private" || String(chat.id) !== channel) return undefined;
          return {
            peer: String(chat.id),
            reply: async (text, confirm) => {
              const sent = await this.client.api.sendMessage(chat.id, text, {
                reply_parameters: { message_id: Number(occurrence) },
              });
              if (
                sent?.chat &&
                String(sent.chat.id) === String(chat.id) &&
                Number.isSafeInteger(sent.message_id)
              )
                confirm?.({ channel: String(sent.chat.id), message: String(sent.message_id) });
            },
          };
        },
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

  async stop(): Promise<void> {
    this.stopped = true;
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

  async #submitDirect(mc: MessageContext): Promise<boolean> {
    if (!this.#capture || mc.chatType !== "private") return false;
    const { msg, chatId, msgId, userId, threadTs } = mc;
    if (!this.botUserId || !fromNativeHuman(msg)) return true;
    if (isOrdinaryControl(this.cleanText(mc.text))) return false;
    const copy = structuredClone(msg);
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
        thread: threadTs ?? null,
        materialize: () => this.processAttachments(chatId, copy),
        replyWithButton: async (text, button) => {
          const posted = await this.client.api.sendMessage(chatId, text, {
            reply_parameters: { message_id: copy.message_id },
            reply_markup: {
              inline_keyboard: [
                [{ text: button.actionId, callback_data: nativeButtonValue(button) }],
              ],
            },
          });
          if (
            String(posted.chat.id) !== chatId ||
            !Number.isSafeInteger(posted.message_id) ||
            posted.message_id <= 0
          )
            throw new Error("Telegram did not confirm the owner button");
          return { channel: String(posted.chat.id), message: String(posted.message_id) };
        },
        reply: async (text, confirm) => {
          const sent = await this.client.api.sendMessage(chatId, text, {
            reply_parameters: { message_id: copy.message_id },
          });
          if (
            sent?.chat &&
            String(sent.chat.id) === String(chatId) &&
            Number.isSafeInteger(sent.message_id)
          )
            confirm?.({ channel: String(sent.chat.id), message: String(sent.message_id) });
        },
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
      return result.message_id;
    });
  }

  async postPlainMessage(chatId: number, text: string): Promise<void> {
    return telegramRetry(async () => {
      await this.client.api.sendMessage(chatId, text);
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
      return result.message_id;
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
      const fileContent = readFileSync(filePath);
      await this.client.api.sendDocument(parseInt(channel), new InputFile(fileContent, fileName));
    });
  }

  #record(entry: Omit<TelegramIntakeMessage, "installation">) {
    if (!this.#append || !this.botUserId || !entry.nativeId) return false;
    const actual = Object.freeze({});
    this.#receipts.set(actual, Object.freeze({ ...entry, installation: this.botUserId }));
    try {
      return this.#append(actual);
    } finally {
      this.#receipts.delete(actual);
    }
  }

  #recordMessage(mc: MessageContext) {
    if (!mc.nativeId || !mc.msg.from || (mc.chatType === "private" && !fromNativeHuman(mc.msg)))
      return false;
    return this.#record({
      nativeId: mc.nativeId,
      channel: mc.chatId,
      direct: mc.chatType === "private",
      ts: mc.msgId,
      date: new Date(mc.msg.date * 1000).toISOString(),
      thread: mc.threadTs,
      user: mc.userId,
      userName: mc.userName,
      text: this.cleanText(mc.text),
      files: Object.freeze(this.#fileItems(mc.msg).map((item) => item.name)),
    });
  }

  logBotResponse(
    channel: string,
    text: string,
    ts: string,
    threadTs?: string,
    { answer }: { answer?: RunAnswer } = {},
  ): void {
    appendBotResponseLog(this.workspace.office(createOfficeAddress("telegram", channel)), {
      text,
      ts,
      threadTs,
      answer,
    });
  }

  async processAttachments(
    chatId: string,
    message: Message,
  ): Promise<{ name: string; workspaceFile: string }[]> {
    const items = this.#fileItems(message);
    const office = this.workspace.office(createOfficeAddress("telegram", chatId));
    const { saved, failed } = await office.receiveFiles(items);
    for (const failure of failed)
      log.logWarning("Failed to process Telegram file", `${failure.name}: ${failure.error}`);
    return saved;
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

  async #captureOwnerTap(query: CallbackQuery) {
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
        thread: null,
        materialize: async () => [],
        reply: async (text, confirm) => {
          const sent = await this.client.api.sendMessage(channel, text, {
            reply_parameters: { message_id: msg.message_id },
          });
          if (
            sent?.chat &&
            String(sent.chat.id) === String(channel) &&
            Number.isSafeInteger(sent.message_id)
          )
            confirm?.({ channel: String(sent.chat.id), message: String(sent.message_id) });
        },
      },
    );
  }
  async #handleCallbackQuery(query: CallbackQuery, update: number | undefined): Promise<void> {
    await this.client.api.answerCallbackQuery(query.id);
    if (query.data?.startsWith(OWNER_BUTTON_PREFIX)) return this.#captureOwnerTap(query);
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

    if (
      !this.#record({
        nativeId,
        channel: chatId,
        direct: conversationKind === "direct",
        ts,
        date: new Date().toISOString(),
        thread: threadTs,
        user: userId,
        userName,
        text: tapped.text,
        files: [],
      })
    )
      return;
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
        responder: createTelegramResponder(eventBase, this),
        bot: this,
      }),
      addressed: true,
      magicWord: { addressed: true, scopeFallback: "always" },
      busyPolicy: "reject",
      logEntryBase: {
        date: new Date().toISOString(),
        ts,
        threadTs,
        user: userId,
        userName,
        text: tapped.text,
        isMessagingBot: false,
      },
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

  async #dispatchCommand(mc: MessageContext) {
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
    const responder = createTelegramResponder(event, this);
    const commit = this.#publicReceipt?.({
      conversation: mc.chatId,
      thread: mc.threadTs,
      kind: mc.conversationKind,
      type: "command",
      occurrence: mc.msgId,
      nativeId: mc.nativeId,
      actor: mc.userId,
      actorName: mc.userName,
      text: commandText,
      materialize: async () => [],
      responder,
      bot: this,
    });
    if (commit) await commit();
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
          if (
            !mc ||
            !fromNativeHuman(mc.msg) ||
            !this.#recordMessage(mc) ||
            (await this.#submitDirect(mc))
          )
            return;
          await this.#dispatchCommand(mc);
        }),
      );
    }

    this.client.on("message", (ctx) =>
      this.intake.run(async () => {
        const mc = ctx.message
          ? this.extractMessageContext(ctx.message, ctx.update?.update_id)
          : null;
        if (!mc || !this.#recordMessage(mc) || (await this.#submitDirect(mc))) return;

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

        let files: ReturnType<typeof this.processAttachments> | undefined;
        const materialize = () => (files ??= this.processAttachments(mc.chatId, mc.msg));
        await processMessageIntake({
          eventBase,
          commitPublic: this.#publicReceipt?.({
            conversation: mc.chatId,
            thread: mc.threadTs,
            kind: mc.conversationKind,
            type: eventBase.type,
            occurrence: mc.msgId,
            nativeId: mc.nativeId,
            actor: mc.userId,
            actorName: mc.userName,
            text: cleanedText,
            materialize,
            responder: createTelegramResponder(eventBase, this),
            bot: this,
          }),
          addressed,
          magicWord: {
            addressed: addressedToMessagingBot || mc.chatType === "private",
            scopeFallback: "always",
          },
          busyPolicy: "reject",
          logEntryBase: {
            date: new Date(mc.msg.date * 1000).toISOString(),
            ts: mc.msgId,
            threadTs: mc.conversationKind === "shared" && mc.threadTs ? mc.threadTs : undefined,
            user: mc.userId,
            userName: mc.userName,
            text: cleanedText,
            isMessagingBot: false,
          },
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
