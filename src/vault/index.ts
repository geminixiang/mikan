import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { guestHomePath } from "../sandbox/layout.js";
import type { OfficeAddress } from "../types.js";
import {
  atomicCopyPrivateFile,
  atomicWritePrivateFile,
  readTextFileIfExists,
} from "../file-guards.js";
import { reportUserFacingError } from "../observability/index.js";
import type { PlatformTrustModel } from "../types.js";

const PRIVATE_DIR_MODE = 0o700;
const SHARED_VAULT_DIR = "shared";
const MOUNT_TARGETS_DIR = "vault-mount-targets";

export function normalizeSharedVaultName(name: string): string | undefined {
  const trimmed = name.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed)) return undefined;
  return trimmed;
}

export function sharedVaultKey(name: string): string | undefined {
  const normalized = normalizeSharedVaultName(name);
  return normalized ? `${SHARED_VAULT_DIR}/${normalized}` : undefined;
}

import type { ResolvedVault, ResolvedVaultMount, VaultManager } from "./types.js";

export function parseEnvFile(content: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of content.split(/\r\n|\r|\n/)) {
    const entry = parseEnvLine(line);
    if (entry) env[entry[0]] = entry[1];
  }
  return env;
}

function parseEnvLine(line: string): [string, string] | undefined {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return undefined;

  const eqIndex = trimmed.indexOf("=");
  if (eqIndex === -1) return undefined;

  const key = trimmed.slice(0, eqIndex).trim();
  if (!key) return undefined;
  return [key, unquoteEnvValue(trimmed.slice(eqIndex + 1))];
}

function unquoteEnvValue(value: string): string {
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.endsWith(quote)) return value.slice(1, -1);
  return value;
}

export class FileVaultManager implements VaultManager {
  private readonly vaultsDir: string;
  private readonly mountTargetsDir: string;

  constructor(stateDir: string) {
    this.vaultsDir = join(stateDir, "vaults");
    this.mountTargetsDir = join(stateDir, MOUNT_TARGETS_DIR);
  }

  isEnabled(): boolean {
    return existsSync(this.vaultsDir);
  }

  hasEntry(key: string): boolean {
    if (!isSafeVaultKey(key)) return false;
    return existsSync(join(this.vaultsDir, key));
  }

  listSharedVaults(): string[] {
    const sharedDir = join(this.vaultsDir, SHARED_VAULT_DIR);
    if (!existsSync(sharedDir)) return [];
    return readdirSync(sharedDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && normalizeSharedVaultName(entry.name) === entry.name)
      .map((entry) => entry.name)
      .toSorted((left, right) => left.localeCompare(right));
  }

  deleteSharedVault(name: string): boolean {
    const key = sharedVaultKey(name);
    if (!key) throw new Error(`vault: invalid shared login name: ${name}`);
    const dir = join(this.vaultsDir, key);
    const existed = existsSync(dir);
    rmSync(dir, { recursive: true, force: true });
    rmSync(this.mountTargetsPath(key), { force: true });
    return existed;
  }

  copySharedVaultTo(
    name: string,
    targetKey: string,
  ): { filesCopied: number; envKeysCopied: number } {
    if (!isSafeVaultKey(targetKey)) throw new Error(`vault: invalid vault key: ${targetKey}`);
    const sourceKey = sharedVaultKey(name);
    if (!sourceKey) throw new Error(`vault: invalid shared login name: ${name}`);
    const sourceDir = join(this.vaultsDir, sourceKey);
    if (!existsSync(sourceDir)) throw new Error(`vault: shared login "${name}" does not exist`);

    const targetDir = join(this.vaultsDir, targetKey);
    const sourceTargets = readMountTargets(this.mountTargetsPath(sourceKey));
    const targetTargets = readMountTargets(this.mountTargetsPath(targetKey));
    ensurePrivateDir(this.vaultsDir);
    ensurePrivateDir(targetDir);
    const result = copyVaultDir(sourceDir, targetDir);
    writeMountTargets(this.mountTargetsPath(targetKey), {
      ...targetTargets,
      ...sourceTargets,
    });
    return result;
  }

  resolve(userId: string): ResolvedVault | undefined {
    if (!isSafeVaultKey(userId)) return undefined;
    const dir = join(this.vaultsDir, userId);
    if (!existsSync(dir)) return undefined;
    return this.buildResolved(userId);
  }

  upsertEnv(key: string, env: Record<string, string>): void {
    if (!isSafeVaultKey(key)) throw new Error(`vault: invalid vault key: ${key}`);
    const dir = join(this.vaultsDir, key);
    const envPath = join(dir, "env");
    ensurePrivateDir(this.vaultsDir);
    ensurePrivateDir(dir);
    const existingContent = readTextFileIfExists(envPath);
    const existing = existingContent ? parseEnvFile(existingContent) : {};
    const merged = { ...existing, ...env };
    const content =
      Object.entries(merged)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([envKey, value]) => `${envKey}=${value}`)
        .join("\n") + "\n";
    atomicWritePrivateFile(envPath, content);
  }

  deleteEnvKey(key: string, envKey: string): boolean {
    if (!isSafeVaultKey(key)) throw new Error(`vault: invalid vault key: ${key}`);
    const envPath = join(this.vaultsDir, key, "env");
    const existingContent = readTextFileIfExists(envPath);
    if (existingContent === undefined) return false;
    const existing = parseEnvFile(existingContent);
    if (!(envKey in existing)) return false;
    delete existing[envKey];
    const content =
      Object.entries(existing)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([name, value]) => `${name}=${value}`)
        .join("\n") + "\n";
    atomicWritePrivateFile(envPath, content);
    return true;
  }

  upsertFile(key: string, relativePath: string, content: string, targetPath?: string): void {
    if (!isSafeVaultKey(key)) throw new Error(`vault: invalid vault key: ${key}`);
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    const normalizedTarget = normalizeVaultTargetPath(targetPath);
    if (!normalizedPath || (targetPath !== undefined && !normalizedTarget)) {
      throw new Error(`vault: invalid relative secret file path for "${key}": ${relativePath}`);
    }

    const dir = join(this.vaultsDir, key);
    const filePath = join(dir, normalizedPath);

    ensurePrivateDir(this.vaultsDir);
    ensurePrivateDir(dir);
    const parentDir = dirname(filePath);
    if (parentDir !== dir) ensurePrivateDir(parentDir);
    atomicWritePrivateFile(filePath, content);
    updateMountTarget(this.mountTargetsPath(key), normalizedPath, normalizedTarget);
  }

  private buildResolved(key: string): ResolvedVault {
    const dir = join(this.vaultsDir, key);
    const mounts = resolveMountsFromDir(dir, readMountTargets(this.mountTargetsPath(key)));

    const envContent = readTextFileIfExists(join(dir, "env"));
    const env = envContent === undefined ? {} : parseEnvFile(envContent);

    return {
      mounts,
      env,
    };
  }

  private mountTargetsPath(key: string): string {
    return join(this.mountTargetsDir, `${key}.json`);
  }
}

function resolveMountsFromDir(
  dir: string,
  explicitTargets: Record<string, string>,
): ResolvedVaultMount[] {
  if (!existsSync(dir)) return [];

  const mounts: ResolvedVaultMount[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "env") continue;
    const source = join(dir, entry.name);
    const inferredTarget = inferredVaultTargetPath(entry.name);
    if (!inferredTarget) continue;

    const explicitTarget = Object.hasOwn(explicitTargets, entry.name)
      ? explicitTargets[entry.name]
      : undefined;
    if (explicitTarget) {
      mounts.push({ source, target: explicitTarget });
      continue;
    }

    const nestedPrefix = `${entry.name}/`;
    const hasExplicitDescendant = Object.keys(explicitTargets).some((relativePath) =>
      relativePath.startsWith(nestedPrefix),
    );
    if (!entry.isDirectory() || !hasExplicitDescendant) {
      mounts.push({ source, target: inferredTarget });
      continue;
    }
    mounts.push(...resolveNestedMounts(dir, entry.name, inferredTarget, explicitTargets));
  }
  return mounts;
}

function resolveNestedMounts(
  rootDir: string,
  relativeDir: string,
  targetDir: string,
  explicitTargets: Record<string, string>,
): ResolvedVaultMount[] {
  const mounts: ResolvedVaultMount[] = [];
  for (const entry of readdirSync(join(rootDir, relativeDir), { withFileTypes: true })) {
    const relativePath = `${relativeDir}/${entry.name}`;
    const source = join(rootDir, relativePath);
    const inferredTarget = `${targetDir}/${entry.name}`;
    const explicitTarget = Object.hasOwn(explicitTargets, relativePath)
      ? explicitTargets[relativePath]
      : undefined;
    if (explicitTarget) {
      mounts.push({ source, target: explicitTarget });
      continue;
    }

    const nestedPrefix = `${relativePath}/`;
    const hasExplicitDescendant = Object.keys(explicitTargets).some((candidate) =>
      candidate.startsWith(nestedPrefix),
    );
    if (!entry.isDirectory() || !hasExplicitDescendant) {
      mounts.push({ source, target: inferredTarget });
      continue;
    }
    mounts.push(...resolveNestedMounts(rootDir, relativePath, inferredTarget, explicitTargets));
  }
  return mounts;
}

function readMountTargets(path: string): Record<string, string> {
  const raw = readTextFileIfExists(path);
  if (raw === undefined) return Object.create(null) as Record<string, string>;

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`vault: invalid mount target metadata: ${path}`, { cause: error });
  }
  if (!isRecord(value)) throw new Error(`vault: invalid mount target metadata: ${path}`);

  const targets = Object.create(null) as Record<string, string>;
  for (const [relativePath, targetPath] of Object.entries(value)) {
    const normalizedPath = normalizeVaultRelativePath(relativePath);
    const normalizedTarget =
      typeof targetPath === "string" ? normalizeVaultTargetPath(targetPath) : undefined;
    if (normalizedPath !== relativePath || !normalizedTarget || normalizedTarget !== targetPath) {
      throw new Error(`vault: invalid mount target metadata: ${path}`);
    }
    targets[relativePath] = targetPath;
  }
  return targets;
}

function updateMountTarget(path: string, relativePath: string, targetPath?: string): void {
  const targets = readMountTargets(path);
  if (targetPath === undefined) delete targets[relativePath];
  else targets[relativePath] = targetPath;
  writeMountTargets(path, targets);
}

function writeMountTargets(path: string, targets: Record<string, string>): void {
  if (Object.keys(targets).length === 0) {
    rmSync(path, { force: true });
    return;
  }
  ensurePrivateDir(dirname(path));
  atomicWritePrivateFile(path, `${JSON.stringify(targets, null, 2)}\n`);
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: PRIVATE_DIR_MODE });
  chmodSync(path, PRIVATE_DIR_MODE);
}

interface VaultCopyCounts {
  filesCopied: number;
  envKeysCopied: number;
}

function copyVaultDir(sourceDir: string, targetDir: string): VaultCopyCounts {
  const total: VaultCopyCounts = { filesCopied: 0, envKeysCopied: 0 };
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const counts = copyVaultEntry(sourceDir, targetDir, entry);
    total.filesCopied += counts.filesCopied;
    total.envKeysCopied += counts.envKeysCopied;
  }
  return total;
}

function copyVaultEntry(sourceDir: string, targetDir: string, entry: Dirent): VaultCopyCounts {
  const sourcePath = join(sourceDir, entry.name);
  const targetPath = join(targetDir, entry.name);

  if (entry.name === "env" && entry.isFile()) {
    return { filesCopied: 0, envKeysCopied: mergeVaultEnvFile(sourcePath, targetPath) };
  }
  if (entry.isDirectory()) {
    ensurePrivateDir(targetPath);
    return copyVaultDir(sourcePath, targetPath);
  }
  if (!entry.isFile()) return { filesCopied: 0, envKeysCopied: 0 };

  atomicCopyPrivateFile(sourcePath, targetPath);
  return { filesCopied: 1, envKeysCopied: 0 };
}

function mergeVaultEnvFile(sourcePath: string, targetPath: string): number {
  const sourceEnv = parseEnvFile(readTextFileIfExists(sourcePath) ?? "");
  const targetEnv = parseEnvFile(readTextFileIfExists(targetPath) ?? "");
  const merged = { ...targetEnv, ...sourceEnv };
  const content =
    Object.entries(merged)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([envKey, value]) => `${envKey}=${value}`)
      .join("\n") + "\n";
  atomicWritePrivateFile(targetPath, content);
  return Object.keys(sourceEnv).length;
}

function isSafeVaultKey(key: unknown): key is string {
  if (typeof key !== "string" || !key || isAbsolute(key)) return false;
  if (/^[A-Za-z]:[\\/]/.test(key)) return false;

  return key.split(/[\\/]/).every((segment) => {
    return (
      segment !== "" && segment !== "." && segment !== ".." && !hasUnsafeControlCharacter(segment)
    );
  });
}

function hasUnsafeControlCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return (code >= 0 && code <= 31) || (code >= 127 && code <= 159);
  });
}

function normalizeVaultRelativePath(relativePath: string): string | undefined {
  const trimmed = relativePath.trim();
  if (!trimmed || isAbsolute(trimmed)) return undefined;

  const normalized = normalize(trimmed).split(sep).join("/");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return undefined;
  }
  return normalized;
}

function normalizeVaultTargetPath(targetPath?: string): string | undefined {
  if (targetPath === undefined) return undefined;

  const trimmed = targetPath.trim();
  if (!trimmed || !trimmed.startsWith("/")) return undefined;

  const normalized = normalize(trimmed).split(sep).join("/");
  return normalized.startsWith("/") ? normalized : undefined;
}

export const GOOGLE_VAULT_CREDENTIAL_FILES = Object.freeze({
  workspaceCli: Object.freeze({
    relativePath: "gws.json",
    targetPath: guestHomePath(".config/gws/credentials.json"),
  }),
  cloudSdk: Object.freeze({
    relativePath: "gcloud-adc.json",
    targetPath: guestHomePath(".config/gcloud/application_default_credentials.json"),
  }),
});

export function defaultVaultTargetPath(relativePath: string): string {
  const normalized = normalizeVaultRelativePath(relativePath) ?? relativePath.replace(/^\/+/, "");
  return guestHomePath(normalized);
}

function inferredVaultTargetPath(relativePath: string): string | undefined {
  const normalized = normalizeVaultRelativePath(relativePath);
  if (!normalized) return undefined;

  for (const file of Object.values(GOOGLE_VAULT_CREDENTIAL_FILES)) {
    if (normalized === file.relativePath) return file.targetPath;
  }
  if (normalized === ".ssh" || normalized.startsWith(".ssh/")) {
    return guestHomePath(".ssh");
  }
  if (normalized === ".kube" || normalized.startsWith(".kube/")) {
    return guestHomePath(".kube");
  }
  if (normalized === ".config/gh" || normalized.startsWith(".config/gh/")) {
    return guestHomePath(".config/gh");
  }

  return defaultVaultTargetPath(normalized);
}

export const GITHUB_LOGIN_ENV = "GITHUB_LOGIN";
const GITHUB_TOKEN_ENV_KEYS = ["GH_TOKEN", "GITHUB_TOKEN"] as const;
export const GITHUB_ENV_KEYS = [
  ...GITHUB_TOKEN_ENV_KEYS,
  "GITHUB_OAUTH_ACCESS_TOKEN",
  "GITHUB_OAUTH_REFRESH_TOKEN",
  GITHUB_LOGIN_ENV,
] as const;

function githubTokenOf(env: Record<string, string>): string | undefined {
  return env.GH_TOKEN || env.GITHUB_TOKEN || undefined;
}

function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

export function githubLoginEnv(owner: string, token: string): Record<string, string> {
  return { [GITHUB_LOGIN_ENV]: `${owner}#${tokenFingerprint(token)}` };
}

export function githubLoginOwner(env: Record<string, string>): string | undefined {
  const marker = env[GITHUB_LOGIN_ENV];
  const token = githubTokenOf(env);
  if (!marker || !token) return undefined;
  const separator = marker.lastIndexOf("#");
  if (separator <= 0 || marker.slice(separator + 1) !== tokenFingerprint(token)) return undefined;
  return marker.slice(0, separator);
}

const GITHUB_ENV_KEY_SET = new Set<string>(GITHUB_ENV_KEYS);

function partitionGithubEnv(env: Record<string, string>): {
  github: Record<string, string>;
  rest: Record<string, string>;
} {
  const github: Record<string, string> = {};
  const rest: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key === GITHUB_LOGIN_ENV) continue;
    (GITHUB_ENV_KEY_SET.has(key) ? github : rest)[key] = value;
  }
  return { github, rest };
}

export interface GithubEnvForRunOptions {
  officeEnv: Record<string, string>;
  senderEnv: Record<string, string> | undefined;
  sender: string;
  sharedEnv: () => Record<string, string> | undefined;
}

export function githubEnvForRun(options: GithubEnvForRunOptions): {
  env: Record<string, string>;
  identity: GithubIdentity;
} {
  const { officeEnv, senderEnv, sender } = options;
  const { rest } = partitionGithubEnv(officeEnv);
  const ownToken = senderEnv && githubLoginOwner(senderEnv) === sender && githubTokenOf(senderEnv);
  if (ownToken) {
    return { env: { ...rest, GH_TOKEN: ownToken, GITHUB_TOKEN: ownToken }, identity: "sender" };
  }
  const source =
    githubLoginOwner(officeEnv) === undefined ? officeEnv : (options.sharedEnv() ?? {});
  const { github } = partitionGithubEnv(source);
  return {
    env: { ...rest, ...github },
    identity: githubTokenOf(github) ? "conversation" : "none",
  };
}

export function allowsAmbientDefaultSharedVault(
  trustModel: PlatformTrustModel = "membership",
): boolean {
  return trustModel !== "open-trigger";
}

import type { GithubIdentity, VaultInjection } from "./types.js";
import { isRecord } from "../unknown-values.js";

function resolveExistingMounts(
  vault: ResolvedVault | undefined,
  address: OfficeAddress,
): ResolvedVaultMount[] {
  const mounts: ResolvedVaultMount[] = [];
  for (const mount of vault?.mounts ?? []) {
    if (!existsSync(mount.source)) {
      reportUserFacingError(new Error("Vault mount source is missing"), {
        domain: "sandbox",
        surface: "vault_injection",
        operation: "resolve_mounts",
        severity: "warning",
        context: {
          sandboxType: "oci",
          conversationId: address.conversationId,
          target: mount.target,
          hasVault: Boolean(vault),
        },
      });
      continue;
    }
    mounts.push({ source: mount.source, target: mount.target });
  }
  return mounts;
}

export function resolveVaultInjection(
  vault: ResolvedVault | undefined,
  address: OfficeAddress,
): VaultInjection {
  const env = vault && Object.keys(vault.env).length > 0 ? vault.env : undefined;
  return { env, mounts: resolveExistingMounts(vault, address) };
}
