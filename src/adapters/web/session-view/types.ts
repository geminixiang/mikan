import type { PublicConnection } from "../../types.js";
import type { RunEventHub } from "../../../harness/run-events.js";
import type {
  InspectSession,
  TurnJournal,
  MessagingEventHandler,
  MessagingBot,
} from "../../../runtime/types.js";
import type { OfficeAddress, PlatformName } from "../../../office/types.js";
import type { TokenRecord } from "../types.js";

export interface SessionViewInteractiveOptions {
  project?(address: OfficeAddress): boolean;
  connectPublic?: PublicConnection;
  interruptedViewer?: TurnJournal["interruptedViewer"];
  handler: MessagingEventHandler;
  botsByPlatform: Partial<Record<string, MessagingBot>>;
  runEvents: Pick<RunEventHub, "subscribe">;
}

export interface SessionViewToken extends TokenRecord {
  platform: PlatformName;
  platformUserId: string;
  platformUserName?: string;
  conversationId: string;
  sessionKey: string;
  inspectSession: InspectSession;
  current(): Promise<boolean>;
}
