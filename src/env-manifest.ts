import { REGISTRY_MAX_BYTES, REGISTRY_FILENAME } from "./office/registry-file.js";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { atomicWritePrivateFile } from "./file-guards.js";
import { descriptorDirectory } from "./infrastructure/directory-descriptor.js";
import { errorCode, isRecord } from "./unknown-values.js";

export function loadMikanEnv(file: string, env: NodeJS.ProcessEnv = process.env): void {
  for (const line of readFileSync(file, "utf8").split("\n").toReversed()) {
    const trimmed = line.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0 || trimmed.startsWith("#")) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    env[key] ??= quoted ? value.slice(1, -1) : value;
  }
}

export function readEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  if (raw) return raw;

  const prefixed = process.env[`MIKAN_${name}`]?.trim();
  return prefixed || undefined;
}

export function readStandardEnv(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

export const ENV_MANIFEST: readonly EnvGroup[] = [
  {
    key: "slack",
    title: "Slack",
    kind: "platform",
    vars: [
      {
        name: "SLACK_APP_TOKEN",
        required: true,
        secret: true,
        doc: "Socket-mode app token (xapp-…)",
      },
      { name: "SLACK_BOT_TOKEN", required: true, secret: true, doc: "Bot token (xoxb-…)" },
    ],
  },
  {
    key: "telegram",
    title: "Telegram",
    kind: "platform",
    vars: [{ name: "TELEGRAM_BOT_TOKEN", required: true, secret: true, doc: "BotFather token" }],
  },
  {
    key: "discord",
    title: "Discord",
    kind: "platform",
    vars: [{ name: "DISCORD_BOT_TOKEN", required: true, secret: true, doc: "Bot token" }],
  },
  {
    key: "github",
    title: "GitHub",
    kind: "platform",
    doc: "Issue/PR conversations as a bound GitHub account, driven by webhooks (needs LINK_PORT and github.repos in settings.json)",
    vars: [
      {
        name: "GITHUB_AGENT_TOKEN",
        required: true,
        secret: true,
        doc: "Fine-grained PAT of the agent account; mikan acts on GitHub only as it",
      },
      {
        name: "GITHUB_WEBHOOK_SECRET",
        required: true,
        secret: true,
        doc: "Secret of the webhook that delivers to <LINK_URL>/github/webhook",
      },
    ],
  },
  {
    key: "llm",
    title: "LLM providers",
    kind: "feature",
    vars: [
      { name: "ANTHROPIC_API_KEY", secret: true, doc: "Anthropic API key" },
      { name: "OPENAI_API_KEY", secret: true, doc: "OpenAI API key" },
      {
        name: "OPENROUTER_API_KEY",
        secret: true,
        doc: "OpenRouter API key (chat models routed through OpenRouter, and Jev's first choice in harness/jev.ts)",
      },
    ],
  },
  {
    key: "link",
    title: "Link/OAuth server",
    kind: "feature",
    doc: "Credential onboarding links, session view, and the Admin portal",
    vars: [
      { name: "LINK_URL", doc: "Externally visible base URL, e.g. https://mikan.example.com" },
      { name: "LINK_PORT", doc: "Listen port (default 8181 when LINK_URL is set)" },
      {
        name: "LINK_HOST",
        doc: "Listen address (default 127.0.0.1, for a reverse proxy on the same host)",
      },
      { name: "GITHUB_OAUTH_CLIENT_ID", doc: "GitHub OAuth app for /login linking" },
      { name: "GITHUB_OAUTH_CLIENT_SECRET", secret: true, doc: "GitHub OAuth app secret" },
      { name: "GOOGLE_CLOUD_SDK_CLIENT_ID", doc: "Google Cloud SDK OAuth client for /login" },
      {
        name: "GOOGLE_CLOUD_SDK_CLIENT_SECRET",
        secret: true,
        doc: "Google Cloud SDK OAuth secret",
      },
      {
        name: "GOOGLE_CLOUD_SDK_OAUTH_SCOPES",
        doc: "Scopes /login requests for Google Cloud SDK (space-separated)",
      },
      {
        name: "GITHUB_OAUTH_SCOPES",
        doc: "Scopes /login requests from GitHub (default repo read:user user:email read:org gist)",
      },
    ],
  },
  {
    key: "openconnector",
    title: "OpenConnector",
    kind: "feature",
    doc: "Optional personal accounts in DMs. Leave both variables unset to run without OpenConnector.",
    vars: [
      {
        name: "OPENCONNECTOR_ENDPOINT",
        doc: "OpenConnector MCP endpoint (https://oc.example.com/mcp); set LINK_URL for login links",
      },
      {
        name: "OPENCONNECTOR_ADMIN_TOKEN",
        secret: true,
        doc: "Host-only admin token for personal OpenConnector access",
      },
    ],
  },
  {
    key: "sandbox",
    title: "Sandbox",
    kind: "feature",
    vars: [
      {
        name: "SANDBOX_NETWORK_POOL",
        doc: "Reserved non-overlapping RFC1918 IPv4 CIDR (/16 through /28) for isolated /28 sandbox bridges. Default: 10.240.0.0/16.",
      },
      {
        name: "CONTAINER_ENGINE",
        doc: "Override the container engine for container:* and oci:* sandboxes; by default mikan uses the first of nerdctl, podman, docker that answers `info`",
      },
    ],
  },
  {
    key: "observability",
    title: "Observability",
    kind: "feature",
    vars: [
      { name: "SENTRY_DSN", secret: true, doc: "Sentry DSN; Sentry is off while it is unset" },
      {
        name: "SENTRY_ENVIRONMENT",
        deploy: false,
        doc: "Sentry environment tag (default production)",
      },
      {
        name: "SENTRY_TRACES_SAMPLE_RATE",
        deploy: false,
        doc: "Sentry trace sample rate, 0 to 1 (default 1; ignored with OTLP traces)",
      },
    ],
  },
  {
    key: "otel",
    title: "OpenTelemetry",
    kind: "feature",
    folded: true,
    doc: "Standard OTEL_* exporter variables; mikan sends OTLP over HTTP/protobuf",
    vars: [
      { name: "OTEL_SDK_DISABLED", doc: "Set to true to disable OpenTelemetry" },
      { name: "OTEL_SERVICE_NAME", doc: "OTLP service name (default mikan)" },
      {
        name: "OTEL_RESOURCE_ATTRIBUTES",
        secret: true,
        doc: "Comma-separated safe resource attrs",
      },
      { name: "OTEL_TRACES_EXPORTER", doc: "Trace exporter: otlp or none" },
      { name: "OTEL_METRICS_EXPORTER", doc: "Metrics exporter: otlp or none" },
      { name: "OTEL_EXPORTER_OTLP_ENDPOINT", secret: true, doc: "Base OTLP HTTP endpoint" },
      { name: "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", secret: true, doc: "OTLP traces endpoint" },
      { name: "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT", secret: true, doc: "OTLP metrics endpoint" },
      { name: "OTEL_EXPORTER_OTLP_HEADERS", secret: true, doc: "Shared OTLP auth headers" },
      { name: "OTEL_EXPORTER_OTLP_TRACES_HEADERS", secret: true, doc: "OTLP trace headers" },
      { name: "OTEL_EXPORTER_OTLP_METRICS_HEADERS", secret: true, doc: "OTLP metric headers" },
      { name: "OTEL_EXPORTER_OTLP_PROTOCOL", doc: "OTLP protocol; http/protobuf supported" },
      { name: "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", doc: "Trace protocol override" },
      { name: "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL", doc: "Metric protocol override" },
      { name: "OTEL_EXPORTER_OTLP_TIMEOUT", doc: "Shared OTLP timeout in milliseconds" },
      { name: "OTEL_EXPORTER_OTLP_TRACES_TIMEOUT", doc: "Trace timeout in milliseconds" },
      { name: "OTEL_EXPORTER_OTLP_METRICS_TIMEOUT", doc: "Metric timeout in milliseconds" },
      { name: "OTEL_METRIC_EXPORT_INTERVAL", doc: "Metric export interval in milliseconds" },
      { name: "OTEL_METRIC_EXPORT_TIMEOUT", doc: "Metric export timeout in milliseconds" },
    ],
  },
];

function movedToSettings(key: string): string {
  return `set ${key} in ~/.mikan/settings.json`;
}

const NO_GITHUB_APP = "removed; GitHub runs as the account of GITHUB_AGENT_TOKEN";

const WORKSPACE_OAUTH = "retired; configure Google Workspace OAuth in OpenConnector";

const RETIRED_ENV: readonly { name: string; note: string }[] = [
  { name: "GOOGLE_WORKSPACE_CLI_CLIENT_ID", note: WORKSPACE_OAUTH },
  { name: "GOOGLE_WORKSPACE_CLI_CLIENT_SECRET", note: WORKSPACE_OAUTH },
  { name: "GOOGLE_WORKSPACE_CLI_OAUTH_SCOPES", note: WORKSPACE_OAUTH },
  { name: "GITHUB_REPOS", note: movedToSettings("github.repos") },
  { name: "GITHUB_PUBLIC_REPOS", note: movedToSettings("github.publicRepos") },
  { name: "GITHUB_USERS", note: movedToSettings("github.users") },
  {
    name: "GITHUB_MIN_PERMISSION",
    note: movedToSettings("github.minPermission"),
  },
  { name: "GITHUB_TRIGGERS", note: movedToSettings("github.triggers") },
  {
    name: "GITHUB_CAPABILITIES",
    note: movedToSettings("github.capabilities"),
  },
  { name: "GITHUB_APP_ID", note: NO_GITHUB_APP },
  { name: "GITHUB_APP_PRIVATE_KEY_PATH", note: NO_GITHUB_APP },
  { name: "GITHUB_INSTALLATION_ID", note: NO_GITHUB_APP },
  {
    name: "OAUTH_SERVICES_JSON",
    note: "removed; /login offers the services in src/vault/credentials.ts",
  },
  {
    name: "HTTP_IDLE_TIMEOUT",
    note: "removed; outbound HTTP streams time out after 5 minutes",
  },
  { name: "SENTRY_ENABLED", note: "removed; leave SENTRY_DSN unset to turn Sentry off" },
  { name: "STATE_DIR", note: "removed; state always lives in ~/.mikan" },
  { name: "CLOUDFLARE_SANDBOX_URL", note: "removed with the cloudflare sandbox" },
  { name: "CLOUDFLARE_SANDBOX_TOKEN", note: "removed with the cloudflare sandbox" },
];

export function retiredEnvWarnings(
  env: (name: string) => string | undefined = (name) => process.env[name]?.trim() || undefined,
): string[] {
  return RETIRED_ENV.flatMap(({ name, note }) =>
    [name, `MIKAN_${name}`]
      .filter((spelling) => env(spelling))
      .map((spelling) => `${spelling}: ${note}`),
  );
}

type EnvLookup = (name: string) => string | undefined;

export function platformIsActive(key: string, env: EnvLookup = readEnv): boolean {
  const group = ENV_MANIFEST.find((candidate) => candidate.key === key);
  if (!group) throw new Error(`Unknown env-manifest group: ${key}`);
  return group.vars.filter((spec) => spec.required).every((spec) => env(spec.name));
}

function platformRecipe(group: EnvGroup): string {
  const required = group.vars.filter((spec) => spec.required).map((spec) => spec.name);
  return `${group.title}: ${required.join(" + ")}`;
}

export function envSummaryLines(): string[] {
  return ENV_MANIFEST.filter((group) => group.kind === "platform").map(
    (group) => `  ${platformRecipe(group)}`,
  );
}

export function noPlatformsMessage(): string {
  return `No platform tokens found. Set one of:\n${envSummaryLines().join("\n")}`;
}

export function envReport(env: EnvLookup = readEnv): string {
  const lines: string[] = [];
  for (const group of ENV_MANIFEST) {
    const active =
      group.kind === "platform"
        ? platformIsActive(group.key, env)
          ? " — active"
          : " — inactive"
        : "";
    if (group.folded) {
      const set = group.vars.filter((spec) => env(spec.name)).length;
      const pattern = `${group.vars[0]!.name.split("_")[0]}_*`;
      lines.push(group.title);
      lines.push(`  ${pattern.padEnd(36)} ${set} of ${group.vars.length} set  ${group.doc ?? ""}`);
      lines.push("");
      continue;
    }
    lines.push(`${group.title}${active}${group.doc ? ` · ${group.doc}` : ""}`);
    for (const spec of group.vars) {
      const status = env(spec.name) ? "set" : "unset";
      const marks = [spec.required ? "required" : "", spec.secret ? "secret" : ""]
        .filter(Boolean)
        .join(", ");
      lines.push(
        `  ${spec.name.padEnd(36)} ${status.padEnd(6)}${marks ? ` [${marks}]` : ""}  ${spec.doc}`,
      );
    }
    lines.push("");
  }
  lines.push("Each var also accepts a MIKAN_-prefixed alias (e.g. MIKAN_LINK_URL).");
  return lines.join("\n");
}

export function envSetReport(env: EnvLookup = readEnv): string {
  const set = ENV_MANIFEST.flatMap((group) => group.vars).filter((spec) => env(spec.name));
  return [
    "Variables set:",
    ...set.map((spec) => `  ${spec.name.padEnd(36)} ${spec.doc}`),
    "Run `mikan env` to see every variable mikan reads.",
  ].join("\n");
}

export function resolveLinkListenHost(
  read: (name: string) => string | undefined = readEnv,
): string {
  return read("LINK_HOST") ?? "127.0.0.1";
}

export function resolveLinkBaseUrl(): string | undefined {
  const raw = readEnv("LINK_URL");
  if (!raw) return undefined;
  return raw.replace(/\/+$/, "");
}

interface EnvVarSpec {
  name: string;
  required?: boolean;
  secret?: boolean;
  deploy?: boolean;
  doc: string;
}

export interface EnvGroup {
  key: string;
  title: string;
  kind: "platform" | "feature";
  vars: EnvVarSpec[];
  doc?: string;
  folded?: boolean;
}

const MIGRATION_RECORD_FILENAME = "migrations.json";
const WORKSPACE_BASELINE_FILENAME = ".mikan-baseline.json";
const ONBOARDING_LOCK_FILENAME = ".onboarding.lock";
const MAX_RECORD_BYTES = 64 * 1024;
const RELEASED_MIGRATION_IDS: readonly string[] = Object.freeze([
  "0001-office-layout",
  "0003-conversation-settings",
  "0005-workspace-events",
  "0006-sandbox-containers",
  "0007-models-json",
  "0008-office-sessions",
  "0009-sessions-sqlite",
  "0012-legacy-office-files",
  "0013-session-usage",
  "0014-office-log-repair",
  "0015-host-owned-office-state",
]);
const FRESH_BASELINE_NOTE = "baseline: fresh 2.0.0";
const UNMIGRATED_STATE_MESSAGE = "upgrade to 1.8.x, run `mikan migrate`, then follow UPGRADE-2.0.0";

interface PinnedDir {
  readonly path: string;
  readonly fd: number;
  readonly dev: number;
  readonly ino: number;
}

function ownUid(): number | undefined {
  return process.getuid?.();
}

function pinDir(path: string): PinnedDir {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    throw new Error(`Expected a directory that is not a symbolic link: ${path}`, { cause: error });
  }
  const stat = fstatSync(fd);
  const uid = ownUid();
  if (uid !== undefined && stat.uid !== uid) {
    closeSync(fd);
    throw new Error(`Directory ${path} is not owned by this user`);
  }
  if (stat.mode & 0o022) {
    closeSync(fd);
    throw new Error(`Directory ${path} is writable by other users`);
  }
  return { path, fd, dev: stat.dev, ino: stat.ino };
}

function ancestorsOf(path: string): string[] {
  const ancestors: string[] = [];
  for (let current = dirname(path); ; current = dirname(current)) {
    ancestors.push(current);
    if (dirname(current) === current) return ancestors;
  }
}

function nearestExisting(path: string): string {
  for (let current = path; ; current = dirname(current)) {
    try {
      return realpathSync(current);
    } catch (error) {
      if (errorCode(error) !== "ENOENT" || dirname(current) === current) throw error;
    }
  }
}

function assertTrustedAncestors(root: string): void {
  const lexical = resolve(root);
  const physical = nearestExisting(lexical);
  const uid = ownUid();
  for (const ancestor of new Set([...ancestorsOf(lexical), physical, ...ancestorsOf(physical)])) {
    if (ancestor === lexical) continue;
    let stat;
    try {
      stat = lstatSync(ancestor);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    if (uid !== undefined && stat.uid !== 0 && stat.uid !== uid) {
      throw new Error(
        `${ancestor} is owned by another user; move ${root} under a directory you or root own`,
      );
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.mode & 0o022 && !(stat.mode & 0o1000)) {
      throw new Error(
        `${ancestor} is writable by other users and not sticky; move ${root} under a directory only you or root can change`,
      );
    }
  }
}

function pinnedPath(dir: PinnedDir, name: string): string {
  try {
    return join(descriptorDirectory(dir.fd), name);
  } catch {
    return join(dir.path, name);
  }
}

function assertUnmoved(dir: PinnedDir): void {
  let stat;
  try {
    stat = lstatSync(dir.path);
  } catch (error) {
    throw new Error(`Directory ${dir.path} was removed`, { cause: error });
  }
  if (stat.isSymbolicLink() || stat.dev !== dir.dev || stat.ino !== dir.ino) {
    throw new Error(`Directory ${dir.path} was replaced`);
  }
}

function readPrivateRecord(
  dir: PinnedDir,
  name: string,
  maxBytes = MAX_RECORD_BYTES,
): string | undefined {
  const path = pinnedPath(dir, name);
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    if (errorCode(error) === "ELOOP") {
      throw new Error(`Refusing to follow a symbolic link: ${join(dir.path, name)}`, {
        cause: error,
      });
    }
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    const uid = ownUid();
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error(`Expected a single regular file: ${join(dir.path, name)}`);
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error(`${join(dir.path, name)} is not owned by this user`);
    }
    if (stat.mode & 0o077) throw new Error(`${join(dir.path, name)} is not private`);
    if (stat.size > maxBytes) {
      throw new Error(`Expected at most ${maxBytes} bytes: ${join(dir.path, name)}`);
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!count) throw Error("Private record truncated");
      offset += count;
    }
    if (fstatSync(fd).size !== offset) throw Error("Private record changed");
    return buffer.toString("utf-8");
  } finally {
    closeSync(fd);
  }
}

export function pinOperatorInstallation(stateDir: string, settingsName: string) {
  if (
    !settingsName ||
    settingsName === "." ||
    settingsName === ".." ||
    basename(settingsName) !== settingsName
  )
    throw new Error("Expected a settings filename");
  if (ownUid() === undefined) throw new Error("Cannot verify the local operator UID");
  assertTrustedAncestors(stateDir);
  const dir = pinDir(stateDir);
  let open = true;
  function checkOwner() {
    if (!open || fstatSync(dir.fd).uid !== ownUid())
      throw new Error("Operator installation is not current");
    assertUnmoved(dir);
  }
  return Object.freeze({
    identity() {
      checkOwner();
      const { dev, ino } = fstatSync(dir.fd, { bigint: true });
      return `${dev}:${ino}`;
    },
    readRegistry() {
      checkOwner();
      return readPrivateRecord(dir, REGISTRY_FILENAME, REGISTRY_MAX_BYTES);
    },
    inspectSettings() {
      checkOwner();
      const displayPath = join(dir.path, settingsName);
      let stat;
      try {
        stat = lstatSync(pinnedPath(dir, settingsName));
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
      if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== ownUid()))
        throw new Error("Unsafe operator settings file");
      return Object.freeze({ exists: !!stat, displayPath });
    },
    close() {
      if (open) closeSync(dir.fd);
      open = false;
    },
  });
}

function publishNoReplace(dir: PinnedDir, name: string, content: string): void {
  assertUnmoved(dir);
  atomicWritePrivateFile(pinnedPath(dir, name), content, true);
  assertUnmoved(dir);
}

function parseJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid migration record JSON at ${path}`, { cause: error });
  }
}

interface MigrationRecord {
  installation: string | undefined;
  ids: ReadonlySet<string>;
}

function parseMigrationRecord(text: string, path: string): MigrationRecord {
  const value = parseJson(text, path);
  if (!isRecord(value) || !Array.isArray(value.applied)) {
    throw new Error(`Invalid migration record at ${path}`);
  }
  const ids = value.applied.map((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.appliedAt !== "string") {
      throw new Error(`Invalid migration record entry at ${path}`);
    }
    return entry.id;
  });
  if (!("installation" in value)) return { installation: undefined, ids: new Set(ids) };
  if (typeof value.installation !== "string" || value.installation === "") {
    throw new Error(`Invalid installation ID in migration record at ${path}`);
  }
  return { installation: value.installation, ids: new Set(ids) };
}

function workspaceInstallation(workspace: PinnedDir): string | undefined {
  const path = join(workspace.path, WORKSPACE_BASELINE_FILENAME);
  const text = readPrivateRecord(workspace, WORKSPACE_BASELINE_FILENAME);
  if (text === undefined) return undefined;
  const value = parseJson(text, path);
  if (!isRecord(value) || typeof value.installation !== "string") {
    throw new Error(`Invalid workspace baseline at ${path}`);
  }
  return value.installation;
}

function closePinned(dirs: readonly PinnedDir[]): void {
  for (const dir of dirs) closeSync(dir.fd);
}

interface StateFence {
  close(): void;
  assertUnchanged(): void;
}

function holdsAnyDirectory(dir: PinnedDir, names: readonly string[]): boolean {
  return names.some((name) =>
    lstatSync(pinnedPath(dir, name), { throwIfNoEntry: false })?.isDirectory(),
  );
}

export function assertStateMigrated(
  stateDir: string,
  workspaceDir: string,
  legacyOfficeKeys: () => readonly string[],
): StateFence {
  try {
    lstatSync(stateDir);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    throw new Error(`No mikan state at ${stateDir}: run \`mikan onboard\` first`, {
      cause: error,
    });
  }
  assertTrustedAncestors(stateDir);
  assertTrustedAncestors(workspaceDir);
  const state = pinDir(stateDir);
  const pinned = [state];
  try {
    try {
      lstatSync(pinnedPath(state, ONBOARDING_LOCK_FILENAME));
      throw new Error(
        `Onboarding is in progress for ${stateDir}; wait for it, or remove ${join(stateDir, ONBOARDING_LOCK_FILENAME)} if none is running`,
      );
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    const recordPath = join(stateDir, MIGRATION_RECORD_FILENAME);
    const text = readPrivateRecord(state, MIGRATION_RECORD_FILENAME);
    const record = text === undefined ? undefined : parseMigrationRecord(text, recordPath);
    if (!record || RELEASED_MIGRATION_IDS.some((id) => !record.ids.has(id))) {
      throw new Error(`State at ${stateDir} is not migrated: ${UNMIGRATED_STATE_MESSAGE}`);
    }
    const workspace = pinDir(workspaceDir);
    pinned.push(workspace);
    const registered = record.installation === undefined ? legacyOfficeKeys() : [];
    if (
      workspaceInstallation(workspace) !== record.installation ||
      (registered.length > 0 && !holdsAnyDirectory(workspace, registered))
    ) {
      throw new Error(
        `Workspace ${workspaceDir} does not belong to the installation at ${stateDir}: use the original state and workspace pair`,
      );
    }
    return Object.freeze({
      close: () => closePinned(pinned.splice(0)),
      assertUnchanged: () => {
        if (!pinned.length) throw Error("Closed state fence");
        for (const dir of pinned) assertUnmoved(dir);
      },
    });
  } catch (error) {
    closePinned(pinned);
    throw error;
  }
}

function createExclusiveDir(path: string): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(path, { mode: 0o700 });
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
}

interface Onboarding {
  recordFreshBaseline(): void;
  release(): void;
}

export function beginOnboarding(stateDir: string, workspaceDir: string): Onboarding {
  assertTrustedAncestors(stateDir);
  assertTrustedAncestors(workspaceDir);
  const createdState = createExclusiveDir(stateDir);
  const state = pinDir(stateDir);
  const lockPath = pinnedPath(state, ONBOARDING_LOCK_FILENAME);
  let lock: number;
  try {
    lock = openSync(
      lockPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    closeSync(state.fd);
    if (errorCode(error) === "EEXIST") {
      throw new Error(`Another onboarding holds ${join(stateDir, ONBOARDING_LOCK_FILENAME)}`, {
        cause: error,
      });
    }
    throw error;
  }
  writeFileSync(lock, `${process.pid}\n`);
  const createdWorkspace = createdState && createExclusiveDir(workspaceDir);
  const workspace = createdWorkspace ? pinDir(workspaceDir) : undefined;
  let open = true;
  const release = () => {
    if (!open) return;
    open = false;
    closeSync(lock);
    assertUnmoved(state);
    unlinkSync(lockPath);
    closePinned(workspace ? [state, workspace] : [state]);
  };
  return Object.freeze({
    recordFreshBaseline() {
      if (!open) throw new Error("Onboarding was already released");
      if (!workspace) return;
      const installation = randomUUID();
      const appliedAt = new Date().toISOString();
      const applied = RELEASED_MIGRATION_IDS.map((id) => ({
        id,
        appliedAt,
        note: FRESH_BASELINE_NOTE,
      }));
      publishNoReplace(
        workspace,
        WORKSPACE_BASELINE_FILENAME,
        `${JSON.stringify({ installation, recordedAt: appliedAt }, null, 2)}\n`,
      );
      publishNoReplace(
        state,
        MIGRATION_RECORD_FILENAME,
        `${JSON.stringify({ installation, applied }, null, 2)}\n`,
      );
    },
    release,
  });
}
