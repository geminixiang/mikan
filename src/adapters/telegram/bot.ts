import type { EdgeFacts, VerifiedInteraction } from "../../identity/types.js";
import { VerifiedIngress } from "../verified-ingress.js";
import type { IngressAdmission } from "../types.js";
import type { ConversationLogMessage, RunAnswer } from "../../office/types.js";
import { appendBotResponseLog, appendOfficeLog } from "../../office/log.js";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { Bot as GrammyMessagingBot, InputFile } from "grammy";
import type { CallbackQuery, InlineKeyboardMarkup, Message } from "grammy/types";
import type {
  ConversationEvent,
  MessagingEventHandler,
  MessagingInfo,
  MessagingBot,
} from "../../runtime/types.js";
import type { ConversationKind } from "../../office/types.js";
import type { TelegramClient, TelegramEvent, TelegramMessagingBotOptions } from "./types.js";
import * as log from "../../log.js";
import {
  makeThreadSessionKey,
  resolveChatSessionKey,
  withScheduledEventSession,
} from "../../sessions/session-key.js";
import {
  MessagingQueueMap,
  MessagingIntakeTracker,
  downloadUrlToFile,
  withRetry,
  saveIncomingAttachments,
  shortNameToUnicodeEmoji,
} from "../shared.js";
import type { IncomingAttachment } from "../types.js";
import { COMMAND_MANIFEST, telegramCommandMenu } from "../commands/manifest.js";
import { processMessageIntake } from "../intake.js";
import { createTelegramAdapters } from "./context.js";
import {
  tappedKeyboard,
  tappedSuggestedReplyOf,
  TELEGRAM_TAP_TS_PREFIX,
} from "./suggested-replies.js";
import { createOfficeAddress } from "../../office/index.js";
import { createConversationEvent } from "../../runtime/conversation-input.js";
import type { Workspace } from "../../office/types.js";
import { errorMessage } from "../../unknown-values.js";

function telegramIsRateLimited(err: Error): boolean {
  return (err as { error_code?: number }).error_code === 429;
}

const telegramRetry = <T>(fn: () => Promise<T>): Promise<T> =>
  withRetry(fn, { isRateLimited: telegramIsRateLimited });

interface MessageContext {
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
  private readonly ingress: VerifiedIngress;
  private workspace: Workspace;
  private botUserId: string | null = null;
  private botUsername: string | null = null;
  private stopped = false;
  private readonly queues = new MessagingQueueMap("Telegram");
  private intake = new MessagingIntakeTracker("Telegram");
  private startupTime: number = 0;
  private readonly onPollingFailure: (error: Error) => void;

  constructor(handler: MessagingEventHandler, options: TelegramMessagingBotOptions) {
    this.handler = handler;
    this.botToken = options.token;
    this.ingress = new VerifiedIngress(options.identity);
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

  admissionOf(event: object): IngressAdmission | undefined {
    return this.ingress.admissionOf(event);
  }

  verifiedFacts(handle: VerifiedInteraction): EdgeFacts | undefined {
    return this.ingress.facts(handle);
  }

  private admitOccurrence(event: TelegramEvent, mc: MessageContext): void {
    const installation = this.botToken.split(":")[0];
    if (!installation) return;
    this.ingress.admit(event, {
      office: createOfficeAddress("telegram", mc.chatId),
      installation,
      user: mc.userId,
      peer: mc.chatType === "private" ? mc.chatId : null,
      kind: mc.conversationKind,
      occurrence: mc.msgId,
      origin: "own_message",
    });
  }

  enqueueEvent(scheduled: ConversationEvent): boolean {
    if (this.stopped) return false;
    const event = withScheduledEventSession(scheduled);
    return this.queues.get(event.address.conversationId).offerEvent(event, () => {
      const context = createTelegramAdapters(event as TelegramEvent, this);
      return this.handler.handleEvent(event, this, context);
    });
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

  logToFile(channel: string, entry: ConversationLogMessage): void {
    appendOfficeLog(this.workspace.office(createOfficeAddress("telegram", channel)), entry);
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
  ): Promise<{ name: string; localPath: string }[]> {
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

    const office = this.workspace.office(createOfficeAddress("telegram", chatId));
    const { saved, failed } = await saveIncomingAttachments(office, items);
    for (const failure of failed) {
      log.logWarning(`Failed to process Telegram file`, `${failure.name}: ${failure.error}`);
    }
    return saved.map((item) => ({ name: item.original, localPath: item.localPath }));
  }

  private telegramFileItem(fileId: string, name: string): IncomingAttachment {
    return {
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

  private extractMessageContext(msg: Message): MessageContext | null {
    if (!msg) return null;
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

  private async handleCallbackQuery(query: CallbackQuery): Promise<void> {
    await this.client.api.answerCallbackQuery(query.id);
    const tapped = tappedSuggestedReplyOf(query);
    const tappedMessage = query.message;
    if (!tapped || !tappedMessage) return;

    const chatId = String(tappedMessage.chat.id);
    const conversationKind = tappedMessage.chat.type === "private" ? "direct" : "shared";
    const userId = String(query.from.id);
    const userName = query.from.username ?? query.from.first_name;
    const ts = `${TELEGRAM_TAP_TS_PREFIX}${query.id}`;
    const threadTs = conversationKind === "shared" ? String(tappedMessage.message_id) : undefined;
    const sessionKey = tapped.sessionSuffix
      ? makeThreadSessionKey(chatId, tapped.sessionSuffix)
      : chatId;

    const eventBase = createConversationEvent({
      platform: "telegram",
      type: "message",
      conversationId: chatId,
      conversationKind,
      ts,
      thread_ts: threadTs,
      sessionKey,
      user: userId,
      userName,
      text: tapped.text,
    }) as TelegramEvent;

    await processMessageIntake({
      eventBase,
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
      log: (entry) => this.logToFile(chatId, entry),
      processAttachments: async () => [],
      queueKey: sessionKey,
      enqueue: (queueKey, work) => this.queues.get(queueKey).admit(work),
      handler: this.handler,
      bot: this,
      createContext: (event) => createTelegramAdapters(event, this),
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

  private setupEventHandlers(): void {
    this.client.on("callback_query:data", (ctx) =>
      this.intake.run(async () => {
        if (ctx.callbackQuery) await this.handleCallbackQuery(ctx.callbackQuery);
      }),
    );

    for (const entry of COMMAND_MANIFEST) {
      if (!entry.telegramCommand || entry.magicWord) continue;
      this.client.command(entry.name, (ctx) =>
        this.intake.run(async () => {
          const mc = ctx.message ? this.extractMessageContext(ctx.message) : null;
          if (!mc) return;
          const commandText = this.cleanText(mc.text);
          const event = createConversationEvent({
            platform: "telegram",
            type: "command",
            conversationId: mc.chatId,
            conversationKind: mc.conversationKind,
            ts: mc.msgId,
            thread_ts: mc.threadTs,
            sessionKey: mc.sessionKey,
            user: mc.userId,
            userName: mc.userName,
            text: commandText,
            attachments: [],
          }) as TelegramEvent;
          this.admitOccurrence(event, mc);
          this.logToFile(mc.chatId, {
            date: new Date(mc.msg.date * 1000).toISOString(),
            ts: mc.msgId,
            threadTs: mc.conversationKind === "shared" && mc.threadTs ? mc.threadTs : undefined,
            user: mc.userId,
            userName: mc.userName,
            text: commandText,
            attachments: [],
            isMessagingBot: false,
          });
          await this.handler.handleEvent(event, this, createTelegramAdapters(event, this));
        }),
      );
    }

    this.client.on("message", (ctx) =>
      this.intake.run(async () => {
        const mc = ctx.message ? this.extractMessageContext(ctx.message) : null;
        if (!mc) return;

        const cleanedText = this.cleanText(mc.text);
        const addressedToMessagingBot = this.isAddressedToMessagingBot(mc.text, mc.chatType);
        const addressed = mc.chatType === "private" || addressedToMessagingBot;

        const eventBase = createConversationEvent({
          platform: "telegram",
          type: "message",
          conversationId: mc.chatId,
          conversationKind: mc.conversationKind,
          ts: mc.msgId,
          thread_ts: mc.threadTs,
          sessionKey: mc.sessionKey,
          user: mc.userId,
          userName: mc.userName,
          text: cleanedText,
        }) as TelegramEvent;
        this.admitOccurrence(eventBase, mc);

        await processMessageIntake({
          eventBase,
          carryAdmission: (from, to) => this.ingress.carry(from, to),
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
          log: (entry) => this.logToFile(mc.chatId, entry),
          processAttachments: () => this.processAttachments(mc.chatId, mc.msg),
          queueKey: mc.sessionKey,
          enqueue: (queueKey, work) => this.queues.get(queueKey).admit(work),
          handler: this.handler,
          bot: this,
          createContext: (event) => createTelegramAdapters(event, this),
        });
      }),
    );
  }
}
