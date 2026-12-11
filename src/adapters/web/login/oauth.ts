import { readEnv } from "../../../env-manifest.js";
import type { OAuthService } from "./types.js";

const DEFAULT_GOOGLE_WORKSPACE_CLI_SCOPES = [
  "https://www.googleapis.com/auth/drive",
  "https://mail.google.com/",
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/chat.messages.create",
];

const DEFAULT_GOOGLE_CLOUD_SDK_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/cloud-platform",
];

const DEFAULT_GITHUB_OAUTH_SCOPES = ["repo", "read:user", "user:email", "read:org", "gist"];

function resolveScopesFromEnv(envKey: string, fallback: string[]): string[] {
  const raw = readEnv(envKey);
  if (!raw) return fallback;

  const scopes = raw.split(/[\s,]+/).filter(Boolean);

  return scopes.length > 0 ? scopes : fallback;
}

function getBuiltinOAuthServices(): OAuthService[] {
  return [
    {
      id: "github",
      label: "GitHub",
      aliases: ["github", "github_oauth", "gh_oauth"],
      authorizationUrl: "https://github.com/login/oauth/authorize",
      tokenUrl: "https://github.com/login/oauth/access_token",
      scopes: resolveScopesFromEnv("GITHUB_OAUTH_SCOPES", DEFAULT_GITHUB_OAUTH_SCOPES),
      clientIdEnvKey: "GITHUB_OAUTH_CLIENT_ID",
      clientSecretEnvKey: "GITHUB_OAUTH_CLIENT_SECRET",
      accessTokenEnvKeys: ["GITHUB_OAUTH_ACCESS_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
      refreshTokenEnvKey: "GITHUB_OAUTH_REFRESH_TOKEN",
    },
    {
      id: "google_workspace_cli",
      label: "Google Workspace CLI",
      aliases: ["google_workspace_cli", "gws", "googleworkspace", "google-workspace-cli"],
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      scopes: resolveScopesFromEnv(
        "GOOGLE_WORKSPACE_CLI_OAUTH_SCOPES",
        DEFAULT_GOOGLE_WORKSPACE_CLI_SCOPES,
      ),
      clientIdEnvKey: "GOOGLE_WORKSPACE_CLI_CLIENT_ID",
      clientSecretEnvKey: "GOOGLE_WORKSPACE_CLI_CLIENT_SECRET",
      authorizationParams: {
        access_type: "offline",
        include_granted_scopes: "true",
        prompt: "consent",
      },
    },
    {
      id: "google_cloud_sdk",
      label: "Google Cloud SDK (gcloud)",
      aliases: ["google_cloud_sdk", "gcloud", "google-cloud-sdk", "google_cloud", "gcp"],
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      scopes: resolveScopesFromEnv(
        "GOOGLE_CLOUD_SDK_OAUTH_SCOPES",
        DEFAULT_GOOGLE_CLOUD_SDK_SCOPES,
      ),
      clientIdEnvKey: "GOOGLE_CLOUD_SDK_CLIENT_ID",
      clientSecretEnvKey: "GOOGLE_CLOUD_SDK_CLIENT_SECRET",
      authorizationParams: {
        access_type: "offline",
        include_granted_scopes: "true",
        prompt: "consent",
      },
    },
  ];
}

export function getOAuthServices(): OAuthService[] {
  return getBuiltinOAuthServices();
}

export function resolveOAuthService(input: string): OAuthService | undefined {
  const normalized = input.trim().toLowerCase();
  if (!normalized) return undefined;
  return getOAuthServices().find(
    (service) => service.id === normalized || service.aliases.includes(normalized),
  );
}
