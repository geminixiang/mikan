import type { InstallNativeChat } from "../types.js";
import type { BindNoticeTarget } from "../../runtime/types.js";
import type { NativeEvent, PublicConnection } from "../types.js";
import type { ConnectNativeSource } from "../types.js";
import type {
  ApplicationCommandDataResolvable,
  Attachment,
  ChannelType,
  Client,
  ClientUser,
  Events,
  GuildMember,
  MessageReference,
  User,
} from "discord.js";
import type { DiscordMessagingBot } from "./bot.js";
import type { IncomingAttachment, RunAnswer } from "../../office/types.js";

export interface DiscordEvent extends NativeEvent {
  parentMessageId?: string;
  type: "mention" | "dm";
  userName?: string;
}

export interface DiscordTextPayload {
  flags: number;
  components: Array<{ type: number; content: string }>;
}

export interface DiscordIncomingChannel {
  recipientId?: string;
  type: ChannelType;
  isThread(): boolean;
  parentId?: string | null;
  name?: string | null;
}

export type DiscordAttachmentSource = Pick<Attachment, "name" | "url">;

export interface DiscordIncomingMessage {
  webhookId?: string | null;
  applicationId?: string | null;
  system?: boolean;
  id: string;
  channelId: string;
  createdTimestamp: number;
  createdAt: Date;
  content: string;
  author: Pick<User, "id" | "username" | "bot">;
  member: Pick<GuildMember, "displayName"> | null;
  channel: DiscordIncomingChannel;
  mentions: { users: { has(userId: string): boolean } };
  reference: Pick<MessageReference, "messageId"> | null;
  attachments: ReadonlyMap<string, DiscordAttachmentSource>;
  react(emoji: string): Promise<unknown>;
}

interface DiscordReplyOptions {
  content: string;
  ephemeral: boolean;
}

export interface DiscordCommandInteraction extends DiscordIncomingInteraction {
  applicationId: string;
  id: string;
  commandName: string;
  channelId: string;
  createdTimestamp: number;
  user: Pick<User, "id" | "username" | "bot">;
  channel: DiscordIncomingChannel | null;
  options: { getString(name: string): string | null };
  replied: boolean;
  deferred: boolean;
  inGuild(): boolean;
  reply(options: DiscordReplyOptions): Promise<unknown>;
  followUp(options: DiscordReplyOptions): Promise<unknown>;
  editReply(options: { content: string }): Promise<unknown>;
  deferReply(options: { ephemeral: boolean }): Promise<unknown>;
}

export interface DiscordButtonInteraction extends DiscordIncomingInteraction {
  id: string;
  applicationId: string;
  customId: string;
  channelId: string;
  channel: DiscordIncomingChannel | null;
  user: Pick<User, "id" | "bot">;
  message: { id: string; channelId: string; author: Pick<User, "id"> };
  inGuild(): boolean;
  deferUpdate(): Promise<unknown>;
  followUp(options: DiscordReplyOptions): Promise<unknown>;
}
export interface DiscordIncomingInteraction {
  isButton?(): this is DiscordButtonInteraction;
  isChatInputCommand(): this is DiscordCommandInteraction;
}

export interface DiscordReadyClient {
  user: Pick<ClientUser, "id" | "tag">;
  application: {
    commands: { set(commands: readonly ApplicationCommandDataResolvable[]): Promise<unknown> };
  };
}

export interface DiscordClient {
  channels: Pick<Client["channels"], "fetch">;
  users: Pick<Client["users"], "fetch">;
  guilds: Pick<Client["guilds"], "cache">;
  once(event: Events.ClientReady, listener: (client: DiscordReadyClient) => void): unknown;
  once(event: Events.Error, listener: (error: Error) => void): unknown;
  on(
    event: Events.InteractionCreate,
    listener: (interaction: DiscordIncomingInteraction) => void,
  ): unknown;
  on(event: Events.MessageCreate, listener: (message: DiscordIncomingMessage) => void): unknown;
  login(token: string): Promise<unknown>;
  destroy(): Promise<void>;
}

export interface DiscordReceiptOffice {
  receiveFiles(items: readonly IncomingAttachment[]): Promise<{
    saved: readonly { name: string; workspaceFile: string }[];
    failed: readonly { name: string; error: unknown }[];
  }>;
  logResponse(response: { text: string; ts: string; threadTs?: string; answer?: RunAnswer }): void;
}
export type InstallReceiptOffice = (
  lookup: (
    actual: object,
  ) => { channel: string; installation: string; direct: boolean } | undefined,
) => (actual: object) => DiscordReceiptOffice | undefined;

export interface DiscordMessagingBotOptions {
  claimInteraction?(id: string): boolean;
  installIntake?: InstallNativeChat;
  installNoticeTarget?: (bind: BindNoticeTarget) => void;
  connectPublic?: PublicConnection;
  token: string;
  installOffice?: InstallReceiptOffice;
  client?: DiscordClient;
  connectLive?: ConnectNativeSource;
}

export type DiscordResponseBot = Pick<
  DiscordMessagingBot,
  | "getMessagingInfo"
  | "postInThread"
  | "postReply"
  | "postMessage"
  | "updateMessageRaw"
  | "deleteMessageRaw"
  | "sendTyping"
  | "uploadFile"
  | "addReaction"
>;
