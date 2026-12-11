import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { readEnv } from "../env-manifest.js";
import type { CredentialIdentity, PersonalCredential } from "./types.js";

export const PERSONAL_CREDENTIALS: readonly PersonalCredential[] = [
  {
    id: "github",
    label: "GitHub",
    tools: "`gh` and `git`",
    oauthServiceId: "github",
    secretEnv: "GITHUB_OAUTH_CLIENT_SECRET",
    tokenEnv: "GITHUB_OAUTH_ACCESS_TOKEN",
    loginEnv: "GITHUB_LOGIN",
    runEnv: ["GH_TOKEN", "GITHUB_TOKEN"],
    envKeys: [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GITHUB_OAUTH_ACCESS_TOKEN",
      "GITHUB_OAUTH_REFRESH_TOKEN",
      "GITHUB_LOGIN",
    ],
  },
];

export function personalCredential(
  match: (credential: PersonalCredential) => boolean,
): PersonalCredential | undefined {
  return PERSONAL_CREDENTIALS.find(match);
}

export function credentialOfKey(key: string): PersonalCredential | undefined {
  return personalCredential((credential) => credential.envKeys.includes(key));
}

export function signInOnly(credential: PersonalCredential): string {
  return `${credential.label} credentials are stored only by ${credential.label} sign-in through /login in a direct message to the bot.`;
}

export function loginKey(
  credential: PersonalCredential,
  secret: string | undefined,
): Buffer | undefined {
  if (!secret) return undefined;
  const label = `mikan ${credential.id}-login marker v1`;
  return Buffer.from(hkdfSync("sha256", secret, "", label, 32));
}

export function loginKeyFromEnv(credential: PersonalCredential): Buffer | undefined {
  return loginKey(credential, readEnv(credential.secretEnv));
}

export interface LoginBinding {
  owner: string;
  vaultKey: string;
  token: string;
}

function loginMac(key: Buffer, binding: LoginBinding): Buffer {
  return createHmac("sha256", key)
    .update([binding.owner, binding.vaultKey, binding.token].join("\0"))
    .digest();
}

export function loginEnv(
  credential: PersonalCredential,
  key: Buffer,
  binding: LoginBinding,
): Record<string, string> {
  const mac = loginMac(key, binding).toString("base64url");
  return { [credential.loginEnv]: `${binding.owner}#${mac}` };
}

export interface LoginLookup {
  credential: PersonalCredential;
  key: Buffer | undefined;
  env: Record<string, string>;
  vaultKey: string;
}

export function loginOwner({ credential, key, env, vaultKey }: LoginLookup): string | undefined {
  const marker = env[credential.loginEnv];
  const token = env[credential.tokenEnv];
  if (!key || !marker || !token) return undefined;
  const separator = marker.lastIndexOf("#");
  if (separator <= 0) return undefined;
  const owner = marker.slice(0, separator);
  const given = Buffer.from(marker.slice(separator + 1), "base64url");
  const expected = loginMac(key, { owner, vaultKey, token });
  return given.length === expected.length && timingSafeEqual(given, expected) ? owner : undefined;
}

export function loginToken(lookup: LoginLookup, owner: string): string | undefined {
  return loginOwner(lookup) === owner ? lookup.env[lookup.credential.tokenEnv] : undefined;
}

export function withoutPersonalCredentials(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !credentialOfKey(key)));
}

export interface CredentialEnvForRunOptions {
  officeEnv: Record<string, string>;
  senderToken: (credential: PersonalCredential) => string | undefined;
  sharedEnv: () => Record<string, string> | undefined;
}

export function credentialEnvForRun(options: CredentialEnvForRunOptions): {
  env: Record<string, string>;
  identities: Record<string, CredentialIdentity>;
} {
  const env = withoutPersonalCredentials(options.officeEnv);
  const identities: Record<string, CredentialIdentity> = {};
  for (const credential of PERSONAL_CREDENTIALS) {
    const own = options.senderToken(credential);
    const shared = own ? undefined : options.sharedEnv();
    const token = own ?? credential.runEnv.map((key) => shared?.[key]).find(Boolean);
    identities[credential.id] = own ? "sender" : token ? "shared" : "none";
    if (token) for (const key of credential.runEnv) env[key] = token;
  }
  return { env, identities };
}
