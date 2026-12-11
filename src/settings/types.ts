import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { McpServerConfig } from "../harness/types.js";
export type SlackAutoReplyMode = "off" | "on" | "jev";

export interface SandboxSettings {
  cpus?: string;
  memory?: string;
  defaultSharedVault?: string;
}

export interface AgentConfig {
  provider: string;
  model: string;
  thinkingLevel: ModelThinkingLevel;
  sandbox?: SandboxSettings;
  slack?: {
    replyMode?: "top-level" | "thread";
  };
  mcpServers?: Record<string, McpServerConfig>;
}

export interface OnboardLlmChoice {
  provider: string;
  model: string;
}

export type SettingsApplyResult = { ok: true; runtimeSwitched: boolean | null } | { ok: false };
