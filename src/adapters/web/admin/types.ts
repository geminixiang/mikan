import type { MessagingBot } from "../../../runtime/types.js";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { PlatformName } from "../../../office/types.js";
import type { AdminOfficeScope } from "../../../office/types.js";
import type { TokenRecord } from "../types.js";
import type { InMemoryAdminTokenStore } from "./portal.js";

type Applied = { ok: true; runtimeSwitched: boolean | null } | { ok: false };

export interface AdminServices {
  withAdminOffice<T>(bearer: string, use: (scope: AdminOfficeScope) => T): T;
  mutateSkill: (
    bearer: string,
    directory: string,
    change: { action: "save"; content: string } | { action: "delete" },
  ) => boolean;
  readOffice: (bearer: string) => {
    provider?: string;
    model?: string;
    thinkingLevel?: string;
    slack?: { replyMode?: string };
    patterns: string[];
    visibility: { visibility: "private" | "public"; source: "platform" | "override" | "unknown" };
  };
  issueSessionLink?: (bearer: string) => Promise<string | undefined>;
  describeSkills(
    documents: readonly { ref: string; text: string }[],
    patterns: string[],
  ): {
    skills: {
      name: string;
      description: string;
      source: string;
      directory: string;
      enabled: boolean;
    }[];
    prompt: { listed: number; total: number; chars: number };
  };
  adminTokenStore: InMemoryAdminTokenStore;
  portalBaseUrl?: string;
  schedules?: {
    list(bearer: string): Promise<EventSummary[]>;
    delete(bearer: string, name: string): Promise<void>;
  };
  officeSettings: {
    skill(bearer: string, directory: string, state: "inherit" | "load" | "unload"): void;
    model(
      bearer: string,
      provider: string,
      model: string,
      thinking?: ModelThinkingLevel,
    ): Applied | undefined;
    visibility(bearer: string, value: "private" | null): Applied;
    replyMode(bearer: string, value: "top-level" | "thread"): Applied;
  };
  botsByPlatform?: Partial<Record<PlatformName, MessagingBot>>;
}

interface EventSummary {
  name: string;
  size: number;
  mtimeMs: number;
  type: string | null;
  officePlatform: string;
  officeConversationId: string;
  platform: string | null;
  conversationId: string | null;
  text: string | null;
  at: string | null;
  schedule: string | null;
  timezone: string | null;
}

export interface AdminTokenCreateOptions {
  platform: PlatformName;
  platformUserId: string;
  conversationId: string;
  platformUserName?: string;
}

export interface AdminToken extends TokenRecord {
  platform: PlatformName;
  platformUserId: string;
  platformUserName?: string;
  conversationId: string;
}
