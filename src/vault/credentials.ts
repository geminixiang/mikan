import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { readEnv } from "../env-manifest.js";
import type { CredentialFamily, CredentialSource, VaultManager } from "./types.js";

export const CREDENTIAL_FAMILIES: readonly CredentialFamily[] = [
  {
    id: "github",
    label: "GitHub",
    envKeys: [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GITHUB_OAUTH_ACCESS_TOKEN",
      "GITHUB_OAUTH_REFRESH_TOKEN",
    ],
    oauthServiceId: "github",
  },
  {
    id: "google_workspace_cli",
    label: "Google Workspace",
    envKeys: [],
    files: [{ relativePath: "gws.json", envKeys: ["GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE"] }],
    oauthServiceId: "google_workspace_cli",
  },
  {
    id: "google_cloud_sdk",
    label: "Google Cloud",
    envKeys: [],
    files: [
      {
        relativePath: "gcloud-adc.json",
        envKeys: ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"],
      },
    ],
    oauthServiceId: "google_cloud_sdk",
  },
  { id: "sentry", label: "Sentry", envKeys: ["SENTRY_AUTH_TOKEN", "SENTRY_ORG", "SENTRY_PROJECT"] },
  { id: "openai", label: "OpenAI", envKeys: ["OPENAI_API_KEY"] },
  { id: "anthropic", label: "Anthropic", envKeys: ["ANTHROPIC_API_KEY"] },
  { id: "gemini", label: "Gemini", envKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  { id: "openrouter", label: "OpenRouter", envKeys: ["OPENROUTER_API_KEY"] },
  {
    id: "vercel",
    label: "Vercel",
    envKeys: ["VERCEL_TOKEN", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID"],
  },
  {
    id: "cloudflare_wrangler",
    label: "Cloudflare",
    envKeys: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
  },
];

const LOGIN_SECRET_ENV: Readonly<Record<string, string>> = {
  slack: "SLACK_BOT_TOKEN",
  telegram: "TELEGRAM_BOT_TOKEN",
  discord: "DISCORD_BOT_TOKEN",
};

const LOGIN_MARKER_PREFIX = "MIKAN_LOGIN_";

export function loginMarkerKey(family: CredentialFamily): string {
  return `${LOGIN_MARKER_PREFIX}${family.id.toUpperCase()}`;
}

export function isReservedKey(key: string): boolean {
  if (key.startsWith(LOGIN_MARKER_PREFIX)) return true;
  return CREDENTIAL_FAMILIES.some((family) =>
    (family.files ?? []).some((file) => file.envKeys.includes(key)),
  );
}

export function familyOfKey(key: string): CredentialFamily {
  const family = CREDENTIAL_FAMILIES.find((entry) => entry.envKeys.includes(key));
  return family ?? { id: `env_${key.toLowerCase()}`, label: key, envKeys: [key] };
}

export function familyNamed(name: string): CredentialFamily | undefined {
  const family = CREDENTIAL_FAMILIES.find((entry) => entry.id === name.toLowerCase());
  return family ?? (/^[A-Z_][A-Z0-9_]*$/.test(name) ? familyOfKey(name) : undefined);
}

function runFamilies(shared: Record<string, string>, sender: Record<string, string>) {
  const families = new Map(CREDENTIAL_FAMILIES.map((family) => [family.id, family]));
  const keys = [
    ...Object.keys(shared),
    ...Object.keys(sender).filter((key) => sender[loginMarkerKey(familyOfKey(key))]),
  ];
  for (const family of keys.filter((key) => !isReservedKey(key)).map(familyOfKey)) {
    families.set(family.id, family);
  }
  return [...families.values()];
}

type VaultReader = Pick<VaultManager, "resolve" | "readFile">;

interface FamilyMaterial {
  env: Record<string, string>;
  files: Record<string, string>;
}

function materialOf(vault: VaultReader, vaultKey: string, family: CredentialFamily) {
  const env = vault.resolve(vaultKey)?.env ?? {};
  const material: FamilyMaterial = { env: {}, files: {} };
  for (const key of family.envKeys) if (env[key]) material.env[key] = env[key];
  for (const { relativePath } of family.files ?? []) {
    const content = vault.readFile(vaultKey, relativePath);
    if (content) material.files[relativePath] = content;
  }
  return material;
}

function isEmpty(material: FamilyMaterial): boolean {
  return Object.keys(material.env).length + Object.keys(material.files).length === 0;
}

function loginMac(owner: string, vaultKey: string, family: CredentialFamily, m: FamilyMaterial) {
  const secret = readEnv(LOGIN_SECRET_ENV[owner.split("/")[0] ?? ""] ?? "");
  if (!secret) return undefined;
  const key = Buffer.from(hkdfSync("sha256", secret, "", "mikan credential login v1", 32));
  const fields = [owner, vaultKey, family.id, JSON.stringify(Object.entries(m.env).toSorted())];
  fields.push(JSON.stringify(Object.entries(m.files).toSorted()));
  return createHmac("sha256", key).update(fields.join("\0")).digest();
}

export function verifiedOwner(
  vault: VaultReader,
  vaultKey: string,
  family: CredentialFamily,
): string | undefined {
  const marker = vault.resolve(vaultKey)?.env[loginMarkerKey(family)];
  const separator = marker?.lastIndexOf("#") ?? -1;
  if (!marker || separator <= 0) return undefined;
  const owner = marker.slice(0, separator);
  const material = materialOf(vault, vaultKey, family);
  const expected = isEmpty(material) ? undefined : loginMac(owner, vaultKey, family, material);
  const given = Buffer.from(marker.slice(separator + 1), "base64url");
  if (!expected || expected.length !== given.length) return undefined;
  return timingSafeEqual(expected, given) ? owner : undefined;
}

export interface PersonalCredentialWrite {
  vaultKey: string;
  owner: string;
  family: CredentialFamily;
  env: Record<string, string>;
  files: Record<string, string>;
}

export function writePersonalCredentials(vault: VaultManager, write: PersonalCredentialWrite) {
  const { vaultKey, owner, family } = write;
  for (const [relativePath, content] of Object.entries(write.files)) {
    vault.upsertFile(vaultKey, relativePath, content);
  }
  vault.upsertEnv(vaultKey, write.env, [loginMarkerKey(family)]);
  const mac = loginMac(owner, vaultKey, family, materialOf(vault, vaultKey, family));
  if (!mac) throw new Error(`No ${LOGIN_SECRET_ENV[owner.split("/")[0] ?? ""]} to sign logins`);
  vault.upsertEnv(vaultKey, { [loginMarkerKey(family)]: `${owner}#${mac.toString("base64url")}` });
}

export function forgetPersonalCredentials(
  vault: VaultManager,
  vaultKey: string,
  family: CredentialFamily,
): void {
  vault.upsertEnv(vaultKey, {}, [...family.envKeys, loginMarkerKey(family)]);
  for (const { relativePath } of family.files ?? []) vault.deleteFile(vaultKey, relativePath);
}

interface RunCredentialFile {
  familyId: string;
  relativePath: string;
  content: string;
  envKeys: readonly string[];
}

export interface RunCredentialSelection {
  vault: VaultReader;
  sharedKey: string | undefined;
  sender: { vaultKey: string; owner: string } | undefined;
}

export function selectRunCredentials({ vault, sharedKey, sender }: RunCredentialSelection) {
  const shared = sharedKey ? (vault.resolve(sharedKey)?.env ?? {}) : {};
  const own = sender ? (vault.resolve(sender.vaultKey)?.env ?? {}) : {};
  const env: Record<string, string> = {};
  const files: RunCredentialFile[] = [];
  const sources: Record<string, CredentialSource> = {};
  for (const family of runFamilies(shared, own)) {
    const personal = !!sender && verifiedOwner(vault, sender.vaultKey, family) === sender.owner;
    const sourceKey = personal ? sender.vaultKey : sharedKey;
    const material = sourceKey ? materialOf(vault, sourceKey, family) : undefined;
    if (!material || isEmpty(material)) continue;
    Object.assign(env, material.env);
    for (const file of family.files ?? []) {
      const content = material.files[file.relativePath];
      if (content) files.push({ familyId: family.id, ...file, content });
    }
    sources[family.label] = personal ? "sender" : "shared";
  }
  return { env, files, sources };
}
