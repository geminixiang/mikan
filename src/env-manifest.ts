import { readMikanEnvFile } from "./env-file.js";
import { RUN_CREDENTIALS_DIR } from "./harness/execution-resolver.js";
import { REGISTRY_LOCK_FILENAME, SLACK_BLOCKKIT_DIRNAME } from "./office/index.js";
import { SETTINGS_FILENAME } from "./settings/index.js";
import { REGISTRY_MAX_BYTES, REGISTRY_FILENAME } from "./office/registry-file.js";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  assertStateDirOutsideWorkspace,
  atomicWritePrivateFile,
  containsPhysicalDirectory,
  installationPathKey,
  openDirectoryNoFollow,
  physicalPath,
  withReadableFileNoFollow,
} from "./file-guards.js";
import { descriptorDirectory, readExact } from "./infrastructure/directory-descriptor.js";
import { errorCode, isRecord } from "./unknown-values.js";

export function loadMikanEnv(file: string, env: NodeJS.ProcessEnv = process.env): void {
  for (const [key, value] of Object.entries(readMikanEnvFile(file))) env[key] ??= value;
}

export function readEnv(name: string): string | undefined {
  return readStandardEnv(name) ?? readStandardEnv(`MIKAN_${name}`);
}

export function readStandardEnv(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

function envGroup(
  key: string,
  title: string,
  variables: Record<string, string | Omit<EnvVarSpec, "name">>,
  { folded, doc }: Pick<EnvGroup, "folded" | "doc"> = {},
): EnvGroup {
  return {
    key,
    title,
    kind: "feature",
    folded,
    doc,
    vars: Object.entries(variables).map(([name, variable]) =>
      typeof variable === "string" ? { name, doc: variable } : Object.assign({ name }, variable),
    ),
  };
}

function secretVar(doc: string): Omit<EnvVarSpec, "name"> {
  return { secret: true, doc };
}

interface PlatformEnvGroup extends EnvGroup {
  kind: "platform";
  vars: (EnvVarSpec & { required: true; secret: true })[];
}

function platformEnv(
  key: string,
  title: string,
  credentials: Record<string, string>,
  doc?: string,
): PlatformEnvGroup {
  return {
    key,
    title,
    kind: "platform",
    doc,
    vars: Object.entries(credentials).map(([name, description]) => ({
      name,
      required: true,
      secret: true,
      doc: description,
    })),
  };
}

export const PLATFORM_ENV_GROUPS: readonly PlatformEnvGroup[] = [
  platformEnv("slack", "Slack", {
    SLACK_APP_TOKEN: "Socket-mode app token (xapp-…)",
    SLACK_BOT_TOKEN: "Bot token (xoxb-…)",
  }),
  platformEnv("telegram", "Telegram", { TELEGRAM_BOT_TOKEN: "BotFather token" }),
  platformEnv("discord", "Discord", { DISCORD_BOT_TOKEN: "Bot token" }),
  platformEnv(
    "github",
    "GitHub",
    {
      GITHUB_AGENT_TOKEN: "Fine-grained PAT of the agent account; mikan acts on GitHub only as it",
      GITHUB_WEBHOOK_SECRET: "Secret of the webhook that delivers to <LINK_URL>/github/webhook",
    },
    "Issue/PR conversations as a bound GitHub account, driven by webhooks (needs LINK_PORT and github.repos in settings.json)",
  ),
];

export const ENV_MANIFEST: readonly EnvGroup[] = [
  ...PLATFORM_ENV_GROUPS,
  envGroup("llm", "LLM providers", {
    ANTHROPIC_API_KEY: secretVar("Anthropic API key"),
    OPENAI_API_KEY: secretVar("OpenAI API key"),
    OPENROUTER_API_KEY: secretVar(
      "OpenRouter API key (chat models routed through OpenRouter, and Jev's first choice in harness/jev.ts)",
    ),
  }),
  envGroup(
    "link",
    "Link/OAuth server",
    {
      LINK_URL: "Externally visible base URL, e.g. https://mikan.example.com",
      LINK_PORT: "Listen port (default 8181 when LINK_URL is set)",
      LINK_HOST: "Listen address (default 127.0.0.1, for a reverse proxy on the same host)",
      GITHUB_OAUTH_CLIENT_ID: "GitHub OAuth app for /login linking",
      GITHUB_OAUTH_CLIENT_SECRET: secretVar("GitHub OAuth app secret"),
      GOOGLE_CLOUD_SDK_CLIENT_ID: "Google Cloud SDK OAuth client for /login",
      GOOGLE_CLOUD_SDK_CLIENT_SECRET: secretVar("Google Cloud SDK OAuth secret"),
      GOOGLE_CLOUD_SDK_OAUTH_SCOPES:
        "Scopes /login requests for Google Cloud SDK (space-separated)",
      GITHUB_OAUTH_SCOPES:
        "Scopes /login requests from GitHub (default repo read:user user:email read:org gist)",
    },
    { doc: "Credential onboarding links, session view, and the Admin portal" },
  ),
  envGroup(
    "openconnector",
    "OpenConnector",
    {
      OPENCONNECTOR_ENDPOINT:
        "OpenConnector MCP endpoint (https://oc.example.com/mcp); set LINK_URL for login links",
      OPENCONNECTOR_ADMIN_TOKEN: secretVar(
        "Host-only admin token for personal OpenConnector access",
      ),
    },
    {
      doc: "Optional personal accounts in DMs. Leave both variables unset to run without OpenConnector.",
    },
  ),
  envGroup("sandbox", "Sandbox", {
    SANDBOX_NETWORK_POOL:
      "Reserved non-overlapping RFC1918 IPv4 CIDR (/16 through /28) for isolated /28 sandbox bridges. Default: 10.240.0.0/16.",
    CONTAINER_ENGINE:
      "Override the container engine for container:* and oci:* sandboxes; by default mikan uses the first of nerdctl, podman, docker that answers `info`",
  }),
  envGroup("observability", "Observability", {
    SENTRY_DSN: secretVar("Sentry DSN; Sentry is off while it is unset"),
    SENTRY_ENVIRONMENT: { deploy: false, doc: "Sentry environment tag (default production)" },
    SENTRY_TRACES_SAMPLE_RATE: {
      deploy: false,
      doc: "Sentry trace sample rate, 0 to 1 (default 1; ignored with OTLP traces)",
    },
  }),
  envGroup(
    "otel",
    "OpenTelemetry",
    {
      OTEL_SDK_DISABLED: "Set to true to disable OpenTelemetry",
      OTEL_SERVICE_NAME: "OTLP service name (default mikan)",
      OTEL_RESOURCE_ATTRIBUTES: secretVar("Comma-separated safe resource attrs"),
      OTEL_TRACES_EXPORTER: "Trace exporter: otlp or none",
      OTEL_METRICS_EXPORTER: "Metrics exporter: otlp or none",
      OTEL_EXPORTER_OTLP_ENDPOINT: secretVar("Base OTLP HTTP endpoint"),
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: secretVar("OTLP traces endpoint"),
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: secretVar("OTLP metrics endpoint"),
      OTEL_EXPORTER_OTLP_HEADERS: secretVar("Shared OTLP auth headers"),
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: secretVar("OTLP trace headers"),
      OTEL_EXPORTER_OTLP_METRICS_HEADERS: secretVar("OTLP metric headers"),
      OTEL_EXPORTER_OTLP_PROTOCOL: "OTLP protocol; http/protobuf supported",
      OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "Trace protocol override",
      OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: "Metric protocol override",
      OTEL_EXPORTER_OTLP_TIMEOUT: "Shared OTLP timeout in milliseconds",
      OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: "Trace timeout in milliseconds",
      OTEL_EXPORTER_OTLP_METRICS_TIMEOUT: "Metric timeout in milliseconds",
      OTEL_METRIC_EXPORT_INTERVAL: "Metric export interval in milliseconds",
      OTEL_METRIC_EXPORT_TIMEOUT: "Metric export timeout in milliseconds",
    },
    {
      folded: true,
      doc: "Standard OTEL_* exporter variables; mikan sends OTLP over HTTP/protobuf",
    },
  ),
];

const RETIRED_ENV: readonly { name: string; note: string }[] = [
  ...[
    "GOOGLE_WORKSPACE_CLI_CLIENT_ID",
    "GOOGLE_WORKSPACE_CLI_CLIENT_SECRET",
    "GOOGLE_WORKSPACE_CLI_OAUTH_SCOPES",
  ].map((name) => ({ name, note: "retired; configure Google Workspace OAuth in OpenConnector" })),
  ...Object.entries({
    GITHUB_REPOS: "repos",
    GITHUB_PUBLIC_REPOS: "publicRepos",
    GITHUB_USERS: "users",
    GITHUB_MIN_PERMISSION: "minPermission",
    GITHUB_TRIGGERS: "triggers",
    GITHUB_CAPABILITIES: "capabilities",
  }).map(([name, setting]) => ({ name, note: `set github.${setting} in ~/.mikan/settings.json` })),
  ...["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY_PATH", "GITHUB_INSTALLATION_ID"].map((name) => ({
    name,
    note: "removed; GitHub runs as the account of GITHUB_AGENT_TOKEN",
  })),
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

export function retiredEnvWarnings(env: EnvLookup = readStandardEnv): string[] {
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
  return group.vars.every((spec) => !spec.required || env(spec.name));
}

export function envSummaryLines(): string[] {
  return PLATFORM_ENV_GROUPS.map(({ title, vars }) => {
    const names = vars.map(({ name }) => name);
    return `  ${title}: ${names.join(" + ")}`;
  });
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
  const fd = openDirectoryNoFollow(path);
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

function trustedPhysicalPath(root: string): string {
  if (root.split(sep).includes("..")) throw Error("Unexpected parent segment in installation path");
  const lexical = resolve(root);
  const physical = physicalPath(lexical);
  const uid = ownUid();
  for (const ancestor of new Set([...ancestorsOf(lexical), physical, ...ancestorsOf(physical)])) {
    if (ancestor === lexical) continue;
    const stat = lstatIfPresent(ancestor);
    if (!stat) continue;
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
  return physical;
}

function pinnedPath(dir: PinnedDir, name: string): string {
  try {
    return join(descriptorDirectory(dir.fd), name);
  } catch {
    return join(dir.path, name);
  }
}

function lstatIfPresent(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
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
  const displayPath = join(dir.path, name);
  return withReadableFileNoFollow(
    path,
    (fd) => {
      const stat = fstatSync(fd);
      const uid = ownUid();
      if (!stat.isFile() || stat.nlink !== 1)
        throw new Error(`Expected a single regular file: ${displayPath}`);
      if (uid !== undefined && stat.uid !== uid) {
        throw new Error(`${displayPath} is not owned by this user`);
      }
      if (stat.mode & 0o077) throw new Error(`${displayPath} is not private`);
      if (stat.size > maxBytes) {
        throw new Error(`Expected at most ${maxBytes} bytes: ${displayPath}`);
      }
      const buffer = readExact(fd, stat.size, "Private record truncated");
      if (fstatSync(fd).size !== buffer.length) throw Error("Private record changed");
      return buffer.toString("utf-8");
    },
    displayPath,
  );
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
  trustedPhysicalPath(stateDir);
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
      const stat = lstatIfPresent(pinnedPath(dir, settingsName));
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

function readPrivateJson(
  dir: PinnedDir,
  name: string,
): { value: unknown; path: string } | undefined {
  const path = join(dir.path, name);
  const text = readPrivateRecord(dir, name);
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return { value, path };
  } catch (error) {
    throw new Error(`Invalid migration record JSON at ${path}`, { cause: error });
  }
}

interface MigrationRecord {
  installation: string | undefined;
  ids: ReadonlySet<string>;
}

function readMigrationRecord(state: PinnedDir): MigrationRecord | undefined {
  const record = readPrivateJson(state, MIGRATION_RECORD_FILENAME);
  if (!record) return undefined;
  const { value, path } = record;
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
  const record = readPrivateJson(workspace, WORKSPACE_BASELINE_FILENAME);
  if (!record) return undefined;
  const { value, path } = record;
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

function assertCleanupSeparate(state: string, workspace: string) {
  for (const entry of [RUN_CREDENTIALS_DIR, REGISTRY_LOCK_FILENAME]) {
    if (containsPhysicalDirectory(join(state, entry), workspace))
      throw Error(
        `Workspace overlaps Mikan cleanup at ${entry}; preserve both directories and move the workspace outside that path`,
      );
  }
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
  const physicalState = trustedPhysicalPath(stateDir);
  const physicalWorkspace = trustedPhysicalPath(workspaceDir);
  const state = pinDir(stateDir);
  const pinned = [state];
  try {
    if (lstatIfPresent(pinnedPath(state, ONBOARDING_LOCK_FILENAME))) {
      throw new Error(
        `Onboarding is in progress for ${stateDir}; wait for it, or remove ${join(stateDir, ONBOARDING_LOCK_FILENAME)} if none is running`,
      );
    }
    const record = readMigrationRecord(state);
    if (!record || RELEASED_MIGRATION_IDS.some((id) => !record.ids.has(id))) {
      throw new Error(
        `State at ${stateDir} is not migrated. For an older installation, ${UNMIGRATED_STATE_MESSAGE}. For a fresh install, let mikan onboard create both directories. Preserve existing data.`,
      );
    }
    const workspace = pinDir(workspaceDir);
    pinned.push(workspace);
    assertUnmoved({ ...state, path: physicalState });
    assertUnmoved({ ...workspace, path: physicalWorkspace });
    assertCleanupSeparate(physicalState, physicalWorkspace);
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
  assertUnchanged(): void;
  recordFreshBaseline(): void;
  release(): void;
}

function lockOnboarding(state: PinnedDir) {
  const lockPath = pinnedPath(state, ONBOARDING_LOCK_FILENAME);
  let lock: number;
  try {
    lock = openSync(
      lockPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      throw new Error(`Another onboarding holds ${join(state.path, ONBOARDING_LOCK_FILENAME)}`, {
        cause: error,
      });
    }
    throw error;
  }
  return {
    fd: lock,
    release() {
      closeSync(lock);
      assertUnmoved(state);
      unlinkSync(lockPath);
    },
  };
}

function workspaceStateEntry(stateDir: string, workspaceDir: string) {
  const state = installationPathKey(stateDir);
  for (let path = resolve(workspaceDir); path !== dirname(path); path = dirname(path)) {
    if (installationPathKey(dirname(path)) === state) return installationPathKey(path);
  }
  return undefined;
}

function onboardingWorkspace(
  stateDir: string,
  workspaceDir: string,
  adapterFiles: readonly string[],
) {
  const first = workspaceStateEntry(stateDir, workspaceDir);
  if (!first) return "external";
  if (
    [
      ONBOARDING_LOCK_FILENAME,
      MIGRATION_RECORD_FILENAME,
      REGISTRY_FILENAME,
      SETTINGS_FILENAME,
      "mikan.env",
      "models.json",
      "ssh-projects.json",
      ".slack.json",
      ...adapterFiles,
      SLACK_BLOCKKIT_DIRNAME,
      RUN_CREDENTIALS_DIR,
      REGISTRY_LOCK_FILENAME,
      "ecosystem.config.cjs",
      "conversations",
      "personal-vault",
      "run-journal.sqlite",
    ].some((name) => installationPathKey(join(stateDir, name)) === first)
  )
    throw Error("Workspace overlaps Mikan state; choose a separate directory");
  return "nested";
}

export function beginOnboarding(
  stateDir: string,
  workspaceDir: string,
  legacyOfficeKeys?: () => readonly string[],
  adapterFiles: readonly string[] = [],
): Onboarding {
  const physicalState = trustedPhysicalPath(stateDir);
  const physicalWorkspace = trustedPhysicalPath(workspaceDir);
  const pinned: PinnedDir[] = [];
  let existing: StateFence | undefined;
  let lock: ReturnType<typeof lockOnboarding> | undefined;
  let open = true;
  function pin(path: string) {
    const dir = pinDir(path);
    pinned.push(dir);
    return dir;
  }
  function newWorkspace() {
    if (createExclusiveDir(workspaceDir)) return pin(workspaceDir);
    if (legacyOfficeKeys)
      throw new Error(
        `Workspace ${workspaceDir} already exists. For a fresh install let mikan onboard create a new directory. Preserve any existing data and follow the 2.0 upgrade guide for an older installation.`,
      );
    return undefined;
  }
  function assertUnchanged() {
    if (!open) throw new Error("Onboarding was already released");
    existing?.assertUnchanged();
    for (const dir of pinned) assertUnmoved(dir);
  }
  function release() {
    if (!open) return;
    open = false;
    try {
      lock?.release();
    } finally {
      existing?.close();
      closePinned(pinned);
    }
  }
  let state: PinnedDir;
  let workspace: PinnedDir | undefined;
  try {
    assertStateDirOutsideWorkspace(stateDir, workspaceDir);
    onboardingWorkspace(stateDir, workspaceDir, adapterFiles);
    const external =
      onboardingWorkspace(physicalState, physicalWorkspace, adapterFiles) === "external";
    if (legacyOfficeKeys && external && !lstatIfPresent(stateDir)) {
      workspace = newWorkspace();
      assertStateDirOutsideWorkspace(stateDir, workspaceDir);
    }
    const createdState = createExclusiveDir(stateDir);
    if (!createdState && workspace)
      throw Error(
        `Another installation created ${stateDir}; check both directories before retrying`,
      );
    if (!createdState && legacyOfficeKeys)
      existing = assertStateMigrated(stateDir, workspaceDir, legacyOfficeKeys);
    state = pin(stateDir);
    assertUnchanged();
    lock = lockOnboarding(state);
    writeFileSync(lock.fd, `${process.pid}\n`);
    if (createdState && !workspace) workspace = newWorkspace();
    if (workspace) {
      assertStateDirOutsideWorkspace(stateDir, workspaceDir);
      onboardingWorkspace(
        trustedPhysicalPath(stateDir),
        trustedPhysicalPath(workspaceDir),
        adapterFiles,
      );
    }
    assertUnchanged();
  } catch (error) {
    release();
    throw error;
  }
  return Object.freeze({
    assertUnchanged,
    recordFreshBaseline() {
      assertUnchanged();
      if (!workspace) return;
      publishBaseline(state, workspace);
    },
    release,
  });
}

function publishBaseline(state: PinnedDir, workspace: PinnedDir) {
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
}
