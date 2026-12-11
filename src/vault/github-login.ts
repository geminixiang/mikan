import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { readEnv } from "../env-manifest.js";
import type { GithubIdentity } from "./types.js";

export const GITHUB_LOGIN_ENV = "GITHUB_LOGIN";
export const GITHUB_LOGIN_SECRET_ENV = "GITHUB_OAUTH_CLIENT_SECRET";
const GITHUB_OAUTH_TOKEN_ENV = "GITHUB_OAUTH_ACCESS_TOKEN";
export const GITHUB_ENV_KEYS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  GITHUB_OAUTH_TOKEN_ENV,
  "GITHUB_OAUTH_REFRESH_TOKEN",
  GITHUB_LOGIN_ENV,
] as const;
const GITHUB_ENV_KEY_SET = new Set<string>(GITHUB_ENV_KEYS);
export const GITHUB_SIGN_IN_ONLY =
  "GitHub credentials are stored only by GitHub sign-in through /login in a direct message to the bot.";

export function isGithubEnvKey(key: string): boolean {
  return GITHUB_ENV_KEY_SET.has(key);
}
const LOGIN_KEY_LABEL = "mikan github-login marker v1";

export function githubLoginKey(secret: string | undefined): Buffer | undefined {
  if (!secret) return undefined;
  return Buffer.from(hkdfSync("sha256", secret, "", LOGIN_KEY_LABEL, 32));
}

export function githubLoginKeyFromEnv(): Buffer | undefined {
  return githubLoginKey(readEnv(GITHUB_LOGIN_SECRET_ENV));
}

export interface GithubLoginBinding {
  owner: string;
  vaultKey: string;
  token: string;
}

function loginMac(key: Buffer, binding: GithubLoginBinding): Buffer {
  return createHmac("sha256", key)
    .update([binding.owner, binding.vaultKey, binding.token].join("\0"))
    .digest();
}

export function githubLoginEnv(key: Buffer, binding: GithubLoginBinding): Record<string, string> {
  const mac = loginMac(key, binding).toString("base64url");
  return { [GITHUB_LOGIN_ENV]: `${binding.owner}#${mac}` };
}

export function githubLoginOwner(
  key: Buffer | undefined,
  env: Record<string, string>,
  vaultKey: string,
): string | undefined {
  const marker = env[GITHUB_LOGIN_ENV];
  const token = env[GITHUB_OAUTH_TOKEN_ENV];
  if (!key || !marker || !token) return undefined;
  const separator = marker.lastIndexOf("#");
  if (separator <= 0) return undefined;
  const owner = marker.slice(0, separator);
  const given = Buffer.from(marker.slice(separator + 1), "base64url");
  const expected = loginMac(key, { owner, vaultKey, token });
  return given.length === expected.length && timingSafeEqual(given, expected) ? owner : undefined;
}

export function githubLoginToken(
  key: Buffer | undefined,
  env: Record<string, string>,
  login: { owner: string; vaultKey: string },
): string | undefined {
  return githubLoginOwner(key, env, login.vaultKey) === login.owner
    ? env[GITHUB_OAUTH_TOKEN_ENV]
    : undefined;
}

export function withoutGithubEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !isGithubEnvKey(key)));
}

export interface GithubEnvForRunOptions {
  officeEnv: Record<string, string>;
  senderToken: string | undefined;
  sharedEnv: () => Record<string, string> | undefined;
}

export function githubEnvForRun(options: GithubEnvForRunOptions): {
  env: Record<string, string>;
  identity: GithubIdentity;
} {
  const env = withoutGithubEnv(options.officeEnv);
  if (options.senderToken) {
    const token = options.senderToken;
    return { env: { ...env, GH_TOKEN: token, GITHUB_TOKEN: token }, identity: "sender" };
  }
  const shared = options.sharedEnv();
  const token = shared?.GH_TOKEN || shared?.GITHUB_TOKEN;
  if (!token) return { env, identity: "none" };
  return { env: { ...env, GH_TOKEN: token, GITHUB_TOKEN: token }, identity: "shared" };
}
