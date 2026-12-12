import type { Person } from "../../identity/types.js";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";

import type { Workspace } from "../../office/types.js";
import type {
  HandleCompactCommandOptions,
  MessagingInfo,
  MessagingBot,
  RunnerCacheControl,
} from "../../runtime/types.js";
import type { CompactOutcome, SessionViewTokenStoreLike } from "../../harness/types.js";
import type { OfficeAddress, PlatformName } from "../../office/types.js";
import type { AdminTokenCreateOptions } from "../web/admin/types.js";

interface CommandArgSpec {
  name: string;
  description: string;
  required: boolean;
}

export interface SlackSlashRoute {
  includeText?: boolean;
  thread?: boolean;
  privateCommand?: boolean;
}

export interface CommandManifestEntry {
  name: string;
  description: string;
  aliases?: readonly string[];
  arg?: CommandArgSpec;
  bare?: boolean;
  magicWord?: boolean;
  slackCommand?: string;
  slackRoute?: SlackSlashRoute;
  discord?: boolean;
  telegramMenu?: { description?: string };
  telegramCommand?: boolean;
}

interface AdminTokenStoreLike {
  create(options: AdminTokenCreateOptions): { token: string };
}

interface CommandRuntimeBridge extends RunnerCacheControl {
  handleCompactCommand(options: HandleCompactCommandOptions): Promise<CompactOutcome>;
}

export interface CommandServices {
  issueSessionLink?(): string | undefined;
  settings?: {
    readModel(): { provider: string; model: string; thinkingLevel: ModelThinkingLevel };
    applyModel(provider: string, model: string, thinkingLevel?: ModelThinkingLevel): boolean;
    autoReply(): "on" | "off" | "jev";
  };
  workspace: Workspace;
  runtime?: CommandRuntimeBridge;
  sessionViewTokenStore: SessionViewTokenStoreLike;
  openDesktop?(): Promise<{ token: string } | "outdated-image" | "stopped">;
  adminTokenStore: AdminTokenStoreLike;
  portalBaseUrl?: string;
}

export interface CommandContext {
  bot: MessagingBot;
  responder: {
    setTyping(value: boolean): Promise<void>;
    setWorking(value: boolean): Promise<void>;
    respondDiagnostic(text: string, options?: { style?: "muted" | "error" }): Promise<void>;
  };
  platform: PlatformName;
  address: OfficeAddress;
  platformUserId: string;
  platformUserName?: string;
  conversationId: string;
  sessionKey: string;
  commandText: string;
  privateConversation: boolean;
  directConversation: boolean;
  verifiedMessage: boolean;
  owner?: Person;
  messagingInfo: MessagingInfo;
  services: CommandServices;
}

export interface CommandHandler {
  tryHandle(context: CommandContext): Promise<boolean>;
}

export interface ModelRegistry {
  find(provider: string, modelId: string): Model<Api> | undefined;
}

export interface ParsedModelCommand {
  provider?: string;
  model?: string;
  modelCandidate?: string;
  thinkingLevelCandidate?: string;
  thinkingLevel?: ModelThinkingLevel;
  error?: "invalid_spec";
}
