import type { openBlockKitStore } from "./blockkit-store.js";
export type SlackBlockKitScope = ReturnType<typeof openBlockKitStore>;

declare const sessionStorageBrand: unique symbol;
export type BoundSessionStorage = Readonly<{ [sessionStorageBrand]: true }>;

export interface GithubConversationRef {
  owner: string;
  repo: string;
  number: number;
}

export interface Workspace {
  readonly root: string;
  readonly stateDir: string;
  readonly memoryPath: string;
  readonly skillsDir: string;
  readonly reservedNames: ReadonlySet<string>;
  office(address: OfficeAddress): Office;
}

import type { pinEventRecordRoot } from "./registered-file.js";
export type BoundEventFiles = ReturnType<ReturnType<typeof pinEventRecordRoot>["bind"]>;
export interface Office {
  eventFiles(): BoundEventFiles;
  readonly address: OfficeAddress;
  readonly key: OfficeKey;
  readonly dir: string;
  readonly memoryPath: string;
  readonly skillsDir: string;
  readonly sessionsPath: string;
  readonly attachmentsDir: string;
  readonly logPath: string;
  readonly stateDir: string;
  readonly workspace: Workspace;
  receiveFiles(items: readonly IncomingAttachment[]): Promise<SavedAttachments>;
  ensure(): string;
}

declare const projectionBrand: unique symbol;
export type WorkspaceProjection = Readonly<{ [projectionBrand]: true }>;

export type ConversationKind = "direct" | "shared";
export type BindInstallation = (
  address: OfficeAddress,
  installation: string,
  kind: ConversationKind,
) => (() => boolean) | undefined;

export type PlatformName = "slack" | "discord" | "telegram" | "github";

import type { Browser } from "../infrastructure/workspace-browser.js";
export interface AdminOfficeScope {
  workspaceBrowser(): Browser;
}

export interface UnsafeScheduleFile {
  readonly path: string;
  readonly reason: string;
}

export interface ScheduleScan<T> {
  readonly records: readonly T[];
  readonly accessDenied: boolean;
  readonly unsafe: readonly UnsafeScheduleFile[];
}

export type OfficeScheduleScan<T> = ScheduleScan<T> | { readonly leafReadDenied: unknown };

export interface OfficeAddress {
  readonly platform: PlatformName;
  readonly conversationId: string;
}

export type OfficeKey = string & { readonly __brand: "OfficeKey" };

export interface OfficeRecord extends OfficeAddress {
  readonly installation?: number;
  readonly login?: string;
  readonly recordedAt: string;
}

export interface RunAnswer {
  replyTo: string;
  sessionKey: string;
}

type LoggedAttachment = Readonly<{ name: string; workspaceFile?: string }>;

export interface ConversationLogMessage {
  date?: string;
  ts?: string;
  threadTs?: string;
  replyTo?: string;
  sessionKey?: string;
  user?: string;
  userName?: string;
  displayName?: string;
  text?: string;
  attachments?: LoggedAttachment[];
  isMessagingBot?: boolean;
  platform?: PlatformName;
  slackBlocks?: object[];
  slackInteraction?: Record<string, unknown>;
  suggestions?: readonly string[];
  botId?: string;
  appId?: string;
  subtype?: string;
}

export interface DirectFacts {
  office: { platform: string; conversationId: string };
  installation: string;
  occurrence: string;
  peer: string | null;
  user: string;
  origin: string;
  click?: Readonly<{ channel: string; message: string; actionId: string; value: string }>;
  kind: string;
}

export interface AdmittedFacts {
  office: OfficeAddress;
  occurrence?: string;
  sessionKey?: string;
  installation?: string;
  threadId?: string;
}

import type { openIntakeChat } from "./chat-file.js";
export type ChatTarget = ReturnType<typeof openIntakeChat>["target"];

export interface SettingsInstruction {
  family: "model" | "autoreply";
  args: readonly string[];
  registered(provider: string, model: string): boolean;
  refresh(): boolean;
}

export interface GithubReceipt {
  login: string;
  installation: string;
  ref: GithubConversationRef;
  ts: string;
  text: string;
  user: string;
  date: string;
  bodyEvent: boolean;
  firstContact: boolean;
  skipLog: boolean;
  active(): boolean;
  send(text: string): Promise<{ id: number; issue_url: string }>;
  fetchBody(): Promise<{
    number: number;
    repository_url?: string;
    title: string;
    body: string | null;
    user: { login: string };
  }>;
}
export interface GithubParticipationReceipt {
  conversation: string;
  installation: string;
  login: string;
  control: boolean;
}

interface ChatMessage {
  channel: string;
  ts: string;
  thread?: string;
  text: string;
  user: string;
  userName?: string;
  files: readonly string[];
}

export interface NativeChatMessage extends ChatMessage {
  attachments?: {
    items: readonly IncomingAttachment[];
    bind(read: () => Promise<SavedAttachments>): void;
  };
  sessionKey?: string;
  nativeId: string;
  direct: boolean;
  peer?: string;
  date: string;
}
export interface NativeChatReceipt extends NativeChatMessage {
  installation: string;
  replyId(proof: object): string | undefined;
  active(): boolean;
}

export interface SlackHistoryListing<Entry = ConversationLogMessage> {
  installation: string;
  channels: readonly {
    id: string;
    kind: ConversationKind;
    fetch(): Promise<readonly Entry[]>;
  }[];
}

import type { slackRoutingSnapshot } from "../settings/index.js";
export type SlackRouting = ReturnType<typeof slackRoutingSnapshot>;
export interface SlackRecentLine {
  ts: string;
  speaker: string;
  text: string;
  isMikan: boolean;
}
export const SLACK_SLASH_SUBTYPE = "slash_command";
export interface SlackIntakeMessage extends ChatMessage {
  control?: true;
  verifiedSlackFileShare?: true;
  interaction?: Readonly<Record<string, unknown>>;
  date?: string;
  directPeer?: string;
  botId?: string;
  appId?: string;
  subtype?: string;
  installation: string;
  displayName?: string;
  items?: readonly IncomingAttachment[];
  bot: boolean;
}
export type SlackRequestState = "unseen" | "admitted" | "answered";
export interface SlackIntakeScope {
  routing: SlackRouting;
  stageFiles(): Promise<SavedAttachments>;
  requestState(): Promise<SlackRequestState>;
  append(mode?: "if-missing"): void;
  readRecent(): readonly SlackRecentLine[];
}

export interface SlackQueryBinding {
  source: Readonly<
    Pick<SlackIntakeMessage, "channel" | "ts" | "thread" | "user" | "installation">
  > & {
    actionId?: unknown;
    actionMessage?: unknown;
  };
  check(): void;
  storage<T>(run: (handle: BoundSessionStorage) => Promise<T>): Promise<T>;
}
export interface SlackSend {
  target: object;
  installation: string;
  channel: string;
  ts: string;
  thread?: string;
  suggestions?: readonly string[];
}

export interface IncomingAttachment {
  name: string;
  nativeId?: string;
  timestampMs?: number;
  download(destPath: string): Promise<void>;
}

export interface SavedAttachments {
  readonly saved: readonly PublishedAttachment[];
  readonly failed: readonly Readonly<{ name: string; error: "SAVE_FAILED" }>[];
}

export interface PublishedAttachment {
  readonly name: string;
  readonly workspaceFile: string;
}
