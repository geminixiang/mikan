import { privateResponseParts, discordTypingRefreshMs } from "../response-parts.js";
import { connectChatReceipt } from "../chat-receipt.js";
import { connectPublicListener } from "../public-occurrence.js";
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
  type TextChannel,
  type DMChannel,
  type NewsChannel,
  type ThreadChannel,
} from "discord.js";
import { readFileSync } from "node:fs";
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
import {
  MessagingQueueMap,
  MessagingIntakeTracker,
  downloadUrlToFile,
  resolveOnlyScopedStopTarget,
  resolveStopTarget,
  shortNameToUnicodeEmoji,
  withRetry,
} from "../shared.js";
import type { NativeRecovery } from "../types.js";
import type { IncomingAttachment } from "../../office/types.js";
import { enrollmentCommandOf } from "../enrollment-commands.js";
import { COMMAND_MANIFEST, isPersonalCommand, isOrdinaryControl } from "../commands/manifest.js";
import { processMessageIntake } from "../intake.js";
import { createDiscordResponder } from "./context.js";
import { connectReceiptOffice } from "./receipt-office.js";
import { errorMessage } from "../../unknown-values.js";

function discordIsRateLimited(err: Error): boolean {
  if ((err as { status?: number }).status === 429) return true;
  if ((err as { httpStatus?: number }).httpStatus === 429) return true;
  if (err.name === "RateLimitError") return true;
  return false;
}

const discordRetry = <T>(fn: () => Promise<T>): Promise<T> =>
  withRetry(fn, { isRateLimited: discordIsRateLimited });

interface DiscordConversationCoordinates {
  channelId: string;
  inGuild: boolean;
  isThread: boolean;
  parentChannelId?: string | null;
  referencedMsgId?: string;
}

function ownHumanMessage(msg: DiscordIncomingMessage) {
  return msg.author.bot === false && !msg.webhookId && !msg.applicationId && !msg.system;
}

export class DiscordMessagingBot implements MessagingBot {
  private client: DiscordClient;
  private handler: MessagingEventHandler;
  readonly #claimInteraction: DiscordMessagingBotOptions["claimInteraction"];
  readonly #connect: DiscordMessagingBotOptions["connectLive"];
  #capture: Awaited<ReturnType<typeof connectNativeReceipts>> | undefined;
  private token: string;
  readonly #office: (facts: {
    channel: string;
    direct: boolean;
  }) => DiscordReceiptOffice | undefined;
  private botUserId: string | null = null;
  private stopped = false;
  private lifetime = new AbortController();
  private readonly queues = new MessagingQueueMap("Discord");
  private intake = new MessagingIntakeTracker("Discord");
  private startupTime: number = 0;
  private channels = new Map<string, { id: string; name: string }>();
  private users = new Map<string, { id: string; userName: string; displayName: string }>();

  readonly #record: ReturnType<typeof connectChatReceipt>;
  readonly #publicReceipt: ReturnType<typeof connectPublicListener> | undefined;
  constructor(handler: MessagingEventHandler, options: DiscordMessagingBotOptions) {
    options.installNoticeTarget?.(
      this.queues.noticeTarget({
        platform: "discord",
        installation: () => this.botUserId,
        closed: () => this.stopped,
        kind: this.conversationKindOf.bind(this),
        post: this.postMessage.bind(this),
        postInThread: this.postInThread.bind(this),
      }),
    );
    this.#publicReceipt = options.connectPublic
      ? connectPublicListener("discord", options.connectPublic, () => this.botUserId)
      : undefined;
    this.#record = connectChatReceipt(options.installIntake, () => this.botUserId);
    this.handler = handler;
    this.#connect = options.connectLive;
    this.#claimInteraction = options.claimInteraction;
    this.token = options.token;
    this.#office = connectReceiptOffice(options.installOffice, () => this.botUserId);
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
    const current = () => !this.stopped && this.botUserId === installation;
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

  private privateRoute(signal: AbortSignal): NonNullable<NativeRecovery["locate"]> {
    return async (channel, _thread, occurrence) => {
      const dm = await this.client.channels.fetch(channel);
      if (dm?.id !== channel || dm.type !== ChannelType.DM || !dm.recipientId) return undefined;
      const actor = await this.client.users.fetch(dm.recipientId);
      if (actor.id !== dm.recipientId || actor.bot !== false) return undefined;
      return {
        peer: actor.id,
        postDiagnostic: async (text, _message, active) => {
          const target = await dm.messages.fetch(occurrence);
          for (const part of privateResponseParts("discord", text)) {
            if (
              signal.aborted ||
              !active() ||
              target.id !== occurrence ||
              target.channelId !== channel
            )
              return;
            await target.reply(discordTextPayload(part));
          }
        },
        signal: async (kind, active) => {
          if (this.stopped || !active()) return;
          if (kind === "typing") await dm.sendTyping();
          if (kind === "acknowledge") {
            const target = await dm.messages.fetch(occurrence);
            if (
              !this.stopped &&
              active() &&
              target.id === occurrence &&
              target.channelId === channel
            )
              await target.react("🫡");
          }
        },
        editPreview: async (message, text) => {
          if (this.stopped) throw Error("Discord stopped");
          const edited = await dm.messages.edit(message, discordTextPayload(text));
          if (edited.id !== message || edited.channelId !== channel)
            throw Error("Unconfirmed Discord preview edit");
        },
        reply: async (text, confirm) => {
          await this.postReply(channel, occurrence, text, confirm, signal);
        },
      };
    };
  }
  async start(): Promise<void> {
    this.lifetime.abort();
    this.lifetime = new AbortController();
    const { signal } = this.lifetime;
    this.stopped = false;
    await new Promise<void>((resolve, reject) => {
      this.client.once(Events.ClientReady, async (readyClient) => {
        if (this.stopped) {
          resolve();
          return;
        }
        this.botUserId = readyClient.user.id;
        try {
          if (this.#connect)
            this.#capture = await connectNativeReceipts(this.#connect, {
              typingRefreshMs: discordTypingRefreshMs,
              planFinalParts: (text) => privateResponseParts("discord", text),
              messagingInfo: () => nativeDisplay(this.getMessagingInfo()),
              platform: "discord",
              installation: this.botUserId,
              locateFile: this.#fileRoute(this.botUserId),
              deliverSharedFailure: async (channel, thread, occurrence, text) => {
                if (thread) await this.postInThread(channel, thread, text);
                else await this.postReply(channel, occurrence, text);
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
            COMMAND_MANIFEST.filter((entry) => entry.discord).map((entry) =>
              Object.assign(
                {
                  name: entry.name,
                  description: entry.description,
                },
                entry.arg
                  ? {
                      options: [
                        {
                          name: entry.arg.name,
                          description: entry.arg.description,
                          type: ApplicationCommandOptionType.String as const,
                          required: entry.arg.required,
                        },
                      ],
                    }
                  : {},
              ),
            ),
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

  async stop(): Promise<void> {
    this.stopped = true;
    this.lifetime.abort();
    try {
      this.client.destroy();
    } finally {
      await this.intake.close();
      await this.queues.close();
    }
  }

  async postMessage(channel: string, text: string): Promise<string> {
    return discordRetry(async () => {
      const ch = await this.fetchTextChannel(channel);
      const msg = await ch.send(discordTextPayload(text));
      return msg.id;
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
    return conversationId.startsWith("DM") ? "direct" : "shared";
  }

  getMessagingInfo(): MessagingInfo {
    return {
      name: "discord",
      trustModel: "membership",
      formattingGuide:
        "## Discord Formatting (Markdown)\nBold: **text**, Italic: *text*, Code: `code`, Block: ```language\ncode```\nLinks: [text](url), Spoiler: ||text||, Headings: # ## ###\nWrite ordinary Markdown, including tables — the adapter converts anything Discord cannot render. Use code blocks for code.",
      channels: this.getAllChannels(),
      users: this.getAllUsers(),
      diagnostics: {
        showUsageSummary: false,
      },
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
    confirm?: (ref: { channel: string; message: string }) => void,
    signal = this.lifetime.signal,
  ): Promise<string> {
    return discordRetry(async () => {
      const ch = await this.fetchTextChannel(channelId);
      const replyTarget = await ch.messages.fetch(replyToId);
      signal.throwIfAborted();
      const sent = await replyTarget.reply(discordTextPayload(text));
      if (sent.channelId === channelId && sent.id)
        confirm?.({ channel: sent.channelId, message: sent.id });
      return sent.id;
    });
  }

  async postInThread(channelId: string, threadId: string, text: string): Promise<string> {
    const thread = await this.client.channels.fetch(threadId);
    if (!thread?.isThread() || thread.parentId !== channelId || thread.id !== threadId)
      throw new Error("Discord reply thread does not match its channel");
    return discordRetry(async () => {
      const sent = await thread.send(discordTextPayload(text));
      return sent.id;
    });
  }

  async deleteMessageRaw(channelId: string, messageId: string): Promise<void> {
    try {
      const ch = await this.fetchTextChannel(channelId);
      const msg = await ch.messages.fetch(messageId);
      await msg.delete();
    } catch {}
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
      const fileContent = readFileSync(filePath);
      await ch.send({ files: [{ attachment: fileContent, name: fileName }] });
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

  getAllChannels(): { id: string; name: string }[] {
    return Array.from(this.channels.values());
  }

  getAllUsers(): { id: string; userName: string; displayName: string }[] {
    return Array.from(this.users.values());
  }

  async #processAttachments(
    office: DiscordReceiptOffice | undefined,
    attachments: ReadonlyMap<string, DiscordAttachmentSource>,
    installation: string | null,
  ): Promise<{ name: string; workspaceFile: string }[] | undefined> {
    if (!attachments.size) return [];
    const check = () => {
      if (this.stopped || !installation || this.botUserId !== installation)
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

  private resolveStopTarget(channelId: string, sessionKey: string): string | null {
    const address = createOfficeAddress("discord", channelId);
    const directTarget = resolveStopTarget({ handler: this.handler, address, sessionKey });
    if (directTarget) return directTarget;
    if (sessionKey !== channelId) return null;
    return resolveOnlyScopedStopTarget(this.handler, address);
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

  async #resolveConversationContext(input: DiscordConversationCoordinates) {
    if (!input.inGuild || !input.isThread)
      return { conversationId: input.channelId, threadTs: input.referencedMsgId };
    let parent = input.parentChannelId;
    if (!parent) {
      const channel = await this.client.channels
        .fetch(input.channelId, { force: true })
        .catch(() => null);
      if (channel?.id !== input.channelId || !channel.isThread()) return undefined;
      parent = channel.parentId;
    }
    if (!parent || parent === input.channelId) return undefined;
    return { conversationId: parent, threadTs: input.channelId };
  }

  private createSlashCommandAdapters(
    interaction: DiscordCommandInteraction,
    commandText: string,
    sessionKey: string,
    conversationId: string,
  ): ConversationResponder {
    const isDM = !interaction.inGuild();
    const shouldUseEphemeral = !isDM;

    const respondPrivately = async (text: string, replace = false): Promise<void> => {
      if (interaction.replied || interaction.deferred) {
        if (replace) {
          await interaction.editReply({ content: text });
        } else {
          await interaction.followUp({ content: text, ephemeral: shouldUseEphemeral });
        }
        return;
      }

      await interaction.reply({ content: text, ephemeral: shouldUseEphemeral });
    };

    const responder: ConversationResponder = {
      postNotice: respondPrivately,
      respond: async (text: string) => {
        await respondPrivately(text);
      },
      replaceResponse: async (text: string) => {
        await respondPrivately(text, true);
      },
      respondDiagnostic: async (text: string) => {
        await respondPrivately(text);
      },
      setTyping: async () => {},
      setWorking: async (working: boolean) => {
        if (working && !interaction.replied && !interaction.deferred) {
          await interaction.deferReply({ ephemeral: shouldUseEphemeral });
        }
      },
      uploadFile: async (filePath: string, title?: string) => {
        await this.uploadFile(conversationId, filePath, title);
      },
      deleteResponse: async () => {},
    };

    return responder;
  }

  private setupEventHandlers(): void {
    this.client.on(Events.InteractionCreate, (interaction) => {
      void this.intake.run(() => this.#handleInteractionCreate(interaction));
    });
    this.client.on(Events.MessageCreate, (message) => {
      void this.intake.run(() => this.#handleMessageCreate(message));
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
    if (!isDM && (interaction.commandName === "login" || interaction.commandName === "admin")) {
      if (!this.stopped && interaction.applicationId === this.botUserId)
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
    const context = await this.#resolveConversationContext({
      channelId: interaction.channelId,
      inGuild: interaction.inGuild(),
      isThread: interaction.channel?.isThread() ?? false,
      parentChannelId:
        interaction.channel && "parentId" in interaction.channel
          ? interaction.channel.parentId
          : null,
    });
    if (!context) return;
    const { conversationId, threadTs } = context;
    const sessionKey = resolveChatSessionKey({
      conversationId,
      conversationKind: isDM ? "direct" : "shared",
      messageId: interaction.id,
      persistentTopLevel: true,
      threadTs,
    });
    const commandArg = manifestEntry.arg
      ? interaction.options.getString(manifestEntry.arg.name)?.trim()
      : undefined;
    const commandText = commandArg
      ? `/${interaction.commandName} ${commandArg}`
      : `/${interaction.commandName}`;

    if (isPersonalCommand(manifestEntry.name) && (isDM || manifestEntry.name !== "new")) {
      if (isDM) await this.#admitPersonalInteraction(interaction, commandText);
      return;
    }
    if (
      !this.#record({
        nativeId: interaction.id,
        channel: conversationId,
        direct: isDM,
        peer: interaction.channel?.recipientId,
        ts: interaction.id,
        date: new Date(interaction.createdTimestamp).toISOString(),
        thread: threadTs,
        user: interaction.user.id,
        userName: interaction.user.username,
        text: commandText,
        files: [],
      })
    )
      return;
    const responder = this.createSlashCommandAdapters(
      interaction,
      commandText,
      sessionKey,
      conversationId,
    );
    try {
      if (manifestEntry.magicWord) {
        const stopTarget = this.resolveStopTarget(conversationId, sessionKey);
        if (stopTarget) {
          await this.handler.handleStop(
            createOfficeAddress("discord", conversationId),
            stopTarget,
            this,
          );
          await responder.respond("Stopped the current conversation.");
        } else {
          await responder.respond(formatNothingRunning("discord"));
        }
        return;
      }

      const commit = this.#publicReceipt?.({
        conversation: conversationId,
        thread: threadTs,
        kind: isDM ? "direct" : "shared",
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
    const { signal } = this.lifetime;
    const channel = tap.channelId,
      message = tap.message.id;
    await this.#capture(
      {
        office: createOfficeAddress("discord", channel),
        installation: this.botUserId,
        peer: tap.channel.recipientId,
        user: tap.user.id,
        kind: "direct",
        origin: "owner_action",
        occurrence: tap.id,
        click: { ...button, channel, message },
      },
      {
        text: "",
        thread: null,
        materialize: async () => [],
        ephemeral: async (text) => {
          signal.throwIfAborted();
          await tap.followUp({ content: text, ephemeral: true });
        },
        reply: async (text, confirm) => {
          await this.postReply(channel, message, text, confirm, signal);
        },
      },
    );
  }
  async #admitPersonalInteraction(interaction: DiscordCommandInteraction, text: string) {
    const installation = this.botUserId;
    if (
      !installation ||
      interaction.applicationId !== installation ||
      this.stopped ||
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
      this.stopped ||
      this.botUserId !== installation ||
      peer !== interaction.user.id ||
      !this.#claimInteraction?.(interaction.id)
    )
      return;
    await this.#capture(
      {
        office: createOfficeAddress("discord", interaction.channelId),
        installation: this.botUserId,
        user: interaction.user.id,
        peer,
        kind: "direct",
        occurrence: interaction.id,
        origin: "own_message",
      },
      {
        text,
        thread: null,
        materialize: async () => [],
        reply: async (answer) => {
          await this.createSlashCommandAdapters(
            interaction,
            text,
            interaction.channelId,
            interaction.channelId,
          ).respond(answer);
        },
      },
    );
  }
  async #submitDirect(msg: DiscordIncomingMessage, threadTs: string | undefined) {
    const { signal } = this.lifetime;
    if (!this.#capture) return false;
    const installation = this.botUserId,
      userId = msg.author.id,
      conversationId = msg.channelId,
      msgId = msg.id,
      cleanedText = this.stripMessagingBotMention(msg.content);
    const peer = msg.channel.recipientId;
    if (
      !installation ||
      peer !== userId ||
      msg.author.bot !== false ||
      msg.webhookId ||
      msg.applicationId ||
      msg.system
    )
      return true;
    if (isOrdinaryControl(cleanedText)) return false;
    const files = new Map(
      Array.from(
        msg.attachments,
        ([id, file]) => [id, { name: file.name, url: file.url }] as const,
      ),
    );
    await this.#capture(
      {
        office: createOfficeAddress("discord", conversationId),
        installation,
        user: userId,
        peer,
        kind: "direct",
        occurrence: msgId,
        origin: "own_message",
      },
      {
        text: cleanedText,
        thread: threadTs ?? null,
        hasAttachments: files.size > 0,
        materialize: () =>
          this.#processAttachments(
            this.#office({ channel: conversationId, direct: true }),
            files,
            installation,
          ),
        replyWithButton: async (text, button) => {
          const channel = await this.fetchTextChannel(conversationId);
          if (
            channel.id !== conversationId ||
            channel.type !== ChannelType.DM ||
            channel.recipientId !== peer
          )
            throw new Error("Discord DM no longer matches");
          signal.throwIfAborted();
          const posted = await channel.send({
            ...discordTextPayload(text),
            reply: { messageReference: msgId },
            components: [
              {
                type: ComponentType.ActionRow,
                components: [
                  {
                    type: ComponentType.Button,
                    style: ButtonStyle.Primary,
                    label: button.actionId,
                    custom_id: nativeButtonValue(button),
                  },
                ],
              },
            ],
          });
          if (!posted.id || posted.channelId !== conversationId)
            throw new Error("Discord did not confirm the owner button");
          return { channel: posted.channelId, message: posted.id };
        },
        reply: async (text, confirm) => {
          await this.postReply(conversationId, msgId, text, confirm, signal);
        },
      },
    );
    return true;
  }

  #rememberConversation(msg: DiscordIncomingMessage, conversationId: string) {
    const userId = msg.author.id,
      userName = msg.author.username;
    this.users.set(userId, {
      id: userId,
      userName,
      displayName: msg.member?.displayName ?? userName,
    });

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

    const context = await this.#resolveConversationContext({
      channelId: msg.channelId,
      inGuild: !isDM,
      isThread: isInThread,
      parentChannelId: "parentId" in msg.channel ? msg.channel.parentId : null,
      referencedMsgId,
    });
    if (!context) return;
    const { conversationId, threadTs } = context;
    const { id: userId, username: userName } = msg.author;
    const msgId = msg.id;

    const conversationKind = isDM ? "direct" : "shared";
    const sessionKey = resolveChatSessionKey({
      conversationId,
      conversationKind,
      messageId: msgId,
      persistentTopLevel: true,
      threadTs,
    });

    const cleanedText = this.stripMessagingBotMention(msg.content);

    if (enrollmentCommandOf(cleanedText) && (!isDM || !this.#capture))
      return this.#guideChannelLogin(msg);
    const eventBase: DiscordEvent = {
      type: isDM ? "dm" : "mention",
      address: createOfficeAddress("discord", conversationId),
      conversationKind,
      ts: msgId,
      thread_ts: isInThread ? threadTs : undefined,
      parentMessageId: isInThread ? undefined : referencedMsgId,
      sessionKey,
      user: userId,
      userName,
      text: cleanedText,
    };
    if (isDM && !ownHumanMessage(msg)) return;
    if (
      !this.#record({
        nativeId: msgId,
        channel: conversationId,
        direct: isDM,
        peer: msg.channel.recipientId,
        ts: msgId,
        date: msg.createdAt.toISOString(),
        thread: threadTs,
        user: userId,
        userName,
        text: cleanedText,
        files: Object.freeze(Array.from(msg.attachments.values(), (file) => file.name)),
      })
    )
      return;
    this.#rememberConversation(msg, conversationId);
    if (isDM && (await this.#submitDirect(msg, threadTs))) return;
    const attachments = new Map(msg.attachments);
    const installation = this.botUserId;
    const office = this.#office({ channel: conversationId, direct: isDM });
    await processMessageIntake({
      commitPublic: this.#publicReceipt?.({
        conversation: conversationId,
        thread: eventBase.thread_ts,
        parentMessageId: eventBase.parentMessageId,
        kind: conversationKind,
        type: eventBase.type,
        occurrence: msgId,
        nativeId: msgId,
        hasAttachments: attachments.size > 0,
        nativeHumanInput: ownHumanMessage(msg) ? true : undefined,
        actor: userId,
        actorName: userName,
        text: cleanedText,
        materialize: () => this.#processAttachments(office, attachments, installation),
        responder: createDiscordResponder(eventBase, this, office),
        bot: this,
      }),
      eventBase,
      addressed,
      magicWord: { addressed, scopeFallback: "top-level" },
      replyToParentMessage: eventBase.parentMessageId
        ? (text) => this.postReply(conversationId, eventBase.parentMessageId!, text)
        : undefined,
      busyPolicy: "queue",
      processAttachments: async () => [],
      queueKey: sessionKey,
      enqueue: (queueKey, work) => this.queues.get(queueKey).admit(work),
      react: async (emoji) => {
        await msg.react(shortNameToUnicodeEmoji(emoji));
      },
      handler: this.handler,
      bot: this,
    });
  }

  private async fetchTextChannel(
    channelId: string,
  ): Promise<TextChannel | DMChannel | NewsChannel | ThreadChannel> {
    const ch = await this.client.channels.fetch(channelId);
    if (!ch || !ch.isTextBased()) {
      throw new Error(`Channel ${channelId} is not a text channel`);
    }
    return ch as TextChannel | DMChannel | NewsChannel | ThreadChannel;
  }
}
