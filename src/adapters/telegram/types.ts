import type { NativeChatOptions, NativeEvent } from "../types.js";
import type { Api, BotError } from "grammy";
import type { CallbackQuery, Message } from "grammy/types";
import type { TelegramMessagingBot } from "./bot.js";

export interface TelegramEvent extends NativeEvent {
  type: "message" | "command";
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

export interface TelegramMessagingBotOptions extends NativeChatOptions<TelegramClient> {
  onPollingFailure?: (error: Error) => void;
}

export type TelegramResponseBot = Pick<
  TelegramMessagingBot,
  | "getMessagingInfo"
  | "sendTyping"
  | "postReply"
  | "postMessageRaw"
  | "updateMessage"
  | "deleteMessageRaw"
  | "uploadFile"
  | "addReaction"
>;
