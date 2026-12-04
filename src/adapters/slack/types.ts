import type { AppsManifestUpdateArguments, WebClient } from "@slack/web-api";
import type { Attachment, ConversationKind, OfficeAddress } from "../../types.js";
import type { Workspace } from "../../office/types.js";
import type { SlackMessagingBot } from "./bot.js";

export interface SlackWebApi {
  auth: Pick<WebClient["auth"], "test">;
  chat: Pick<WebClient["chat"], "postMessage" | "postEphemeral" | "update" | "delete">;
  conversations: Pick<WebClient["conversations"], "open" | "history" | "replies" | "list">;
  users: Pick<WebClient["users"], "list">;
  reactions: Pick<WebClient["reactions"], "add">;
  files: Pick<WebClient["files"], "uploadV2">;
  apiCall: WebClient["apiCall"];
}

export interface SlackSocketEventArgs {
  ack: () => Promise<void>;
  event?: unknown;
  body?: unknown;
}

export interface SlackSocketConnection {
  on(event: string, listener: (args: SlackSocketEventArgs) => unknown): unknown;
  start(): Promise<unknown>;
  disconnect(): Promise<void>;
}

export interface SlackMessagingBotOptions {
  appToken: string;
  botToken: string;
  workspace: Workspace;
  webApi?: SlackWebApi;
  socket?: SlackSocketConnection;
  fetch?: typeof fetch;
}

export type SlackResponderBot = Pick<
  SlackMessagingBot,
  | "getUser"
  | "getMessagingInfo"
  | "postMessage"
  | "postInThread"
  | "postInThreadBlocks"
  | "updateMessage"
  | "deleteMessage"
  | "logBotResponse"
  | "tryReserveStreamStart"
  | "startMessageStream"
  | "appendMessageStream"
  | "stopMessageStream"
  | "uploadFile"
  | "addReaction"
  | "setAssistantStatus"
>;

export interface SlackEvent {
  address: OfficeAddress;
  type: "mention" | "dm";
  conversationKind: ConversationKind;
  channel: string;
  ts: string;
  thread_ts?: string;
  user: string;
  text: string;
  files?: Array<{ name?: string; url_private_download?: string; url_private?: string }>;
  attachments?: Attachment[];
  sessionKey?: string;
  requestId?: string;
}

export interface SlackIncomingDispatch {
  event: SlackEvent & { sessionKey: string };
  ack: () => void;
  preStartupLogPrefix: string;
  isAddressed: () => Promise<boolean>;
  magicWordAddressed?: boolean;
}

export interface SlackUser {
  id: string;
  userName: string;
  displayName: string;
  isBot?: boolean;
}

export interface SlackChannel {
  id: string;
  name: string;
  isPrivate?: boolean;
  isExternallyShared?: boolean;
}

export interface SlackAdapterOptions {
  initialMessageTs?: string;
  replyMode?: "top-level" | "thread";
}

export type SlackSessionRef =
  | { kind: "channel"; channelId: string }
  | { kind: "thread"; channelId: string; threadTs: string };

export interface SlackAdapterSessionPlan {
  sessionKey: string;
  rootTs?: string;
  initialMessageTs?: string;
  isThreaded: boolean;
}

export interface SlackEventAnchorRunPlan<T = SlackEvent> {
  event: T;
  initialMessageTs?: string;
}

export interface SlackBlockAction {
  action_id: string;
  block_id?: string;
  type?: string;
  value?: string;
  selected_option?: { text?: { text?: string }; value?: string };
  selected_options?: Array<{ text?: { text?: string }; value?: string }>;
}

export interface SlackBlockActionBody {
  actions?: SlackBlockAction[];
  container?: { channel_id?: string; thread_ts?: string; message_ts?: string };
  message?: { ts?: string; text?: string; blocks?: object[] };
  user?: { id?: string; username?: string; name?: string };
}

export interface PlatformSlackOps {
  postBlocks(
    conversationId: string,
    args: { text: string; blocks: object[]; threadTs?: string },
  ): Promise<{ ts: string }>;
  updateBlocks(
    conversationId: string,
    args: { ts: string; text: string; blocks: object[]; threadTs?: string },
  ): Promise<void>;
  ownsBlockKitMessage(conversationId: string, ts: string, threadTs?: string): boolean;
  resolveMentions(text: string): string;
}

export interface SlackBlockKitOps {
  postBlocks(args: { text: string; blocks: object[] }): Promise<{ ts: string }>;
  updateBlocks(args: { ts: string; text: string; blocks: object[] }): Promise<void>;
  resolveMentions(text: string): string;
}

export type SlackAppManifest = AppsManifestUpdateArguments["manifest"];

export interface SlackAppCustomization {
  display_information?: {
    name?: string;
    description?: string;
    long_description?: string;
    background_color?: string;
  };
}

export interface SlackConfigTokens {
  token: string;
  refreshToken: string;
}

export interface SlackAppApi {
  rotate(refreshToken: string): Promise<SlackConfigTokens & { userId: string }>;
  export(token: string, appId: string): Promise<unknown>;
  update(
    token: string,
    appId: string,
    manifest: SlackAppManifest,
  ): Promise<{ permissionsUpdated: boolean }>;
  create(token: string, manifest: SlackAppManifest): Promise<{ appId: string; installUrl: string }>;
  delete(token: string, appId: string): Promise<void>;
}

export interface SlackBotApi {
  appId(): Promise<string>;
  scopes(): Promise<string[]>;
  directMessage(userId: string, text: string): Promise<void>;
}

export type SlackAppSyncResult =
  | { status: "no-token" }
  | { status: "failed"; reason: string }
  | { status: "unchanged"; appId: string }
  | { status: "updated"; appId: string; missingScopes: string[] };
