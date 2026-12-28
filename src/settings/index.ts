import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { bindOwnedFiles } from "../infrastructure/owned-files.js";
import { optionalFields, parseJsonSchemaValue } from "../file-guards.js";
import { officeFiles } from "../office/office-files.js";
import { workspaceFiles } from "../office/index.js";

export const SETTINGS_FILENAME = "settings.json";

export function settingsFileRule(ref = SETTINGS_FILENAME) {
  return { ref, modes: ["read", "writeAtomic"], maxBytes: 1024 * 1024 } as const;
}

export function pinGlobalSettings(stateDir: string): SettingsStore & { close(): void } {
  const { files, close } = bindOwnedFiles(realpathSync(stateDir), [settingsFileRule()], {
    readableByOthers: true,
  });
  return { stateDir, files, close };
}

export class MissingGlobalSettingsError extends Error {
  constructor(public readonly settingsPath: string) {
    super(`Missing global settings file at ${settingsPath}`);
    this.name = "MissingGlobalSettingsError";
  }
}

import type { AgentConfig, SandboxSettings, SettingsStore } from "./types.js";
import type { McpServerConfig, SkillPatterns } from "../harness/types.js";
import type { OnboardLlmChoice } from "./types.js";
import type { Office } from "../office/types.js";
import { errorMessage, isRecord } from "../unknown-values.js";

export const DEFAULT_ONBOARD_LLM: Readonly<OnboardLlmChoice> = {
  provider: "anthropic",
  model: "claude-sonnet-4-6",
};

const ONBOARD_SETTINGS: SettingsFileConfig = {
  llm: { ...DEFAULT_ONBOARD_LLM, thinkingLevel: "off" },
  slack: {
    replyMode: "top-level",
  },
  sandbox: {
    cpus: "0.5",
    memory: "1g",
  },
};

const THINKING_LEVEL_KEYS: Record<ModelThinkingLevel, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};

export const THINKING_LEVELS = Object.keys(THINKING_LEVEL_KEYS) as ModelThinkingLevel[];

export function isThinkingLevel(value: unknown): value is ModelThinkingLevel {
  return typeof value === "string" && Object.hasOwn(THINKING_LEVEL_KEYS, value);
}

import type { SlackAutoReplyMode } from "./types.js";

const STORED_AUTO_REPLY_MODES: Exclude<SlackAutoReplyMode, "off">[] = ["on", "jev"];

const channelConnection = {
  team: Type.String({ pattern: "^T[A-Z0-9]+$" }),
  channel: Type.String({ pattern: "^[CG][A-Z0-9]+$" }),
  connection: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$" }),
};
const ApprovedSchedule = Type.Object(
  {
    file: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\\.json$" }),
    sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  },
  { additionalProperties: false },
);
const SettingsFileSchema = optionalFields({
  llm: optionalFields({
    provider: Type.String(),
    model: Type.String(),
    thinkingLevel: Type.Enum(THINKING_LEVELS),
  }),
  github: optionalFields({
    repos: Type.Array(Type.String()),
    publicRepos: Type.Boolean(),
    users: Type.Array(Type.String()),
    minPermission: Type.String(),
    triggers: Type.Array(Type.String()),
    capabilities: Type.Array(Type.String()),
  }),
  slack: optionalFields({
    replyMode: Type.Union([Type.Literal("top-level"), Type.Literal("thread")]),
    autoReply: Type.Enum(STORED_AUTO_REPLY_MODES),
    githubApp: Type.Array(
      Type.Object(
        { ...channelConnection, repos: Type.Array(Type.String(), { minItems: 1 }) },
        { additionalProperties: false },
      ),
    ),
    metabase: Type.Array(
      Type.Object(
        {
          ...channelConnection,
          sql: Type.Optional(Type.Boolean()),
          schedules: Type.Optional(Type.Array(ApprovedSchedule)),
        },
        { additionalProperties: false },
      ),
    ),
  }),
  sandbox: optionalFields({ cpus: Type.String(), memory: Type.String() }),
  mcpServers: Type.Record(
    Type.String(),
    optionalFields({
      command: Type.String(),
      args: Type.Array(Type.String()),
      env: Type.Record(Type.String(), Type.String()),
      url: Type.String(),
      headers: Type.Record(Type.String(), Type.String()),
      disabled: Type.Boolean(),
      description: Type.String(),
    }),
  ),
  skills: Type.Array(Type.String({ pattern: "^[!+-]." })),
});

type SettingsFileConfig = Static<typeof SettingsFileSchema>;
type SandboxFileSettings = NonNullable<SettingsFileConfig["sandbox"]>;
import { parseGithubPolicy } from "./github-policy.js";
export type GithubSettings = NonNullable<SettingsFileConfig["github"]>;

interface SettingsFile {
  readonly files: SettingsStore["files"];
  readonly scope: "global" | "conversation";
  readonly path: string;
}
function settingsFile(
  { stateDir, files }: SettingsStore,
  scope: SettingsFile["scope"] = "global",
): SettingsFile {
  return { files, scope, path: globalSettingsPath(stateDir) };
}
function officeGlobalFile(office: Office): SettingsFile {
  const { workspace } = office;
  return settingsFile({
    stateDir: workspace.stateDir,
    files: workspaceFiles(workspace).globalSettings,
  });
}
function officeFile(office: Office): SettingsFile {
  const { stateDir } = office;
  return settingsFile({ stateDir, files: officeFiles(office).state }, "conversation");
}

function loadSettingsFile(file: SettingsFile): SettingsFileConfig | undefined {
  const bytes = file.files.read(SETTINGS_FILENAME);
  if (bytes === undefined) return undefined;
  return parseJsonSchemaValue(
    Buffer.from(bytes).toString("utf8"),
    SettingsFileSchema,
    (detail, kind) =>
      kind === "shape"
        ? `Malformed settings file at ${file.path}: expected a JSON object at the top level`
        : `Malformed settings file at ${file.path}: ${detail}`,
  );
}
function writeSettingsFile(file: SettingsFile, content: string) {
  file.files.writeAtomic(SETTINGS_FILENAME, Buffer.from(content));
}

function normalizeSettingsConfig(config: SettingsFileConfig): Partial<AgentConfig> {
  return {
    ...definedLlm(config.llm ?? {}),
    ...(config.sandbox !== undefined ? { sandbox: normalizeSandboxSettings(config.sandbox) } : {}),
    ...(config.slack?.replyMode !== undefined
      ? { slack: { replyMode: config.slack.replyMode } }
      : {}),
    ...(config.mcpServers !== undefined ? { mcpServers: config.mcpServers } : {}),
  };
}

function definedLlm(config: Partial<AgentConfig>) {
  return {
    ...(config.provider !== undefined ? { provider: config.provider } : {}),
    ...(config.model !== undefined ? { model: config.model } : {}),
    ...(config.thinkingLevel !== undefined ? { thinkingLevel: config.thinkingLevel } : {}),
  };
}

function normalizeSandboxSettings(sandbox: SandboxFileSettings): SandboxSettings {
  return {
    ...(sandbox.cpus !== undefined ? { cpus: sandbox.cpus } : {}),
    ...(sandbox.memory !== undefined ? { memory: sandbox.memory } : {}),
  };
}

function mergeSandboxSettings(
  base: SandboxSettings | undefined,
  override: SandboxSettings | undefined,
): SandboxSettings | undefined {
  return base && override ? { ...base, ...override } : (base ?? override);
}

function unusedKeys(value: unknown, used: unknown, prefix: string): string[] {
  if (!isRecord(value) || !isRecord(used)) return [];
  return Object.keys(value).flatMap((key) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return Object.hasOwn(used, key) ? unusedKeys(value[key], used[key], path) : [path];
  });
}

export interface UnusedSettings {
  readonly path: string;
  readonly keys: readonly string[];
}

export function findUnusedSettings(
  store: SettingsStore,
  offices: readonly Office[],
): UnusedSettings[] {
  const files = [settingsFile(store), ...offices.map(officeFile)];
  return files.flatMap((file) => {
    let settings: SettingsFileConfig | undefined;
    try {
      settings = loadSettingsFile(file);
    } catch {
      return [];
    }
    const used = Value.Clean(SettingsFileSchema, structuredClone(settings));
    if (isRecord(used) && isRecord(used.slack)) {
      if (file.scope === "global") delete used.slack.autoReply;
      else {
        delete used.slack.githubApp;
        delete used.slack.metabase;
      }
    }
    const keys = unusedKeys(settings, used, "");
    return keys.length > 0 ? [{ path: file.path, keys }] : [];
  });
}

export function globalSettingsPath(stateDir: string): string {
  return join(stateDir, SETTINGS_FILENAME);
}

function requireGlobalSettings(file: SettingsFile): SettingsFileConfig {
  const config = loadSettingsFile(file);
  if (!config) {
    throw new MissingGlobalSettingsError(file.path);
  }
  requireOneMetabaseKeyPerChannel(config.slack?.metabase ?? [], file.path);
  return config;
}

type MetabaseBinding = NonNullable<NonNullable<SettingsFileConfig["slack"]>["metabase"]>[number];
function requireOneMetabaseKeyPerChannel(bindings: readonly MetabaseBinding[], path: string) {
  for (const [index, { team, channel, connection }] of bindings.entries()) {
    const earlier = bindings.slice(0, index);
    if (earlier.some((other) => other.connection === connection))
      throw new Error(
        `Invalid settings file at ${path}: slack.metabase connection ${connection} is bound to more than one channel. Metabase query handles belong to the API key, so give each channel its own Metabase API key and OpenConnector connection.`,
      );
    if (earlier.some((other) => other.team === team && other.channel === channel))
      throw new Error(
        `Invalid settings file at ${path}: slack.metabase lists team ${team} channel ${channel} in more than one Metabase binding. Keep one binding per channel.`,
      );
  }
}

function requireString<T extends string>(value: T | undefined, path: string): T {
  if (!value) {
    throw new Error(
      `Missing required global setting: ${path}. Run \`mikan --onboard\` to create settings.json.`,
    );
  }
  return value;
}

function resolveAgentConfig(file: SettingsFile, office?: Office): AgentConfig {
  const global = normalizeSettingsConfig(requireGlobalSettings(file));
  const overrides = office ? officeSettingsOverrides(office) : {};
  const { provider, model, thinkingLevel, slack } = { ...global, ...overrides };
  return {
    provider: requireString(provider, "llm.provider"),
    model: requireString(model, "llm.model"),
    thinkingLevel: requireString(thinkingLevel, "llm.thinkingLevel"),
    sandbox: mergeSandboxSettings(global.sandbox, overrides.sandbox),
    slack,
    mcpServers: global.mcpServers,
  };
}

export function loadGlobalSettings(store: SettingsStore): AgentConfig {
  return resolveAgentConfig(settingsFile(store));
}

export function slackGitHubBinding(store: SettingsStore, team: string, channel: string) {
  const matches = requireGlobalSettings(settingsFile(store)).slack?.githubApp?.filter(
    (entry) => entry.team === team && entry.channel === channel,
  );
  return matches?.length === 1 ? matches[0] : undefined;
}
export function slackMetabaseBinding(store: SettingsStore, team: string, channel: string) {
  return requireGlobalSettings(settingsFile(store)).slack?.metabase?.find(
    (entry) => entry.team === team && entry.channel === channel,
  );
}
export function loadGithubPolicy(store: SettingsStore) {
  return parseGithubPolicy(requireGlobalSettings(settingsFile(store)).github);
}

function conversationSettings(office: Office): SettingsFile {
  const file = officeFile(office);
  if (file.files.read(SETTINGS_FILENAME) === undefined) writeSettingsFile(file, "{}\n");
  return file;
}

export function conversationSettingsPath(office: Office): string {
  return conversationSettings(office).path;
}

export function slackRoutingSnapshot(office: Office) {
  const local = loadSettingsFile(officeFile(office))?.slack;
  return Object.freeze({
    autoReply: local?.autoReply ?? "off",
    replyMode:
      local?.replyMode ??
      loadSettingsFile(officeGlobalFile(office))?.slack?.replyMode ??
      "top-level",
  } as const);
}
export function slackConversationAutoReplyMode(office: Office): SlackAutoReplyMode {
  return loadSettingsFile(conversationSettings(office))?.slack?.autoReply ?? "off";
}

export function setSlackConversationAutoReply(office: Office, mode: SlackAutoReplyMode): void {
  rewriteSettingsFile(conversationSettings(office), (existing) => ({
    ...existing,
    slack: { ...existing.slack, autoReply: mode === "off" ? undefined : mode },
  }));
}

export function officeSettingsOverrides(office: Office): Partial<AgentConfig> {
  return normalizeSettingsConfig(loadSettingsFile(conversationSettings(office)) ?? {});
}

export function resolveConversationSettings(office: Office): AgentConfig {
  return resolveAgentConfig(officeGlobalFile(office), office);
}

export function createGlobalSettingsFile(
  store: SettingsStore,
  choices: { llm?: OnboardLlmChoice; githubRepos?: string[] } = {},
): string {
  const file = settingsFile(store);
  if (file.files.read(SETTINGS_FILENAME) !== undefined) {
    throw new Error(`Global settings already exists at ${file.path}`);
  }
  const { llm, githubRepos } = choices;
  const settings: SettingsFileConfig = {
    ...ONBOARD_SETTINGS,
    llm: llm
      ? { ...ONBOARD_SETTINGS.llm, provider: llm.provider, model: llm.model }
      : ONBOARD_SETTINGS.llm,
    github: githubRepos ? { repos: githubRepos } : undefined,
  };
  writeSettingsFile(file, JSON.stringify(settings, null, 2));
  return file.path;
}

function hasDefinedValue(values: Record<string, unknown> | undefined): boolean {
  return values !== undefined && Object.values(values).some((value) => value !== undefined);
}

function compactSettingsConfig(config: SettingsFileConfig): SettingsFileConfig {
  return {
    llm: hasDefinedValue(config.llm) ? config.llm : undefined,
    sandbox: hasDefinedValue(config.sandbox) ? config.sandbox : undefined,
    slack: hasDefinedValue(config.slack) ? config.slack : undefined,
    github: hasDefinedValue(config.github) ? config.github : undefined,
    mcpServers: config.mcpServers,
    skills: config.skills,
  };
}

function patchSettingsConfig(
  existing: SettingsFileConfig,
  config: Partial<AgentConfig>,
): SettingsFileConfig {
  return {
    ...existing,
    llm: { ...existing.llm, ...definedLlm(config) },
    sandbox: mergeSandboxSettings(existing.sandbox, config.sandbox) ?? {},
    slack: {
      ...existing.slack,
      ...config.slack,
    },
    ...(config.mcpServers !== undefined ? { mcpServers: config.mcpServers } : {}),
  };
}

function rewriteSettingsFile(
  file: SettingsFile,
  change: (existing: SettingsFileConfig) => SettingsFileConfig,
): void {
  let existing: SettingsFileConfig;
  try {
    existing = loadSettingsFile(file) ?? (file.scope === "global" ? ONBOARD_SETTINGS : {});
  } catch (err) {
    const detail = errorMessage(err);
    const message = detail.startsWith("Malformed settings file")
      ? detail.replace("Malformed settings file", "Refusing to overwrite malformed settings file")
      : detail;
    throw new Error(message, { cause: err });
  }
  writeSettingsFile(file, JSON.stringify(compactSettingsConfig(change(existing)), null, 2));
}

export function updateGlobalSettings(store: SettingsStore, patch: Partial<AgentConfig>): void {
  rewriteSettingsFile(settingsFile(store), (existing) => patchSettingsConfig(existing, patch));
}

export function updateConversationSettings(office: Office, patch: Partial<AgentConfig>): void {
  rewriteSettingsFile(conversationSettings(office), (existing) =>
    patchSettingsConfig(existing, patch),
  );
}

export function officeSkillPatterns(office: Office): string[] {
  return loadSettingsFile(conversationSettings(office))?.skills ?? [];
}

export function loadSkillPatterns(office: Office): SkillPatterns {
  return {
    global: loadSettingsFile(officeGlobalFile(office))?.skills ?? [],
    conversation: officeSkillPatterns(office),
  };
}

export function updateSkillPatterns(
  office: Office,
  scope: keyof SkillPatterns,
  skills: readonly string[],
): void {
  rewriteSettingsFile(
    scope === "conversation" ? conversationSettings(office) : officeGlobalFile(office),
    (existing) => ({
      ...existing,
      skills: skills.length > 0 ? [...skills] : undefined,
    }),
  );
}

export function loadScopeMcpServers(office: Office): {
  global: Record<string, McpServerConfig>;
  conversation: Record<string, McpServerConfig>;
} {
  return {
    global: requireGlobalSettings(officeGlobalFile(office)).mcpServers ?? {},
    conversation: loadSettingsFile(conversationSettings(office))?.mcpServers ?? {},
  };
}
