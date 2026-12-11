export interface ResolvedVault {
  env: Record<string, string>;
}

export interface SelectedCredential {
  id: string;
  label: string;
}

interface CredentialFile {
  relativePath: string;
  envKeys: readonly string[];
}

interface CredentialValue {
  keys: readonly string[];
  oauth?: "access_token" | "refresh_token";
}

export interface CredentialFamily {
  id: string;
  label: string;
  values: readonly CredentialValue[];
  files?: readonly CredentialFile[];
  oauthServiceId?: string;
  runEnv?: Readonly<Record<string, string>>;
}

export interface VaultManager {
  isEnabled(): boolean;
  resolve(key: string): ResolvedVault | undefined;
  readFile(key: string, relativePath: string): string | undefined;
  upsertEnv(key: string, env: Record<string, string>, remove?: readonly string[]): void;
  upsertFile(key: string, relativePath: string, content: string): void;
  deleteFile(key: string, relativePath: string): void;
}
