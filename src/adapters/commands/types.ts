import type { Person } from "../../identity/types.js";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";

import type { Workspace } from "../../office/types.js";
import type { DockerContainerManager } from "../../sandbox/provisioner.js";
import type {
  ConversationContext,
  HandleCompactCommandOptions,
  HandleNewCommandOptions,
  MessagingInfo,
  MessagingBot,
  RunnerCacheControl,
} from "../../runtime/types.js";
import type {
  CompactOutcome,
  SessionViewTokenStoreLike,
  OpenDesktop,
} from "../../harness/types.js";
import type { OfficeAddress, PlatformName } from "../../office/types.js";
import type { DesktopTokenStoreLike } from "../web/types.js";
import type { CredentialFamily, VaultManager } from "../../vault/types.js";
import type { AdminTokenCreateOptions } from "../web/admin/types.js";
import type { LinkTokenInput } from "../web/login/types.js";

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

interface LinkTokenStoreLike {
  create(input: LinkTokenInput): { token: string };
}

interface AdminTokenStoreLike {
  create(options: AdminTokenCreateOptions): { token: string };
}

interface CommandRuntimeBridge extends RunnerCacheControl {
  handleNewCommand(options: HandleNewCommandOptions): Promise<void>;
  handleCompactCommand(options: HandleCompactCommandOptions): Promise<CompactOutcome>;
}

export interface CommandServices {
  workspace: Workspace;
  runtime?: CommandRuntimeBridge;
  vaultManager: VaultManager;
  provisioner?: DockerContainerManager;
  linkTokenStore: LinkTokenStoreLike;
  sessionViewTokenStore: SessionViewTokenStoreLike;
  desktopTokenStore?: DesktopTokenStoreLike;
  openDesktop?: OpenDesktop;
  adminTokenStore: AdminTokenStoreLike;
  portalBaseUrl?: string;
}

export interface CommandContext {
  resetCurrentSession?: () => Promise<void>;
  bot: MessagingBot;
  responder: ConversationContext["responder"];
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

export type ParsedLoginCommand =
  | { action: "setup" }
  | { action: "forget"; family: CredentialFamily };
