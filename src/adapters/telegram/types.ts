import type { BindNoticeTarget } from "../../runtime/types.js";
import type { NativeEvent, PublicConnection } from "../types.js";
import type { ConnectNativeSource } from "../types.js";
import type { Api, BotError } from "grammy";
import type { CallbackQuery, Message } from "grammy/types";
import type { Workspace } from "../../office/types.js";
import type { TelegramMessagingBot } from "./bot.js";

export interface TelegramEvent extends NativeEvent {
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

export interface TelegramIntakeMessage extends Pick<
  TelegramEvent,
  "ts" | "text" | "user" | "userName"
> {
  installation: string;
  nativeId: string;
  channel: string;
  direct: boolean;
  date: string;
  thread?: string;
  files: readonly string[];
}
export interface TelegramMessagingBotOptions {
  installIntake?: (
    lookup: (actual: object) => TelegramIntakeMessage | undefined,
  ) => (actual: object) => boolean;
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
