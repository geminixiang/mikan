export interface ResolvedVault {
  env: Record<string, string>;
}

export type CredentialSource = "sender" | "shared";

interface CredentialFile {
  relativePath: string;
  envKeys: readonly string[];
}

export interface CredentialFamily {
  id: string;
  label: string;
  envKeys: readonly string[];
  files?: readonly CredentialFile[];
  oauthServiceId?: string;
}

export interface VaultManager {
  isEnabled(): boolean;
  resolve(key: string): ResolvedVault | undefined;
  readFile(key: string, relativePath: string): string | undefined;
  upsertEnv(key: string, env: Record<string, string>, remove?: readonly string[]): void;
  upsertFile(key: string, relativePath: string, content: string): void;
  deleteFile(key: string, relativePath: string): void;
}
