import { privateResponseParts, discordTypingRefreshMs, responseParts } from "../response-parts.js";
import { createChatIntake } from "../chat-intake.js";
import { publicEventFields } from "../public-occurrence.js";
import { nativeOwnerButton, nativeButtonValue } from "../owner-button.js";
import { connectNativeReceipts, nativeDisplay } from "../native-receipts.js";
import type { ConversationKind } from "../../office/types.js";
import {
  ApplicationCommandOptionType,
  ButtonStyle,
  ChannelType,
  Client,
  ComponentType,
  Events,
  GatewayIntentBits,
  Partials,
  RateLimitError,
  type TextChannel,
  type DMChannel,
  type NewsChannel,
  type Message,
  type ThreadChannel,
} from "discord.js";
import { basename } from "node:path";

import type {
  MessagingEventHandler,
  ConversationResponder,
  MessagingBot,
  MessagingInfo,
} from "../../runtime/types.js";
import { discordTextPayload } from "./components.js";
import type {
  DiscordAttachmentSource,
  DiscordClient,
  DiscordButtonInteraction,
  DiscordCommandInteraction,
  DiscordEvent,
  DiscordIncomingInteraction,
  DiscordIncomingMessage,
  DiscordMessagingBotOptions,
  DiscordReceiptOffice,
} from "./types.js";
import * as log from "../../log.js";
import { createOfficeAddress } from "../../office/index.js";
import { resolveChatSessionKey } from "../../sessions/session-key.js";
import { formatNothingRunning } from "../messages.js";
import { downloadUrlToFile, shortNameToUnicodeEmoji, splitText, withRetry } from "../shared.js";
import type { NativeRecovery, NativeDelivery } from "../types.js";
import type { IncomingAttachment } from "../../office/types.js";
import { enrollmentCommandOf } from "../enrollment-commands.js";
import {
  COMMAND_MANIFEST,
  isPersonalCommand,
  isOrdinaryControl,
  isRetiredNewCommand,
} from "../commands/manifest.js";
import { stopTargetWithFallback } from "../intake.js";
import { createDiscordResponder, DiscordLookupFailed, discordNoticeFailure } from "./context.js";
import { connectReceiptOffice } from "./receipt-office.js";
import { errorMessage } from "../../unknown-values.js";

function lookupFailed(error: unknown): never {
  if (error instanceof RateLimitError) throw error;
  throw new DiscordLookupFailed("Discord destination unavailable");
}

const discordRetry = <T>(fn: () => Promise<T>): Promise<T> =>
  withRetry(fn, { isRateLimited: (error) => error instanceof RateLimitError });

interface PrivateReply {
  peer: string;
  signal: AbortSignal;
  confirm?: (ref: { channel: string; message: string }) => void;
}

function confirmedMessageId(channel: string, sent: Message) {
  if (sent.channelId !== channel || !sent.id) throw Error("Unconfirmed Discord reply");
  return sent.id;
}

interface DiscordConversation {
  conversationId: string;
  threadTs?: string;
}

function receiptRoute(
  source: DiscordIncomingMessage | DiscordCommandInteraction,
  context: DiscordConversation,
  direct: boolean,
) {
  return {
    nativeId: source.id,
    channel: context.conversationId,
    direct,
    peer: source.channel?.recipientId,
    ts: source.id,
    thread: context.threadTs,
  };
}

function ownHumanMessage(msg: DiscordIncomingMessage) {
  return msg.author.bot === false && !msg.webhookId && !msg.applicationId && !msg.system;
}

export class DiscordMessagingBot implements MessagingBot {
  private client: DiscordClient;
  private handler: MessagingEventHandler;
  readonly #claimInteraction: DiscordMessagingBotOptions["claimInteraction"];
  readonly #isDirectChannel: DiscordMessagingBotOptions["isDirectChannel"];
  readonly #connect: DiscordMessagingBotOptions["connectLive"];
  #capture: Awaited<ReturnType<typeof connectNativeReceipts>> | undefined;
  private token: string;
  readonly #office: ReturnType<typeof connectReceiptOffice>;
  private botUserId: string | null = null;
  readonly #chat;
  private startupTime: number = 0;
  private channels = new Map<string, { id: string; name: string }>();
  private users = new Map<string, { id: string; userName: string; displayName: string }>();

  constructor(handler: MessagingEventHandler, options: DiscordMessagingBotOptions) {
    const installed = () => this.botUserId;
    this.#chat = createChatIntake(
      {
        platform: "discord",
        bot: this,
        handler,
        installed,
        postReply: (channel, parent, text) => this.postReply(channel, parent, text),
      },
      options,
    );
    this.handler = handler;
    this.#connect = options.connectLive;
    this.#claimInteraction = options.claimInteraction;
    this.#isDirectChannel = options.isDirectChannel;
    this.token = options.token;
    this.#office = connectReceiptOffice(options.installOffice, installed);
    this.client =
      options.client ??
      new Client({
        rest: { retries: 0 },
        intents: [
          GatewayIntentBits.Guilds,
          GatewayIntentBits.GuildMessages,
          GatewayIntentBits.MessageContent,
          GatewayIntentBits.DirectMessages,
        ],
        partials: [Partials.Channel, Partials.Message],
      });
  }

  #fileRoute(installation: string): NonNullable<NativeRecovery["locateFile"]> {
    const current = () => !this.#chat.stopped && this.botUserId === installation;
    return async ({ office, peer, thread, occurrence, kind }) => {
      if (!current()) return;
      const parent = await this.client.channels.fetch(office, { force: true });
      if (!parent?.isSendable() || parent.id !== office) return;
      if (kind === "direct") {
        if (parent.type !== ChannelType.DM || parent.recipientId !== peer) return;
        const actor = await this.client.users.fetch(peer);
        if (actor.id !== peer || actor.bot !== false) return;
      } else if (parent.isDMBased() || parent.isThread()) return;
      const inThread = kind === "shared" && peer === "discord-thread";
      if (kind === "shared" && !inThread && peer !== (thread ? "discord-parent-message" : "shared"))
        return;
      const dest =
        inThread && thread ? await this.client.channels.fetch(thread, { force: true }) : parent;
      if (
        !dest?.isSendable() ||
        (inThread && (!dest.isThread() || dest.parentId !== office || dest.id !== thread))
      )
        return;
      if (!current() || (thread && !inThread && !/^\d+$/.test(thread))) return;
      const reference = inThread ? undefined : (thread ?? occurrence);
      return async (bytes, filename) => {
        const sent = await dest.send({
          files: [{ attachment: Buffer.from(bytes), name: filename }],
          reply:
            reference && /^\d+$/.test(reference)
              ? { messageReference: reference, failIfNotExists: true }
              : undefined,
        });
        if (!sent.id || sent.channelId !== dest.id || !sent.attachments.size)
          throw Error("Unconfirmed Discord file");
      };
    };
  }

  #reply(
    channel: string,
    message: string,
    peer: string,
    signal: AbortSignal,
  ): NativeDelivery["reply"] {
    return async (text, confirm) => {
      await this.postReply(channel, message, text, { peer, signal, confirm });
    };
  }

  private privateRoute(signal: AbortSignal): NativeRecovery["locate"] {
    return async (channel, _thread, occurrence) => {
      const dm = await this.client.channels.fetch(channel);
      if (dm?.id !== channel || dm.type !== ChannelType.DM || !dm.recipientId) return undefined;
      const actor = await this.client.users.fetch(dm.recipientId);
      if (actor.id !== dm.recipientId || actor.bot !== false) return undefined;
      const matches = (target: Message) => target.id === occurrence && target.channelId === channel;
      return {
        peer: actor.id,
        postDiagnostic: async (text, _message, active) => {
          const target = await dm.messages.fetch(occurrence);
          for (const part of privateResponseParts("discord", text)) {
            if (signal.aborted || !active() || !matches(target)) return;
            await target.reply(discordTextPayload(part));
          }
        },
        signal: async (kind, active) => {
          if (this.#chat.stopped || !active()) return;
          if (kind === "typing") await dm.sendTyping();
          if (kind === "acknowledge") {
            const target = await dm.messages.fetch(occurrence);
            if (!this.#chat.stopped && active() && matches(target)) await target.react("🫡");
          }
        },
        editPreview: async (message, text) => {
          if (this.#chat.stopped) throw Error("Discord stopped");
          const edited = await dm.messages.edit(message, discordTextPayload(text));
          if (edited.id !== message || edited.channelId !== channel)
            throw Error("Unconfirmed Discord preview edit");
        },
        reply: this.#reply(channel, occurrence, actor.id, signal),
      };
    };
  }
  async start(): Promise<void> {
    const signal = this.#chat.start();
    await new Promise<void>((resolve, reject) => {
      this.client.once(Events.ClientReady, async (readyClient) => {
        if (this.#chat.stopped) {
          resolve();
          return;
        }
        this.botUserId = readyClient.user.id;
        try {
          if (this.#connect)
            this.#capture = await connectNativeReceipts(this.#connect, {
              retired: () => signal.aborted,
              typingRefreshMs: discordTypingRefreshMs,
              planFinalParts: (text) => privateResponseParts("discord", text),
              messagingInfo: () => nativeDisplay(this.getMessagingInfo()),
              platform: "discord",
              installation: this.botUserId,
              locateFile: this.#fileRoute(this.botUserId),
              deliverSharedFailure: async (channel, thread, occurrence, text) => {
                const send = thread
                  ? this.postInThread(channel, thread, text)
                  : this.postReply(channel, occurrence, text);
                await send.catch(discordNoticeFailure);
              },
              locate: this.privateRoute(signal),
            });
        } catch (error) {
          reject(error);
          return;
        }
        this.startupTime = Date.now();
        log.logConnected("Discord");
        log.logInfo(`Discord bot started as ${readyClient.user.tag}`);
        this.loadCachedGuildData();
        this.setupEventHandlers();
        try {
          await readyClient.application.commands.set(
            COMMAND_MANIFEST.filter((entry) => entry.discord).map(({ name, description, arg }) => {
              if (!arg) return { name, description };
              const type = ApplicationCommandOptionType.String as const;
              const option = {
                name: arg.name,
                description: arg.description,
                type,
                required: arg.required,
              };
              return { name, description, options: [option] };
            }),
          );
        } catch (err) {
          log.logWarning("Failed to register Discord slash commands", errorMessage(err));
        }
        resolve();
      });
      this.client.once(Events.Error, reject);
      this.client.login(this.token).catch(reject);
    });
  }

  stop() {
    return this.#chat.stop(() => this.client.destroy());
  }

  async postMessage(channel: string, text: string): Promise<string> {
    return discordRetry(async () => {
      const ch = await this.fetchTextChannel(channel);
      const msg = await ch.send(discordTextPayload(text));
      return confirmedMessageId(channel, msg);
    });
  }

  async updateMessage(channel: string, ts: string, text: string): Promise<void> {
    await this.updateMessageRaw(channel, ts, text);
  }

  async addReaction(channel: string, messageTs: string, emoji: string): Promise<void> {
    await discordRetry(async () => {
      const ch = await this.fetchTextChannel(channel);
      const msg = await ch.messages.fetch(messageTs);
      await msg.react(shortNameToUnicodeEmoji(emoji));
    });
  }

  conversationKindOf(conversationId: string): ConversationKind {
    if (conversationId.startsWith("DM")) return "direct";
    return this.botUserId && this.#isDirectChannel?.(this.botUserId, conversationId)
      ? "direct"
      : "shared";
  }

  getMessagingInfo(): MessagingInfo {
    return {
      name: "discord",
      trustModel: "membership",
      formattingGuide:
        "## Discord Formatting (Markdown)\nBold: **text**, Italic: *text*, Code: `code`, Block: ```language\ncode```\nLinks: [text](url), Spoiler: ||text||, Headings: # ## ###\nWrite ordinary Markdown, including tables — the adapter converts anything Discord cannot render. Use code blocks for code.",
      channels: this.getAllChannels(),
      users: this.getAllUsers(),
      diagnostics: { showUsageSummary: false },
    };
  }

  async updateMessageRaw(channelId: string, messageId: string, text: string): Promise<void> {
    return discordRetry(async () => {
      const ch = await this.fetchTextChannel(channelId);
      const msg = await ch.messages.fetch(messageId);
      await msg.edit(discordTextPayload(text));
    });
  }

  async postReply(
    channelId: string,
    replyToId: string,
    text: string,
    direct?: PrivateReply,
  ): Promise<string> {
    const signal = direct?.signal ?? this.#chat.signal;
    return discordRetry(async () => {
      const ch = await this.fetchTextChannel(channelId);
      const replyTarget = await ch.messages.fetch(replyToId).catch(lookupFailed);
      if (signal.aborted) throw new DiscordLookupFailed("Discord stopped");
      if (direct && (ch.type !== ChannelType.DM || ch.recipientId !== direct.peer))
        throw Error("Discord DM no longer matches");
      if (replyTarget.id !== replyToId || replyTarget.channelId !== channelId)
        throw new DiscordLookupFailed("Discord reply target no longer matches");
      const sent = await replyTarget.reply(discordTextPayload(text));
      const message = confirmedMessageId(channelId, sent);
      direct?.confirm?.({ channel: channelId, message });
      return message;
    });
  }

  async postInThread(channelId: string, threadId: string, text: string): Promise<string> {
    const signal = this.#chat.signal;
    const thread = await this.client.channels.fetch(threadId).catch(lookupFailed);
    if (!thread?.isThread() || thread.parentId !== channelId || thread.id !== threadId)
      throw new DiscordLookupFailed("Discord reply thread does not match its channel");
    return discordRetry(async () => {
      if (signal.aborted) throw new DiscordLookupFailed("Discord stopped");
      const sent = await thread.send(discordTextPayload(text));
      return confirmedMessageId(threadId, sent);
    });
  }

  async deleteMessageRaw(channelId: string, messageId: string): Promise<void> {
    const ch = await this.fetchTextChannel(channelId);
    const msg = await ch.messages.fetch(messageId).catch(lookupFailed);
    if (msg.channelId !== channelId || msg.id !== messageId)
      throw new DiscordLookupFailed("Discord delete target no longer matches");
    await msg.delete();
  }

  async sendTyping(channelId: string): Promise<void> {
    try {
      const ch = await this.fetchTextChannel(channelId);
      await ch.sendTyping();
    } catch {}
  }

  async uploadFile(channelId: string, filePath: string, title?: string): Promise<void> {
    return discordRetry(async () => {
      const ch = await this.fetchTextChannel(channelId);
      const fileName = title ?? basename(filePath);
      await ch.send({ files: [{ attachment: filePath, name: fileName }] });
    });
  }

  async sendDirectMessage(userId: string, text: string): Promise<string> {
    return discordRetry(async () => {
      const user = await this.client.users.fetch(userId);
      const msg = await user.send(discordTextPayload(text));
      return msg.id;
    });
  }

  async postPrivate(_conversationId: string, userId: string, text: string): Promise<void> {
    await this.sendDirectMessage(userId, text);
  }

  getAllChannels() {
    return Array.from(this.channels.values());
  }

  getAllUsers() {
    return Array.from(this.users.values());
  }

  async #processAttachments(
    office: DiscordReceiptOffice | undefined,
    attachments: ReadonlyMap<string, DiscordAttachmentSource>,
    installation: string | null,
  ): Promise<{ name: string; workspaceFile: string }[] | undefined> {
    if (!attachments.size) return [];
    const check = () => {
      if (this.#chat.stopped || !installation || this.botUserId !== installation)
        throw new Error("Inactive Discord receipt");
    };
    check();
    if (!office) throw new Error("Discord attachments need an admitted office");
    const items: IncomingAttachment[] = [];
    for (const [nativeId, attachment] of attachments) {
      if (!attachment.name) return undefined;
      items.push({
        name: attachment.name,
        nativeId,
        download: (destPath) => downloadUrlToFile(attachment.url, destPath),
      });
    }
    const { saved, failed } = await office.receiveFiles(items);
    check();
    if (failed.length) return undefined;
    return [...saved];
  }

  private loadCachedGuildData(): void {
    for (const guild of this.client.guilds.cache.values()) {
      for (const channel of guild.channels.cache.values()) {
        if (channel.isTextBased() && "name" in channel) {
          this.channels.set(channel.id, { id: channel.id, name: channel.name ?? channel.id });
        }
      }
      for (const member of guild.members.cache.values()) {
        this.users.set(member.id, {
          id: member.id,
          userName: member.user.username,
          displayName: member.displayName,
        });
      }
    }
  }

  private stripMessagingBotMention(text: string): string {
    if (!this.botUserId) return text;
    return text.replace(new RegExp(`<@!?${this.botUserId}>`, "g"), "").trim();
  }

  async #resolveConversationContext(
    { channelId, channel }: DiscordIncomingMessage | DiscordCommandInteraction,
    inThread: boolean,
    referencedMsgId?: string,
  ): Promise<DiscordConversation | undefined> {
    if (!inThread) return { conversationId: channelId, threadTs: referencedMsgId };
    let parent = channel && "parentId" in channel ? channel.parentId : null;
    if (!parent) {
      const thread = await this.client.channels.fetch(channelId, { force: true }).catch(() => null);
      if (thread?.id !== channelId || !thread.isThread()) return undefined;
      parent = thread.parentId;
    }
    if (!parent || parent === channelId) return undefined;
    return { conversationId: parent, threadTs: channelId };
  }

  private slashResponder(
    interaction: DiscordCommandInteraction,
    conversationId: string,
  ): ConversationResponder {
    const ephemeral = interaction.inGuild();
    const respondPrivately = async (text: string, mode?: "replace" | "notice") => {
      const parts = splitText(text, 2000, responseParts.discord.formatContinuation);
      for (const [index, content] of parts.entries()) {
        try {
          if (index === 0 && !interaction.replied && !interaction.deferred)
            await interaction.reply({ content, ephemeral });
          else if (index === 0 && mode === "replace") await interaction.editReply({ content });
          else await interaction.followUp({ content, ephemeral });
        } catch (error) {
          if (index === 0 && mode === "notice") discordNoticeFailure(error);
          throw error;
        }
      }
    };
    const respond = async (text: string) => {
      await respondPrivately(text);
    };
    return {
      postNotice: (text) => respondPrivately(text, "notice"),
      respond,
      replaceResponse: async (text) => {
        await respondPrivately(text, "replace");
      },
      respondDiagnostic: respond,
      setTyping: async () => {},
      setWorking: async (working) => {
        if (working && !interaction.replied && !interaction.deferred)
          await interaction.deferReply({ ephemeral });
      },
      uploadFile: async (filePath, title) => {
        await this.uploadFile(conversationId, filePath, title);
      },
      deleteResponse: async () => {},
    };
  }

  private setupEventHandlers(): void {
    this.client.on(Events.InteractionCreate, (interaction) => {
      if (!this.#chat.stopped)
        void this.#chat.run(() => this.#handleInteractionCreate(interaction));
    });
    this.client.on(Events.MessageCreate, (message) => {
      if (!this.#chat.stopped) void this.#chat.run(() => this.#handleMessageCreate(message));
    });
  }

  async #handleInteractionCreate(interaction: DiscordIncomingInteraction): Promise<void> {
    if (interaction.isButton?.()) {
      await this.#captureOwnerTap(interaction);
      return;
    }
    if (
      !interaction.isChatInputCommand() ||
      !interaction.id?.trim() ||
      !this.botUserId ||
      !interaction.user.id ||
      interaction.user.bot !== false
    )
      return;
    const isDM = !interaction.inGuild();
    if (
      isDM &&
      (interaction.channel?.type !== ChannelType.DM ||
        interaction.channel.recipientId !== interaction.user.id)
    )
      return;
    if (!isDM && isPersonalCommand(interaction.commandName)) {
      if (!this.#chat.stopped && interaction.applicationId === this.botUserId)
        await interaction.reply({
          content: `Run /${interaction.commandName} in your DM with me.`,
          ephemeral: true,
        });
      return;
    }
    await this.#dispatchSlashCommand(interaction, isDM);
  }

  async #dispatchSlashCommand(interaction: DiscordCommandInteraction, isDM: boolean) {
    const manifestEntry = COMMAND_MANIFEST.find(
      (entry) => entry.discord && entry.name === interaction.commandName,
    );
    if (!manifestEntry) return;
    const inGuild = interaction.inGuild();
    const isThread = interaction.channel?.isThread() ?? false;
    const context = await this.#resolveConversationContext(interaction, inGuild && isThread);
    if (!context) return;
    const { conversationId, threadTs } = context;
    const conversationKind = isDM ? "direct" : "shared";
    const sessionKey = resolveChatSessionKey({ ...context, conversationKind });
    const { arg } = manifestEntry;
    const value = arg && interaction.options.getString(arg.name)?.trim();
    const slash = `/${interaction.commandName}`;
    const commandText = value ? `${slash} ${value}` : slash;

    if (isPersonalCommand(manifestEntry.name)) {
      if (isDM) await this.#admitPersonalInteraction(interaction, commandText);
      return;
    }
    const recorded = this.#chat.record({
      ...receiptRoute(interaction, context, isDM),
      date: new Date(interaction.createdTimestamp).toISOString(),
      user: interaction.user.id,
      userName: interaction.user.username,
      text: commandText,
      files: [],
    });
    if (!recorded) return;
    const responder = this.slashResponder(interaction, conversationId);
    try {
      if (manifestEntry.magicWord) {
        const address = createOfficeAddress("discord", conversationId);
        const stopTarget = stopTargetWithFallback(
          { handler: this.handler, address, sessionKey },
          "top-level",
        );
        if (stopTarget) {
          await this.handler.handleStop(address, stopTarget, this);
          await responder.respond("Stopped the current conversation.");
        } else {
          await responder.respond(formatNothingRunning("discord"));
        }
        return;
      }

      const commit = this.#chat.publicReceipt?.({
        conversation: conversationId,
        thread: threadTs,
        kind: conversationKind,
        type: "dm",
        occurrence: interaction.id,
        nativeId: interaction.id,
        nativeHumanInput: true,
        actor: interaction.user.id,
        text: commandText,
        materialize: async () => [],
        responder,
        bot: this,
      });
      if (commit) await commit();
    } catch (err) {
      log.logWarning("Discord slash command error", errorMessage(err));
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({
          content: `${interaction.commandName} command failed. Please try again later.`,
          ephemeral: !isDM,
        });
      }
    }
  }

  async #captureOwnerTap(tap: DiscordButtonInteraction) {
    const button = nativeOwnerButton(tap.customId);
    if (!button) return;
    await tap.deferUpdate();
    if (
      !this.botUserId ||
      tap.applicationId !== this.botUserId ||
      !this.#capture ||
      tap.inGuild() ||
      !tap.id.trim() ||
      tap.channel?.type !== ChannelType.DM ||
      tap.channel.recipientId !== tap.user.id ||
      tap.user.bot !== false ||
      tap.message.author.id !== this.botUserId ||
      tap.message.channelId !== tap.channelId ||
      !tap.message.id
    )
      return;
    const { signal } = this.#chat;
    const channel = tap.channelId,
      message = tap.message.id;
    await this.#capture(
      this.#chat.direct(this.botUserId, {
        channel,
        peer: tap.channel.recipientId,
        user: tap.user.id,
        occurrence: tap.id,
        tap: { ...button, message },
      }),
      {
        text: "",
        thread: null,
        materialize: async () => [],
        ephemeral: async (text) => {
          signal.throwIfAborted();
          await tap.followUp({ content: text, ephemeral: true });
        },
        reply: this.#reply(channel, message, tap.user.id, signal),
      },
    );
  }
  async #admitPersonalInteraction(interaction: DiscordCommandInteraction, text: string) {
    const installation = this.botUserId;
    if (
      !installation ||
      interaction.applicationId !== installation ||
      this.#chat.stopped ||
      interaction.user.id === installation ||
      !this.#capture
    )
      return;
    const channel = await this.client.channels
      .fetch(interaction.channelId, { force: true })
      .catch(() => null);
    if (!channel || channel.id !== interaction.channelId || channel.type !== ChannelType.DM) return;
    const peer = channel.recipientId;
    if (
      this.#chat.stopped ||
      this.botUserId !== installation ||
      peer !== interaction.user.id ||
      !this.#claimInteraction?.(interaction.id)
    )
      return;
    await this.#capture(
      this.#chat.direct(this.botUserId, {
        channel: interaction.channelId,
        user: interaction.user.id,
        peer,
        occurrence: interaction.id,
      }),
      {
        text,
        thread: null,
        materialize: async () => [],
        reply: async (answer) => {
          await this.slashResponder(interaction, interaction.channelId).respond(answer);
        },
      },
    );
  }
  async #submitDirect(msg: DiscordIncomingMessage, threadTs: string | undefined) {
    const { signal } = this.#chat;
    if (!this.#capture) return false;
    const installation = this.botUserId;
    const user = msg.author.id;
    const { channelId: channel, id: occurrence } = msg;
    const cleaned = this.stripMessagingBotMention(msg.content);
    const peer = msg.channel.recipientId;
    if (!installation || peer !== user || !ownHumanMessage(msg)) return true;
    if (isOrdinaryControl(cleaned)) return false;
    const files = new Map(
      Array.from(msg.attachments, ([fileId, { name, url }]) => [fileId, { name, url }] as const),
    );
    await this.#capture(this.#chat.direct(installation, { channel, user, peer, occurrence }), {
      text: cleaned,
      thread: threadTs ?? null,
      hasAttachments: files.size > 0,
      materialize: () =>
        this.#processAttachments(this.#office({ channel, direct: true }), files, installation),
      replyWithButton: async (text, button) => {
        const dm = await this.fetchTextChannel(channel);
        if (dm.id !== channel || dm.type !== ChannelType.DM || dm.recipientId !== peer)
          throw new Error("Discord DM no longer matches");
        signal.throwIfAborted();
        const primary = {
          type: ComponentType.Button as const,
          style: ButtonStyle.Primary as const,
          label: button.actionId,
          custom_id: nativeButtonValue(button),
        };
        const posted = await dm.send({
          ...discordTextPayload(text),
          reply: { messageReference: occurrence },
          components: [{ type: ComponentType.ActionRow, components: [primary] }],
        });
        if (!posted.id || posted.channelId !== channel)
          throw new Error("Discord did not confirm the owner button");
        return { channel: posted.channelId, message: posted.id };
      },
      reply: this.#reply(channel, occurrence, peer, signal),
    });
    return true;
  }

  #rememberConversation(msg: DiscordIncomingMessage, conversationId: string) {
    const { id, username: userName } = msg.author;
    const displayName = msg.member?.displayName ?? userName;
    this.users.set(id, { id, userName, displayName });

    if (!this.channels.has(conversationId) && "name" in msg.channel) {
      this.channels.set(conversationId, {
        id: conversationId,
        name: msg.channel.name ?? conversationId,
      });
    }
  }

  async #guideChannelLogin(msg: DiscordIncomingMessage) {
    if (
      this.botUserId &&
      msg.author.id &&
      msg.channel.type !== ChannelType.DM &&
      msg.channel.type !== ChannelType.GroupDM &&
      ownHumanMessage(msg)
    )
      await this.postReply(msg.channelId, msg.id, "Run /login in your DM with me.");
  }
  async #handleMessageCreate(msg: DiscordIncomingMessage): Promise<void> {
    if (!msg.id?.trim() || msg.createdTimestamp < this.startupTime) return;
    if (msg.author.bot) return;
    const isDM = msg.channel.type === ChannelType.DM;
    const isInThread = msg.channel.isThread();
    const referencedMsgId = msg.reference?.messageId;
    const isMentioned = msg.mentions.users.has(this.botUserId ?? "");
    const addressed = isDM || isMentioned || isInThread || !!referencedMsgId;

    const context = await this.#resolveConversationContext(
      msg,
      !isDM && isInThread,
      referencedMsgId,
    );
    if (!context) return;
    const { conversationId, threadTs } = context;
    const { id: user, username: userName } = msg.author;
    const msgId = msg.id;

    const conversationKind = isDM ? "direct" : "shared";
    const sessionKey = resolveChatSessionKey({ ...context, conversationKind });

    const text = this.stripMessagingBotMention(msg.content);

    if (isRetiredNewCommand(text)) return;
    if (enrollmentCommandOf(text) && (!isDM || !this.#capture)) return this.#guideChannelLogin(msg);
    const eventBase = {
      type: isDM ? "dm" : "mention",
      address: createOfficeAddress("discord", conversationId),
      conversationKind,
      ts: msgId,
      thread_ts: isInThread ? threadTs : undefined,
      parentMessageId: isInThread ? undefined : referencedMsgId,
      sessionKey,
      user,
      userName,
      text,
    } satisfies DiscordEvent;
    if (isDM && !ownHumanMessage(msg)) return;
    const recorded = this.#chat.record({
      ...receiptRoute(msg, context, isDM),
      date: msg.createdAt.toISOString(),
      user,
      userName,
      text,
      files: Object.freeze(Array.from(msg.attachments.values(), (file) => file.name)),
    });
    if (!recorded) return;
    this.#rememberConversation(msg, conversationId);
    if (isDM && (await this.#submitDirect(msg, threadTs))) return;
    const attachments = new Map(msg.attachments);
    const installation = this.botUserId;
    const office = this.#office({ channel: conversationId, direct: isDM });
    const { parentMessageId } = eventBase;
    await this.#chat.enqueue({
      commitPublic: this.#chat.publicReceipt?.({
        ...publicEventFields(eventBase, msgId),
        parentMessageId,
        hasAttachments: attachments.size > 0,
        nativeHumanInput: ownHumanMessage(msg) ? true : undefined,
        materialize: () => this.#processAttachments(office, attachments, installation),
        responder: createDiscordResponder(eventBase, this, office),
        bot: this,
      }),
      eventBase,
      addressed,
      replyToParentMessage: parentMessageId
        ? (reply) => this.postReply(conversationId, parentMessageId, reply)
        : undefined,
      react: async (emoji) => {
        await msg.react(shortNameToUnicodeEmoji(emoji));
      },
    });
  }

  private async fetchTextChannel(
    channelId: string,
  ): Promise<TextChannel | DMChannel | NewsChannel | ThreadChannel> {
    const ch = await this.client.channels.fetch(channelId).catch(lookupFailed);
    if (!ch || ch.id !== channelId || !ch.isTextBased()) {
      throw new DiscordLookupFailed(`Channel ${channelId} is not a text channel`);
    }
    return ch as TextChannel | DMChannel | NewsChannel | ThreadChannel;
  }
}
