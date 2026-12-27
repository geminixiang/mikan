export type SlackRouting = Readonly<{
  autoReply: "on" | "off" | "jev";
  replyMode: "top-level" | "thread";
}>;
export interface RecentLine {
  ts: string;
  speaker: string;
  text: string;
  isMikan: boolean;
}
import type { BindNoticeTarget } from "../../runtime/types.js";
import type { PublicConnection } from "../types.js";
import type { ConnectNativeSource, NativeDelivery } from "../types.js";
import type { AppsManifestUpdateArguments, WebClient } from "@slack/web-api";
import type { PublishedAttachment, ConversationKind, OfficeAddress } from "../../office/types.js";
import type { IncomingAttachment, SavedAttachments } from "../../office/types.js";
import type { SlackMessagingBot } from "./bot.js";
import type { DmHandoffs } from "./dm-handoff.js";

export interface SlackWebApi {
  auth: Pick<WebClient["auth"], "test">;
  chat: Pick<WebClient["chat"], "postMessage" | "postEphemeral" | "update" | "delete">;
  conversations: Pick<WebClient["conversations"], "open" | "history" | "replies" | "list" | "info">;
  users: Pick<WebClient["users"], "list"> & Partial<Pick<WebClient["users"], "info">>;
  reactions: Pick<WebClient["reactions"], "add">;
  files: Pick<WebClient["files"], "uploadV2">;
  apiCall: WebClient["apiCall"];
}

export interface SlackSocketEventArgs {
  envelope_id?: string;
  ack: (response?: { response_type: "ephemeral"; text: string }) => Promise<void>;
  event?: unknown;
  body?: unknown;
}

export interface SlackSocketConnection {
  on(event: string, listener: (args: SlackSocketEventArgs) => unknown): unknown;
  start(): Promise<unknown>;
  disconnect(): Promise<void>;
}

interface HistoryListing {
  installation: string;
  channels: readonly {
    id: string;
    kind: "direct" | "shared";
    fetch(): Promise<readonly { ts: string; text: string }[]>;
  }[];
}
interface LiveIntakeMessage {
  control?: true;
  verifiedSlackFileShare?: true;
  interaction?: Readonly<Record<string, unknown>>;
  date?: string;
  directPeer?: string;
  botId?: string;
  appId?: string;
  subtype?: string;
  installation: string;
  channel: string;
  ts: string;
  thread?: string;
  text: string;
  user: string;
  userName?: string;
  displayName?: string;
  files: readonly string[];
  items?: readonly IncomingAttachment[];
  bot: boolean;
}
import type { bindSlackReceiptJournal } from "./receipts.js";
export interface SlackMessagingBotOptions {
  handoff?: Pick<ConstructorParameters<typeof DmHandoffs>[0], "pull">;
  installHost?: InstallHost;
  channelStreams?: {
    opened(team: string, bot: string, channel: string, ts: string): void;
    closed(team: string, bot: string, channel: string, ts: string): void;
    pending(team: string, bot: string): { channel: string; ts: string }[];
  };
  claimPersonalSlash?(installation: string, occurrence: string): boolean;
  receiptJournal: ReturnType<typeof bindSlackReceiptJournal>;
  installReplyHistory?: (
    lookup: (proof: object) =>
      | {
          target: object;
          installation: string;
          channel: string;
          ts: string;
          thread?: string;
          suggestions?: readonly string[];
        }
      | undefined,
  ) => (proof: object) => { append(text: string): void };
  installIntake?: (
    lookup: (actual: object) => LiveIntakeMessage | undefined,
  ) => <T>(
    actual: object,
    decide: (scope: {
      routing: SlackRouting;
      stageFiles(): Promise<SavedAttachments>;
      requestState(): Promise<"unseen" | "admitted" | "answered">;
      append(): void;
      readRecent(): readonly RecentLine[];
    }) => Promise<T>,
  ) => Promise<T>;
  installHistory?: (
    source: () => HistoryListing | undefined,
  ) => () => AsyncIterable<{ appendFetched(): Promise<number> }>;
  installJoinedHistory?: SlackMessagingBotOptions["installHistory"];
  installNoticeTarget?: (bind: BindNoticeTarget) => void;
  connectPublic?: PublicConnection;
  appToken: string;
  botToken: string;
  webApi?: SlackWebApi;
  socket?: SlackSocketConnection;
  fetch?: typeof fetch;
  connectLive?: ConnectNativeSource;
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
  attachments?: PublishedAttachment[];
  sessionKey?: string;
  requestId?: string;
}

export interface SlackRawMessage {
  text?: string;
  channel?: string;
  user?: string;
  ts?: string;
  thread_ts?: string;
  channel_type?: string;
  subtype?: string;
  bot_id?: string;
  app_id?: string;
  username?: string;
  bot_profile?: { id?: string; app_id?: string; name?: string; real_name?: string };
  blocks?: unknown[];
  attachments?: unknown[];
  files?: Array<{ name: string; url_private_download?: string; url_private?: string }>;
  reply_count?: number;
}

export type SlackInputDelivery = "live" | "history";

export interface SlackInput {
  id: string;
  channel: string;
  ts: string;
  thread: string | undefined;
  delivery: SlackInputDelivery;
  kind: "message" | "join";
  sender: "human" | "mikan" | "bot";
  authority: "own_message" | undefined;
  user: string | undefined;
  text: string;
  mentionsMe: boolean;
  direct: boolean;
  message: SlackRawMessage;
}

export type SlackInputDecision = SlackReceiptDecision | "judge";

export type SlackReceiptDecision = "run" | "stop" | "record";

export type SlackReceiptClaim = "new" | "resumed";

export interface SlackReceiptFacts {
  id: string;
  ts: string;
  thread?: string;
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
  peer?: string;
}

export interface SlackAdapterOptions {
  history?: {
    post<T>(send: () => Promise<T>): Promise<T>;
    finish(text: string, id: string, suggestions?: readonly string[]): void;
  };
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
  action_ts?: string;
  block_id?: string;
  type?: string;
  value?: string;
  selected_option?: { text?: { text?: string }; value?: string };
  selected_options?: Array<{ text?: { text?: string }; value?: string }>;
}

export interface SlackBlockActionBody {
  channel?: { id?: string };
  trigger_id?: string;
  actions?: SlackBlockAction[];
  container?: { channel_id?: string; thread_ts?: string; message_ts?: string };
  message?: { ts?: string; text?: string; blocks?: object[] };
  user?: { id?: string; username?: string; name?: string };
}

export interface ToolBlockTarget {
  readonly installation: string;
  readonly channel: string;
  readonly thread: string | undefined;
}
export interface SlackToolInvocation {
  readonly platformName: string;
  readonly blockKit?: ToolBlockTarget & {
    confirmed(ts: string): void;
    owns(ts: string): boolean;
  };
}
export interface PlatformSlackOps {
  postBlocks(
    store: ToolBlockTarget,
    args: { text: string; blocks: object[] },
  ): Promise<{ ts: string }>;
  updateBlocks(
    store: ToolBlockTarget,
    args: { ts: string; text: string; blocks: object[] },
  ): Promise<void>;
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
export type InstallRoute = Readonly<{
  installation: string;
  channel: string;
  thread: string | null;
  owner: string;
  occurrence: string;
}>;
export type InstallTarget = InstallRoute &
  Parameters<NonNullable<NativeDelivery["offerInstall"]>>[0];
export interface InstallReview {
  account: string;
  generation: string;
  label: string;
  digest: string;
  manifestDigest: string;
}
export interface InstallHost<Reviewed extends InstallReview = InstallReview> {
  available(): boolean;
  review(target: InstallTarget): Reviewed | string;
  dispatch(
    target: InstallTarget,
    approved: Reviewed,
    report: (text: string) => Promise<void>,
  ): void;
}
