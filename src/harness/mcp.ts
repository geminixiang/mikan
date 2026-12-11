import type {
  McpPreset,
  McpServerConfig,
  McpServerSummary,
  McpLoadError,
  McpToolsResult,
} from "./types.js";
import {
  McpClient,
  McpHttpError,
  StdioTransport,
  StreamableHttpTransport,
  type McpTransport,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";
import { defineTool, type ToolNamespace, type ToolRegistration } from "@earendil-works/pi-durable";
import { guardMcpToolResult } from "./mcp-result.js";
import { withLabelParameter, withoutLabel } from "./tools/host-fn-tool.js";
import { Type, type TSchema } from "typebox";

import { readStandardEnv } from "../env-manifest.js";
import * as log from "../log.js";
import { errorMessage, isRecord } from "../unknown-values.js";

const SERVER_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

export function isValidMcpServerName(name: string): boolean {
  return SERVER_NAME_RE.test(name);
}

const CREDENTIAL_NAME = String.raw`auth|token|bearer|secret|password|credential|api[-_]?key`;
const CREDENTIAL_FIELD_NAMES = [
  "token",
  "secret",
  "password",
  "passwd",
  "apikey",
  "key",
  "privatekey",
  "credential",
  "auth",
  "authorization",
  "bearer",
  "cookie",
  "session",
];
const CARRIER_KEY_RE = /^(headers|env)$/i;
const TOKEN_PREFIX_RE = /\b(gh[pousr]_|github_pat_|sk-|sk_(live|test)_|xox[a-z]-|glpat-)/i;
const KEY_VALUE_RE = new RegExp(String.raw`(${CREDENTIAL_NAME}|key)[\w-]*\s*[=:]\s*\S`, "i");
const BEARER_RE = /\bbearer\s+\S/i;
const CREDENTIAL_FLAG_RE = new RegExp(String.raw`^--?[\w-]*(${CREDENTIAL_NAME})[\w-]*$`, "i");
const HIGH_ENTROPY_MIN_LENGTH = 32;
const HIGH_ENTROPY_MIN_BITS = 3.5;
const INERT_MCP_SERVER =
  "inert in 2.0: shared credentials are not supported; use per-person OpenConnector";

function isCredentialFieldName(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/g, "");
  return CREDENTIAL_FIELD_NAMES.some((name) => normalized.includes(name));
}

function hasCredentialField(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasCredentialField);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, nested]) => {
    if (nested === undefined) return false;
    if (CARRIER_KEY_RE.test(key)) return !isRecord(nested) || Object.keys(nested).length > 0;
    return isCredentialFieldName(key) || hasCredentialField(nested);
  });
}

function bitsPerChar(text: string): number {
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function isHighEntropy(token: string): boolean {
  return (
    token.length >= HIGH_ENTROPY_MIN_LENGTH &&
    /[A-Za-z]/.test(token) &&
    /\d/.test(token) &&
    bitsPerChar(token) >= HIGH_ENTROPY_MIN_BITS
  );
}

function looksLikeToken(text: string): boolean {
  return (
    TOKEN_PREFIX_RE.test(text) ||
    KEY_VALUE_RE.test(text) ||
    BEARER_RE.test(text) ||
    text.split(/[^A-Za-z0-9_\-+=.~]/).some(isHighEntropy)
  );
}

function argvCarriesCredential(argv: readonly unknown[]): boolean {
  return argv.some((arg) => {
    const text = String(arg);
    return CREDENTIAL_FLAG_RE.test(text) || looksLikeToken(text);
  });
}

function urlCarriesCredential(url: string): boolean {
  if (!URL.canParse(url)) return true;
  const parsed = new URL(url);
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "") return true;
  return parsed.pathname.split("/").some((segment) => {
    try {
      return looksLikeToken(decodeURIComponent(segment));
    } catch {
      return true;
    }
  });
}

function carriesCredential(entry: Record<string, unknown>): boolean {
  return (
    hasCredentialField(entry) ||
    (typeof entry.url === "string" && urlCarriesCredential(entry.url)) ||
    (typeof entry.command === "string" && looksLikeToken(entry.command)) ||
    (Array.isArray(entry.args) && argvCarriesCredential(entry.args))
  );
}

export function mcpCommandName(command: string): string {
  const name = command.split(/[\\/]/).at(-1) ?? "";
  return looksLikeToken(name) ? "<redacted>" : name;
}

export function splitCredentialedMcpServers(servers: Record<string, McpServerConfig>): {
  connected: Record<string, McpServerConfig>;
  inert: string[];
} {
  const connected: Record<string, McpServerConfig> = {};
  const inert: string[] = [];
  for (const [name, entry] of Object.entries(servers)) {
    if (carriesCredential({ ...entry })) inert.push(name);
    else connected[name] = entry;
  }
  return { connected, inert };
}

export type StandardMcpParseResult =
  | { servers: Record<string, McpServerConfig>; error?: undefined }
  | { servers?: undefined; error: string };

export function parseStandardMcpServers(text: string): StandardMcpParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { error: `not valid JSON: ${errorMessage(err)}` };
  }
  if (!isRecord(parsed)) return { error: "expected a JSON object at the top level" };
  const map = "mcpServers" in parsed ? parsed.mcpServers : parsed;
  if (!isRecord(map)) return { error: '"mcpServers" must be an object keyed by server name' };
  if (Object.keys(map).length === 0) return { error: "no servers found in the pasted JSON" };
  const servers: Record<string, McpServerConfig> = {};
  for (const [name, entry] of Object.entries(map)) {
    if (!isValidMcpServerName(name)) {
      return {
        error: `invalid server name "${name}" (letters, digits, '_' or '-', starting with a letter)`,
      };
    }
    if (!isRecord(entry)) return { error: `"${name}" must be an object` };
    const hasCommand = typeof entry.command === "string" && entry.command.trim() !== "";
    const hasUrl = typeof entry.url === "string";
    if (hasUrl && !URL.canParse(entry.url as string)) {
      return { error: `"${name}": url is not a valid URL` };
    }
    if (carriesCredential(entry)) {
      return { error: `"${name}" carries a shared credential: ${INERT_MCP_SERVER}` };
    }
    if (hasCommand === hasUrl) {
      const detail = hasCommand
        ? "set only one of command / url"
        : "set either command (stdio) or url (HTTP)";
      return { error: `"${name}": ${detail}` };
    }
    servers[name] = {
      command: hasCommand ? (entry.command as string) : undefined,
      args: Array.isArray(entry.args) ? entry.args.map(String) : undefined,
      env: isRecord(entry.env) ? stringValues(entry.env) : undefined,
      url: hasUrl ? (entry.url as string) : undefined,
      headers: isRecord(entry.headers) ? stringValues(entry.headers) : undefined,
      disabled: entry.disabled === true ? true : undefined,
      description: typeof entry.description === "string" ? entry.description : undefined,
    };
  }
  return { servers };
}

function stringValues(map: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, String(v)]));
}

export function redactMcpUrl(url: string): string {
  return URL.canParse(url) ? new URL(url).origin : "<redacted>";
}

const MCP_PRESETS: readonly McpPreset[] = [
  {
    id: "metabase",
    name: "Metabase",
    description: "Query and explore analytics from your Metabase instance.",
    category: "Analytics",
    serverName: "metabase",
    sourceUrl: "https://github.com/metabase/metabase",
    setupUrl: "https://www.metabase.com/docs/latest/ai/mcp",
    server: { url: "https://{your-metabase.example.com}/api/metabase-mcp" },
    credentials: [
      {
        key: "url",
        label: "Metabase MCP server URL",
        description:
          "The full endpoint, for example https://metabase.example.com/api/metabase-mcp.",
        target: "url",
        required: true,
        secret: false,
      },
      {
        key: "x-api-key",
        label: "Metabase API key",
        description:
          "An API key whose Metabase permissions match the access you want mikan to have.",
        target: "header",
        required: true,
        secret: true,
      },
    ],
  },
];

export function listMcpPresets(): readonly McpPreset[] {
  return MCP_PRESETS;
}

export function findMcpPreset(id: string): McpPreset | undefined {
  return MCP_PRESETS.find((preset) => preset.id === id);
}

export function materializeMcpPreset(
  preset: McpPreset,
  values: Record<string, string>,
): McpServerConfig {
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  let url = preset.server.url;
  for (const credential of preset.credentials) {
    const value = values[credential.key]?.trim() ?? "";
    if (!value) {
      if (credential.required) throw new Error(`${credential.label} is required`);
      continue;
    }
    const formatted = `${credential.valuePrefix ?? ""}${value}`;
    if (credential.target === "env") env[credential.key] = formatted;
    else if (credential.target === "header") headers[credential.key] = formatted;
    else {
      if (!URL.canParse(formatted) || !/^https?:/.test(new URL(formatted).protocol)) {
        throw new Error(`${credential.label} must be a valid HTTP URL`);
      }
      url = formatted;
    }
  }
  return {
    ...preset.server,
    args: preset.server.args ? [...preset.server.args] : undefined,
    url,
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

const CONNECT_TIMEOUT_MS = 15_000;

const CALL_TIMEOUT_MS = 120_000;

const INHERITED_ENV_KEYS = ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"];

function inheritedEnvironment(): Record<string, string> {
  return Object.fromEntries(
    INHERITED_ENV_KEYS.flatMap((key) => {
      const value = readStandardEnv(key);
      return value === undefined || value.startsWith("()") ? [] : [[key, value]];
    }),
  );
}

const ERROR_BODY_CHARS = 300;

function describeLoadError(error: unknown): string {
  const message = errorMessage(error);
  if (!(error instanceof McpHttpError)) return message;
  const body = error.body.trim().slice(0, ERROR_BODY_CHARS);
  if (!body || message.includes(body.slice(0, 40))) return message;
  return `${message} (HTTP ${error.status}): ${body}`;
}

function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function buildTransport(name: string, config: McpServerConfig): McpTransport {
  if (config.command && config.url) {
    throw new Error(`server "${name}" sets both command and url; pick one transport`);
  }
  if (config.command) {
    return new StdioTransport({
      command: config.command,
      args: config.args ?? [],
      env: { ...inheritedEnvironment(), ...config.env },
      inheritEnv: false,
      stderr: "pipe",
    });
  }
  if (config.url) {
    return new StreamableHttpTransport({ url: config.url, headers: config.headers });
  }
  throw new Error(`server "${name}" sets neither command nor url`);
}

async function connectServer(
  name: string,
  config: McpServerConfig,
  signal?: AbortSignal,
): Promise<{ client: McpClient; tools: ToolRegistration[]; instructions?: string }> {
  const client = new McpClient({
    name: "mikan",
    version: "1.0.0",
    requestTimeoutMs: CONNECT_TIMEOUT_MS,
  });
  try {
    await untilAborted(client.connect(buildTransport(name, config)), signal);
    const listed = await client.listTools({ timeoutMs: CONNECT_TIMEOUT_MS, signal });
    const tools: ToolRegistration[] = listed.map((mcpTool) => {
      const ownsLabel = Object.hasOwn(schemaProperties(mcpTool.inputSchema), "label");
      return defineTool({
        name: `mcp__${name}__${mcpTool.name}`,
        callers: ["tools"],
        description: mcpTool.description ?? `${mcpTool.name} (MCP server "${name}")`,
        parameters: ownsLabel
          ? mcpTool.inputSchema
          : withLabelParameter<McpInputSchema>(
              { ...mcpTool.inputSchema, type: "object" },
              "required",
            ),
        structuredOutputSchema: mcpResultSchema(mcpTool.outputSchema),
        execute: async (params, api, context) => {
          const result = await client.callTool(
            mcpTool.name,
            ownsLabel ? (params as Record<string, unknown>) : withoutLabel(params),
            { timeoutMs: CALL_TIMEOUT_MS, signal: context.abortSignal },
          );
          return guardMcpToolResult(result, api.env, context);
        },
      });
    });
    const instructions = client.instructions?.trim();
    return { client, tools, instructions: instructions || undefined };
  } catch (error) {
    try {
      await client.close();
    } catch (closeError) {
      log.logWarning("MCP client rollback failed", String(closeError));
    }
    throw error;
  }
}

type McpInputSchema = McpTool["inputSchema"];

function schemaProperties(schema: McpInputSchema): Record<string, unknown> {
  return isRecord(schema.properties) ? schema.properties : {};
}

function mcpResultSchema(structuredContent: Record<string, unknown> | undefined): TSchema {
  return Type.Object({
    content: Type.Array(Type.Object({})),
    ...(structuredContent
      ? { structuredContent: Type.Optional(Type.Unsafe(structuredContent)) }
      : {}),
    isError: Type.Optional(Type.Boolean()),
    _meta: Type.Optional(Type.Object({})),
  });
}

function serverSummary(server: McpServerSummary): string {
  const text = server.description?.trim() || server.instructions?.trim() || "";
  return (text.split("\n", 1)[0] ?? "").trim();
}

export function mcpServerNamespace(server: McpServerSummary): ToolNamespace {
  return {
    name: `mcp__${server.name}`,
    description: serverSummary(server) || `MCP server ${server.name}`,
    instructions: server.instructions,
  };
}

export async function loadMcpTools(
  servers: Record<string, McpServerConfig>,
  signal?: AbortSignal,
): Promise<McpToolsResult> {
  const clients: McpClient[] = [];
  const tools: ToolRegistration[] = [];
  const errors: McpLoadError[] = [];
  const summaries: McpServerSummary[] = [];

  const entries = Object.entries(servers).filter(([, config]) => !config.disabled);
  const results = await Promise.allSettled(
    entries.map(async ([name, config]) => {
      if (carriesCredential({ ...config })) throw new Error(INERT_MCP_SERVER);
      if (!isValidMcpServerName(name)) {
        throw new Error(
          `server name "${name}" is invalid: use letters, digits, "_" or "-", starting with a letter`,
        );
      }
      return { name, ...(await connectServer(name, config, signal)) };
    }),
  );
  for (const [index, result] of results.entries()) {
    const name = entries[index]![0];
    if (result.status === "rejected") {
      errors.push({ server: name, error: describeLoadError(result.reason) });
      continue;
    }
    clients.push(result.value.client);
    tools.push(...result.value.tools);
    const config = entries[index]![1];
    summaries.push({
      name,
      description: config.description,
      instructions: result.value.instructions,
    });
  }

  return {
    tools,
    errors,
    servers: summaries,
    dispose: async () => {
      const closes = await Promise.allSettled(clients.map((client) => client.close()));
      for (const close of closes) {
        if (close.status === "rejected") {
          log.logWarning("MCP client close failed", String(close.reason));
        }
      }
    },
  };
}
