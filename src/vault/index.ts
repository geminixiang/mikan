import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { atomicWritePrivateFile, readTextFileIfExists } from "../file-guards.js";
import type { PlatformTrustModel } from "../types.js";
import type { ResolvedVault, VaultManager } from "./types.js";

const PRIVATE_DIR_MODE = 0o700;
const SHARED_VAULT_DIR = "shared";

function normalizeSharedVaultName(name: string): string | undefined {
  const trimmed = name.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed)) return undefined;
  return trimmed;
}

export function sharedVaultKey(name: string): string | undefined {
  const normalized = normalizeSharedVaultName(name);
  return normalized ? `${SHARED_VAULT_DIR}/${normalized}` : undefined;
}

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

  constructor(stateDir: string) {
    this.vaultsDir = join(stateDir, "vaults");
  }

  isEnabled(): boolean {
    return existsSync(this.vaultsDir);
  }

  resolve(key: string): ResolvedVault | undefined {
    if (!isSafeVaultKey(key)) return undefined;
    const dir = join(this.vaultsDir, key);
    if (!existsSync(dir)) return undefined;
    const content = readTextFileIfExists(join(dir, "env"));
    return { env: content === undefined ? {} : parseEnvFile(content) };
  }

  readFile(key: string, relativePath: string): string | undefined {
    if (!isSafeVaultKey(key)) return undefined;
    return readTextFileIfExists(join(this.vaultsDir, key, secretFilePath(key, relativePath)));
  }

  upsertEnv(key: string, env: Record<string, string>, remove: readonly string[] = []): void {
    const dir = this.writableDir(key);
    const envPath = join(dir, "env");
    const existing = parseEnvFile(readTextFileIfExists(envPath) ?? "");
    const removed = new Set(remove);
    const merged = {
      ...Object.fromEntries(Object.entries(existing).filter(([name]) => !removed.has(name))),
      ...env,
    };
    const content =
      Object.entries(merged)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([envKey, value]) => `${envKey}=${value}`)
        .join("\n") + "\n";
    atomicWritePrivateFile(envPath, content);
  }

  upsertFile(key: string, relativePath: string, content: string): void {
    const path = join(this.writableDir(key), secretFilePath(key, relativePath));
    ensurePrivateDir(dirname(path));
    atomicWritePrivateFile(path, content);
  }

  deleteFile(key: string, relativePath: string): void {
    rmSync(join(this.writableDir(key), secretFilePath(key, relativePath)), { force: true });
  }

  private writableDir(key: string): string {
    if (!isSafeVaultKey(key)) throw new Error(`vault: invalid vault key: ${key}`);
    if (/[\\/]/.test(key) || key.toLowerCase() === SHARED_VAULT_DIR) {
      throw new Error(
        "vault: mikan writes only a personal vault; shared profiles change on the host",
      );
    }
    const dir = join(this.vaultsDir, key);
    ensurePrivateDir(this.vaultsDir);
    ensurePrivateDir(dir);
    return dir;
  }
}

function secretFilePath(key: string, relativePath: string): string {
  const normalized = normalizeVaultRelativePath(relativePath);
  if (!normalized || normalized === "env") {
    throw new Error(`vault: invalid secret file path for "${key}": ${relativePath}`);
  }
  return normalized;
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: PRIVATE_DIR_MODE });
  chmodSync(path, PRIVATE_DIR_MODE);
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

export function allowsAmbientDefaultSharedVault(
  trustModel: PlatformTrustModel = "membership",
): boolean {
  return trustModel !== "open-trigger";
}
