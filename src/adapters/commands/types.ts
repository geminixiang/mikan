import type { Person } from "../../identity/types.js";
import type { SlackAutoReplyMode } from "../../settings/types.js";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";

import type {
  ConversationResponder,
  HandleCompactCommandOptions,
  MessagingInfo,
  MessagingBot,
  RunnerCacheControl,
} from "../../runtime/types.js";
import type { CompactOutcome } from "../../harness/types.js";
import type { OfficeAddress, PlatformName } from "../../office/types.js";
import type { AdminTokenCreateOptions } from "../web/admin/types.js";

interface CommandArgSpec {
  name: string;
  description: string;
  required: boolean;
}

interface SlackSlashRoute {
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

export type DesktopResult = { token: string } | "outdated-image" | "stopped";

export interface CommandServices {
  issueSessionLink?(): string | undefined;
  settings?: {
    readModel(): { provider: string; model: string; thinkingLevel: ModelThinkingLevel };
    applyModel(provider: string, model: string, thinkingLevel?: ModelThinkingLevel): boolean;
    autoReply(): SlackAutoReplyMode;
  };
  runtime?: CommandRuntimeBridge;
  openDesktop?(): Promise<DesktopResult>;
  adminTokenStore: AdminTokenStoreLike;
  portalBaseUrl?: string;
}

export interface CommandContext {
  bot: MessagingBot;
  responder: Pick<ConversationResponder, "setTyping" | "setWorking" | "respondDiagnostic">;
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
