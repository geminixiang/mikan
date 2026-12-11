export interface ResolvedVaultMount {
  source: string;
  target: string;
}

export interface ResolvedVault {
  mounts: ResolvedVaultMount[];
  env: Record<string, string>;
}

export type CredentialIdentity = "sender" | "shared" | "none";

export interface PersonalCredential {
  id: string;
  label: string;
  tools: string;
  oauthServiceId: string;
  secretEnv: string;
  tokenEnv: string;
  loginEnv: string;
  runEnv: readonly string[];
  envKeys: readonly string[];
}

export interface VaultInjection {
  env?: Record<string, string>;
  mounts: ResolvedVaultMount[];
}

export interface VaultManager {
  hasEntry(key: string): boolean;
  canWrite(key: string): boolean;
  resolve(userId: string): ResolvedVault | undefined;
  isEnabled(): boolean;
  upsertEnv(key: string, env: Record<string, string>, remove?: readonly string[]): void;
  deleteEnvKey(key: string, envKey: string): boolean;
  upsertFile(key: string, relativePath: string, content: string, targetPath?: string): void;
  listSharedVaults(): string[];
  deleteSharedVault(name: string): boolean;
  copySharedVaultTo(
    name: string,
    targetKey: string,
  ): { filesCopied: number; envKeysCopied: number };
}
