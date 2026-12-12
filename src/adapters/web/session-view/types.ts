import type { PublicConnection } from "../../types.js";
import type { RunEventHub } from "../../../harness/run-events.js";
import type {
  InspectSession,
  MessagingEventHandler,
  MessagingBot,
} from "../../../runtime/types.js";
import type { PlatformName } from "../../../office/types.js";
import type { TokenRecord } from "../types.js";

export interface SessionViewInteractiveOptions {
  connectPublic?: PublicConnection;
  handler: MessagingEventHandler;
  botsByPlatform: Partial<Record<string, MessagingBot>>;
  runEvents: Pick<RunEventHub, "subscribe">;
}

export interface SessionViewItem {
  kind: "user" | "assistant" | "tool" | "system";
  title: string;
  body?: string;
  meta?: string;
  tone?: "default" | "ok" | "err" | "muted";
  entryId?: string;
}

export interface SessionViewModel {
  sessionId: string;
  sessionKey: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  entryCount: number;
  items: SessionViewItem[];
}

export interface SessionViewToken extends TokenRecord {
  platform: PlatformName;
  platformUserId: string;
  platformUserName?: string;
  conversationId: string;
  sessionKey: string;
  inspectSession: InspectSession;
  current(): Promise<boolean>;
  load(): Promise<SessionViewModel>;
}
