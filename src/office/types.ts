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
  office(address: OfficeAddress, personalContext?: string): Office;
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
  bindScheduleRecord(name: string): {
    create(content: string): void;
    replace(content: string): void;
  };
  receiveFiles(items: readonly IncomingAttachment[]): Promise<SavedAttachments>;
  ensure(): string;
}

export type PlatformChannelKind = "public_channel" | "private_channel" | "im" | "external";

declare const projectionBrand: unique symbol;
export type WorkspaceProjection = Readonly<{ [projectionBrand]: true }>;

export type ConversationKind = "direct" | "shared";

export type PlatformName = "slack" | "discord" | "telegram" | "github";

interface BrowserEntry {
  name: string;
  kind: "dir" | "file";
  size: number;
  mtime: number;
}
export interface AdminOfficeScope {
  workspaceBrowser(): {
    list(relativeDir: string): readonly BrowserEntry[];
    preview(relativePath: string): { bytes: Buffer; contentType: string; mtime: number };
  };
}

export interface ScheduleScan<T> {
  readonly records: readonly T[];
  readonly accessDenied: boolean;
}

export type OfficeScheduleScan<T> = ScheduleScan<T> | { readonly leafReadDenied: unknown };

export interface OfficeAddress {
  readonly platform: PlatformName;
  readonly conversationId: string;
}

export type OfficeKey = string & { readonly __brand: "OfficeKey" };

export interface OfficeRecord {
  readonly installation?: number;
  readonly login?: string;
  readonly platform: PlatformName;
  readonly conversationId: string;
  readonly recordedAt: string;
}

export interface OfficeRegistryState {
  readonly version: 1;
  readonly offices: readonly OfficeRecord[];
}

export type WorkspaceVisibility = "public" | "private";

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

export interface IncomingAttachment {
  name: string;
  nativeId?: string;
  timestampMs?: number;
  download(destPath: string): Promise<void>;
}

export interface PersonalInbox {
  personalInbox?: (
    files: readonly IncomingAttachment[],
  ) => Promise<readonly PublishedAttachment[] | undefined>;
}
export interface SavedAttachments {
  readonly saved: readonly PublishedAttachment[];
  readonly failed: readonly Readonly<{ name: string; error: "SAVE_FAILED" }>[];
}

export interface PublishedAttachment {
  readonly name: string;
  readonly workspaceFile: string;
}
