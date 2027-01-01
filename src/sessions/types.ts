import type { PersonalEventWrite } from "../events/types.js";
import type { Message, Models, Usage } from "@earendil-works/pi-ai";
import type {
  Conversation,
  ToolRegistration,
  Harness,
  HarnessOptions,
  HarnessSettings,
  Registry,
} from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";

export interface SessionHarnessBinding {
  models: Models;
  streamSimple?: Models["streamSimple"];
  env?: HarnessOptions["env"];
  settings?: HarnessSettings;
  onReport?: (error: unknown) => void;
}

export interface AttachedSessionHarness {
  harness: Harness;
  conversation: Conversation;
  registry: Registry;
  extensionName: string;
  providerSessionId: string;
}

export interface SessionContext {
  messages: Message[];
}

interface SessionEntryBase {
  id: string;
  timestamp: number;
}

export interface ChatHistoryMessageIdentity {
  messageId: string | null;
}

interface SessionMessageEntry extends SessionEntryBase {
  type: "message";
  message: Message;
  history?: ChatHistoryMessageIdentity;
}

interface SessionCustomEntry extends SessionEntryBase {
  type: "custom";
  customType: string;
  data?: JsonValue;
}

interface SessionCompactionEntry extends SessionEntryBase {
  type: "compaction";
  summary: string;
}

export type SessionEntry = SessionMessageEntry | SessionCustomEntry | SessionCompactionEntry;

export type SessionRunStatus = "completed" | "aborted" | "failed";

export interface SessionExecution {
  open: boolean;
}

export interface SessionSpend {
  usage: Usage;
  updatedAt: number;
}

export interface SessionInspection {
  getEntries(): Promise<SessionEntry[]>;
  getSessionName(): Promise<string | undefined>;
  buildSessionContext(): Promise<SessionContext>;
}

export interface TaskFence {
  readonly schedule?: (task: number) => PersonalEventWrite;
  otherTool?(): void;
  onRecoveryRefused?(): void;
  readonly personalContext?: string;
  readonly googleCloudMcp?: boolean;
  readonly personalTools?: readonly ToolRegistration[];
  openOwnerMcp?(): Promise<
    | {
        tools: readonly ToolRegistration[];
        instructions?: string;
        close(): Promise<void>;
      }
    | undefined
  >;
  readonly workId: string;
  readonly instance: string;
  readonly conversation: number;
  readonly resume: boolean;
  current(): boolean;
  claim(task: number, digest: string): string;
  acknowledge(task: number, digest: string): boolean;
}
export interface SessionListing {
  key: string;
  id: string;
  createdAt: number;
  root: boolean;
  parentSessionId: string | undefined;
  forkEntryId: string | undefined;
}

export type ImportedSessionEntry =
  | { type: "message"; message: Message; history?: ChatHistoryMessageIdentity }
  | { type: "compaction"; summary: string; timestamp: number }
  | { type: "custom"; customType: string; data: unknown; timestamp: number };

export interface ImportedSession {
  key: string;
  id: string;
  createdAt: number;
  root: boolean;
  name: string | undefined;
  entries: ImportedSessionEntry[];
}
