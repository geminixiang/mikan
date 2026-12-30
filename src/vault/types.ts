import type { readIntent } from "./connection-intents.js";

export type Intent = NonNullable<ReturnType<typeof readIntent>>;
export type Owner = Pick<Intent, "platform" | "installation" | "user">;
export interface NoticeDestination {
  githubWork?: string;
  proactive?: boolean;
  platform: string;
  installation: string;
  office: string;
  peer: string;
  thread: string | null;
  occurrence: string;
}

export type GrantMarker = (
  scope: string,
  family: string,
  version: string,
  phase: string,
  body: string,
) => string;

export interface GarOwner {
  open(signal: AbortSignal): Promise<GarGrant | undefined>;
}

export interface GarGrant {
  readonly roots: readonly string[];
  readonly signal: AbortSignal;
  current(): boolean;
  download(request: GarDownload): Promise<void | number>;
}

export interface GarDownload {
  segments: readonly string[];
  method: "GET" | "HEAD";
  signal: AbortSignal;
  beforeSend(): Promise<boolean>;
  start(contentType: string, length?: number): void;
  write(chunk: Uint8Array, signal: AbortSignal): Promise<void>;
}
