import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { readEnv } from "../env-manifest.js";
import type { Person } from "../identity/types.js";
import type { CredentialFamily, SelectedCredential, VaultManager } from "./types.js";

export const CREDENTIAL_FAMILIES: readonly CredentialFamily[] = [
  {
    id: "github",
    label: "GitHub",
    values: [
      { keys: ["GH_TOKEN", "GITHUB_TOKEN", "GITHUB_OAUTH_ACCESS_TOKEN"], oauth: "access_token" },
      { keys: ["GITHUB_OAUTH_REFRESH_TOKEN"], oauth: "refresh_token" },
    ],
    oauthServiceId: "github",
    runEnv: {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "credential.https://github.com.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
      GIT_CONFIG_VALUE_1: "!gh auth git-credential",
    },
  },
  {
    id: "google_workspace_cli",
    label: "Google Workspace",
    values: [],
    files: [{ relativePath: "gws.json", envKeys: ["GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE"] }],
    oauthServiceId: "google_workspace_cli",
  },
  {
    id: "google_cloud_sdk",
    label: "Google Cloud",
    values: [],
    files: [
      {
        relativePath: "gcloud-adc.json",
        envKeys: ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"],
      },
    ],
    oauthServiceId: "google_cloud_sdk",
  },
  {
    id: "sentry",
    label: "Sentry",
    values: [
      { keys: ["SENTRY_AUTH_TOKEN"] },
      { keys: ["SENTRY_ORG"] },
      { keys: ["SENTRY_PROJECT"] },
    ],
  },
  { id: "openai", label: "OpenAI", values: [{ keys: ["OPENAI_API_KEY"] }] },
  { id: "anthropic", label: "Anthropic", values: [{ keys: ["ANTHROPIC_API_KEY"] }] },
  { id: "gemini", label: "Gemini", values: [{ keys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] }] },
  { id: "openrouter", label: "OpenRouter", values: [{ keys: ["OPENROUTER_API_KEY"] }] },
  {
    id: "vercel",
    label: "Vercel",
    values: [
      { keys: ["VERCEL_TOKEN"] },
      { keys: ["VERCEL_ORG_ID"] },
      { keys: ["VERCEL_PROJECT_ID"] },
    ],
  },
  {
    id: "cloudflare_wrangler",
    label: "Cloudflare",
    values: [{ keys: ["CLOUDFLARE_API_TOKEN"] }, { keys: ["CLOUDFLARE_ACCOUNT_ID"] }],
  },
];

const LOGIN_SECRET_ENV: Readonly<Record<string, string>> = {
  slack: "SLACK_BOT_TOKEN",
  telegram: "TELEGRAM_BOT_TOKEN",
  discord: "DISCORD_BOT_TOKEN",
};

const LOGIN_MARKER_PREFIX = "MIKAN_LOGIN_";
const AD_HOC_PREFIX = "env:";

function familyEnvKeys(family: CredentialFamily): string[] {
  return family.values.flatMap((value) => value.keys);
}

export function loginMarkerKey(family: CredentialFamily): string {
  const adHoc = family.id.startsWith(AD_HOC_PREFIX);
  return `${LOGIN_MARKER_PREFIX}${adHoc ? `ENV_${family.label}` : family.id.toUpperCase()}`;
}

export function isReservedKey(key: string): boolean {
  if (key.startsWith(LOGIN_MARKER_PREFIX)) return true;
  return CREDENTIAL_FAMILIES.some(
    (family) =>
      Object.keys(family.runEnv ?? {}).includes(key) ||
      (family.files ?? []).some((file) => file.envKeys.includes(key)),
  );
}

export function familyOfKey(key: string): CredentialFamily {
  const family = CREDENTIAL_FAMILIES.find((entry) => familyEnvKeys(entry).includes(key));
  return family ?? { id: `${AD_HOC_PREFIX}${key}`, label: key, values: [{ keys: [key] }] };
}

export function namesBuiltInFamily(key: string): boolean {
  return CREDENTIAL_FAMILIES.some((family) => family.id === key.toLowerCase());
}

export function familyNamed(name: string): CredentialFamily | undefined {
  const family = CREDENTIAL_FAMILIES.find((entry) => entry.id === name);
  if (family) return family;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !isReservedKey(name)
    ? familyOfKey(name)
    : undefined;
}

export function groupCredentialWrites(env: Record<string, string>) {
  const writes = new Map<string, { family: CredentialFamily; env: Record<string, string> }>();
  for (const [key, value] of Object.entries(env)) {
    const family = familyOfKey(key);
    const write = writes.get(family.id) ?? { family, env: {} };
    const keys = family.values.find((entry) => entry.keys.includes(key))?.keys ?? [key];
    for (const alias of keys) write.env[alias] = value;
    writes.set(family.id, write);
  }
  return [...writes.values()];
}

function loggedInFamilies(env: Record<string, string>) {
  const adHoc = Object.keys(env)
    .filter((key) => !isReservedKey(key))
    .map(familyOfKey);
  const families = [...CREDENTIAL_FAMILIES, ...adHoc].filter((f) => env[loginMarkerKey(f)]);
  return [...new Map(families.map((family) => [family.id, family])).values()];
}

type VaultReader = Pick<VaultManager, "resolve" | "readFile">;

interface FamilyMaterial {
  env: Record<string, string>;
  files: Record<string, string>;
}

function materialOf(vault: VaultReader, vaultKey: string, family: CredentialFamily) {
  const env = vault.resolve(vaultKey)?.env ?? {};
  const material: FamilyMaterial = { env: {}, files: {} };
  for (const key of familyEnvKeys(family)) if (env[key]) material.env[key] = env[key];
  for (const { relativePath } of family.files ?? []) {
    const content = vault.readFile(vaultKey, relativePath);
    if (content) material.files[relativePath] = content;
  }
  return material;
}

function isEmpty(material: FamilyMaterial): boolean {
  return Object.keys(material.env).length + Object.keys(material.files).length === 0;
}

const MARKER_VERSION = "v2";

function markerOwnerKey(person: Person): string {
  return JSON.stringify([person.platform, person.installation, person.user]);
}

function loginMac(
  ownerKey: string,
  platform: string,
  vaultKey: string,
  family: CredentialFamily,
  m: FamilyMaterial,
) {
  const secret = readEnv(LOGIN_SECRET_ENV[platform] ?? "");
  if (!secret) return undefined;
  const key = Buffer.from(hkdfSync("sha256", secret, "", "mikan credential login v2", 32));
  const fields = [MARKER_VERSION, ownerKey, vaultKey, family.id];
  fields.push(JSON.stringify(Object.entries(m.env).toSorted()));
  fields.push(JSON.stringify(Object.entries(m.files).toSorted()));
  return createHmac("sha256", key).update(fields.join("\0")).digest();
}

export function ownsLogin(
  vault: VaultReader,
  vaultKey: string,
  family: CredentialFamily,
  owner: Person,
): boolean {
  const marker = vault.resolve(vaultKey)?.env[loginMarkerKey(family)];
  const [version, encodedOwner, encodedMac, ...rest] = marker?.split(".") ?? [];
  if (version !== MARKER_VERSION || !encodedOwner || !encodedMac || rest.length > 0) return false;
  const ownerKey = markerOwnerKey(owner);
  if (Buffer.from(encodedOwner, "base64url").toString("utf8") !== ownerKey) return false;
  const material = materialOf(vault, vaultKey, family);
  const expected = isEmpty(material)
    ? undefined
    : loginMac(ownerKey, owner.platform, vaultKey, family, material);
  const given = Buffer.from(encodedMac, "base64url");
  if (!expected || expected.length !== given.length) return false;
  return timingSafeEqual(expected, given);
}

export interface PersonalCredentialWrite {
  vaultKey: string;
  owner: Person;
  family: CredentialFamily;
  env: Record<string, string>;
  files: Record<string, string>;
}

export function writePersonalCredentials(vault: VaultManager, write: PersonalCredentialWrite) {
  const { vaultKey, owner, family } = write;
  const material: FamilyMaterial = {
    env: Object.fromEntries(Object.entries(write.env).filter(([, value]) => value)),
    files: Object.fromEntries(Object.entries(write.files).filter(([, content]) => content)),
  };
  const ownerKey = markerOwnerKey(owner);
  const mac = isEmpty(material)
    ? undefined
    : loginMac(ownerKey, owner.platform, vaultKey, family, material);
  if (!mac) throw new Error(`Cannot sign a ${family.label} login`);
  for (const { relativePath } of family.files ?? []) {
    const content = material.files[relativePath];
    if (content) vault.upsertFile(vaultKey, relativePath, content);
    else vault.deleteFile(vaultKey, relativePath);
  }
  const marker = {
    [loginMarkerKey(family)]: [
      MARKER_VERSION,
      Buffer.from(ownerKey, "utf8").toString("base64url"),
      mac.toString("base64url"),
    ].join("."),
  };
  vault.upsertEnv(vaultKey, { ...material.env, ...marker }, [
    ...familyEnvKeys(family),
    loginMarkerKey(family),
  ]);
}

export function forgetPersonalCredentials(
  vault: VaultManager,
  vaultKey: string,
  family: CredentialFamily,
): void {
  vault.upsertEnv(vaultKey, {}, [...familyEnvKeys(family), loginMarkerKey(family)]);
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
  sender: { vaultKey: string; owner: Person } | undefined;
}

export function selectRunCredentials({ vault, sender }: RunCredentialSelection) {
  const env: Record<string, string> = {};
  const files: RunCredentialFile[] = [];
  const selected: SelectedCredential[] = [];
  const own = sender ? (vault.resolve(sender.vaultKey)?.env ?? {}) : {};
  for (const family of loggedInFamilies(own)) {
    if (!sender || !ownsLogin(vault, sender.vaultKey, family, sender.owner)) continue;
    const material = materialOf(vault, sender.vaultKey, family);
    if (isEmpty(material)) continue;
    Object.assign(env, material.env, family.runEnv);
    for (const file of family.files ?? []) {
      const content = material.files[file.relativePath];
      if (content) files.push({ familyId: family.id, ...file, content });
    }
    selected.push({ id: family.id, label: family.label });
  }
  return { env, files, selected };
}
