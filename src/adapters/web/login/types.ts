import type { PlatformName } from "../../../types.js";
import type { TokenRecord } from "../types.js";

export type LoginCredentialKind = "api_key" | "oauth";

export interface OAuthService {
  id: string;
  label: string;
  aliases: string[];
  authorizationUrl: string;
  tokenUrl: string;
  scopes: string[];
  clientIdEnvKey: string;
  clientSecretEnvKey: string;
  accessTokenEnvKeys?: string[];
  refreshTokenEnvKey?: string;
  authorizationParams?: Record<string, string>;
}

export interface LinkTokenInput {
  platform: PlatformName;
  platformUserId: string;
  vaultId: string;
  providerId: string;
  conversationId: string;
}

export interface LinkToken extends TokenRecord, LinkTokenInput {}

export type NotifyFn = (platform: string, conversationId: string, message: string) => Promise<void>;
