import type { BindNoticeTarget } from "../../runtime/types.js";
import type { PublicConnection } from "../types.js";
import type { ConnectNativeSource } from "../types.js";
import type { Api, BotError } from "grammy";
import type { CallbackQuery, Message } from "grammy/types";
import type { ConversationEvent } from "../../runtime/types.js";
import type { Workspace } from "../../office/types.js";
import type { TelegramMessagingBot } from "./bot.js";

export interface TelegramEvent extends ConversationEvent {
  type: "message" | "command";
  userName?: string;
}

interface TelegramUpdate {
  update?: { update_id: number };
  message: Message | undefined;
  callbackQuery: CallbackQuery | undefined;
}

export type TelegramUpdateHandler = (ctx: TelegramUpdate) => Promise<void>;

export interface TelegramClient {
  api: Pick<
    Api,
    | "getMe"
    | "setMyCommands"
    | "setMessageReaction"
    | "editMessageText"
    | "editMessageReplyMarkup"
    | "answerCallbackQuery"
    | "sendRichMessage"
    | "sendMessage"
    | "deleteMessage"
    | "sendChatAction"
    | "sendDocument"
    | "getFile"
  > &
    Partial<Pick<Api, "getChat">>;
  catch(errorHandler: (error: BotError) => void): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  command(command: string, handler: TelegramUpdateHandler): unknown;
  on(filter: "message" | "callback_query:data", handler: TelegramUpdateHandler): unknown;
}

export interface TelegramMessagingBotOptions {
  installNoticeTarget?: (bind: BindNoticeTarget) => void;
  connectPublic?: PublicConnection;
  token: string;
  workspace: Workspace;
  client?: TelegramClient;
  onPollingFailure?: (error: Error) => void;
  connectLive?: ConnectNativeSource;
}

export type TelegramResponseBot = Pick<
  TelegramMessagingBot,
  | "getMessagingInfo"
  | "sendTyping"
  | "postPlainMessage"
  | "postReply"
  | "postMessageRaw"
  | "updateMessage"
  | "deleteMessageRaw"
  | "logBotResponse"
  | "uploadFile"
  | "addReaction"
>;
