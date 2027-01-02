import type { OfficeEventStore } from "../../../events/index.js";
import type { MessagingBot } from "../../../runtime/types.js";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { AdminOfficeScope, OfficeAddress, PlatformName } from "../../../office/types.js";
import type { TokenRecord } from "../types.js";
import type { InMemoryAdminTokenStore } from "./portal.js";

type Applied = { ok: true; runtimeSwitched: boolean | null } | { ok: false };

export interface AdminServices {
  project?(address: OfficeAddress): boolean;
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
    list(bearer: string): ReturnType<OfficeEventStore["listSummaries"]>;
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
    replyMode(bearer: string, value: "top-level" | "thread"): Applied;
  };
  botsByPlatform?: Partial<Record<PlatformName, MessagingBot>>;
}

export interface AdminTokenCreateOptions {
  platform: PlatformName;
  platformUserId: string;
  conversationId: string;
  platformUserName?: string;
}

export interface AdminToken extends TokenRecord, AdminTokenCreateOptions {}
