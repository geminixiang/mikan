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
