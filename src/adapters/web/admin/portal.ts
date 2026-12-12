import { validateEventFilename } from "../../../events/index.js";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join, matchesGlob, resolve as pathResolve, sep as pathSep } from "node:path";
import { atomicWritePrivateFile } from "../../../file-guards.js";
import { formatSkillsForPrompt, loadOfficeSkills, validateSkill } from "../../../harness/skills.js";
import { SessionStore } from "../../../sessions/session-store.js";
import type { EventStore } from "../../../events/types.js";
import { InMemoryTokenStore } from "../token-store.js";
import type { AdminToken, AdminTokenCreateOptions } from "./types.js";
import {
  adminViewFunctionsScript,
  adminViewStartupScript,
  adminViewStyles,
} from "./client-assets.js";

const ADMIN_TOKEN_TTL_MS = 30 * 60 * 1000;

export class InMemoryAdminTokenStore extends InMemoryTokenStore<AdminToken> {
  protected override readonly portal = "admin";
  create(args: AdminTokenCreateOptions): AdminToken {
    this.deleteWhere(
      (token) => token.platform === args.platform && token.platformUserId === args.platformUserId,
    );
    return this.createRecord(ADMIN_TOKEN_TTL_MS, {
      platform: args.platform,
      platformUserId: args.platformUserId,
      platformUserName: args.platformUserName || undefined,
      conversationId: args.conversationId,
    });
  }
}

import {
  isThinkingLevel,
  loadOfficeVisibilityOverride,
  updateSkillPatterns,
} from "../../../settings/index.js";
import { applyConversationSettings, applyOfficeVisibility } from "../../../settings/apply.js";
import {
  escapeHtml,
  jsonResponse as jsonRes,
  readJsonBody,
  renderPortalShell,
  renderStatusPage,
} from "../portal-shell.js";
import { PRODUCT_NAME } from "../../messages.js";
import { resolveWorkspaceProjection } from "../../../office/projection.js";

import type { AdminServices, EventSummary } from "./types.js";
import { createOfficeAddress } from "../../../office/index.js";
import type { Office, Workspace } from "../../../office/types.js";
import { errorMessage } from "../../../unknown-values.js";

export async function handleAdminRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  services: AdminServices,
): Promise<boolean> {
  if (!url.pathname.startsWith("/admin")) return false;

  if (req.method === "GET" && url.pathname === "/admin") {
    const provided = url.searchParams.get("token") ?? "";
    const token = services.adminTokenStore.peek(provided);
    if (!token) {
      res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        renderAdminErrorPage(
          "Admin link is missing, invalid, or expired. Send `/admin` to the bot to get a fresh link.",
        ),
      );
      return true;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(renderAdminPage(token));
    return true;
  }

  if (url.pathname.startsWith("/admin/api/")) {
    await routeApiRequest(req, res, url, services);
    return true;
  }

  return false;
}

async function routeApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  services: AdminServices,
): Promise<void> {
  if (req.method === "GET") {
    await routeGetApiRequest(res, url, services);
    return;
  }
  if (req.method !== "POST") {
    jsonRes(res, 405, { error: "Method not allowed" });
    return;
  }
  await routePostApiRequest(req, res, url, services);
}

async function routeGetApiRequest(
  res: ServerResponse,
  url: URL,
  services: AdminServices,
): Promise<void> {
  const token = services.adminTokenStore.peek(url.searchParams.get("token") ?? "");
  if (!token) {
    jsonRes(res, 403, { error: "Unauthorized" });
    return;
  }
  switch (url.pathname) {
    case "/admin/api/conversation-state":
      return serveConversationState(res, url, services, token);
    case "/admin/api/workspace/tree":
      return serveWorkspaceTree(res, url, services, token);
    case "/admin/api/workspace/file":
      return serveWorkspaceFile(res, url, services, token);
    case "/admin/api/skills":
      return serveSkillsList(res, url, services, token);
    case "/admin/api/skills/file":
      return serveSkillFile(res, url, services, token);
    case "/admin/api/conversations/events":
      return serveConversationEventsList(res, url, services, token);
    default:
      jsonRes(res, 404, { error: "Not found" });
  }
}

async function routePostApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  services: AdminServices,
): Promise<void> {
  const bodyLimit = url.pathname === "/admin/api/skills/mutate" ? 256 * 1024 : 32 * 1024;
  const body = await readJsonBody(req, res, bodyLimit);
  if (!body) return;
  const token = services.adminTokenStore.peek(typeof body.token === "string" ? body.token : "");
  if (!token) {
    jsonRes(res, 403, { error: "Unauthorized" });
    return;
  }
  switch (url.pathname) {
    case "/admin/api/conversations/model":
      return serveConversationModelUpdate(res, body, services, token);
    case "/admin/api/conversations/visibility":
      return serveConversationVisibilityUpdate(res, body, services, token);
    case "/admin/api/conversations/slack":
      return serveConversationSlackUpdate(res, body, services, token);
    case "/admin/api/conversations/session-link":
      return serveConversationSessionLink(res, body, services, token);
    case "/admin/api/conversations/events/delete":
      return serveConversationEventDelete(res, body, services, token);
    case "/admin/api/skills/mutate":
      return serveSkillMutation(res, body, services, token);
    case "/admin/api/skills/toggle":
      return serveSkillToggle(res, body, services, token);
    default:
      jsonRes(res, 404, { error: "Not found" });
  }
}

function scopedOffice(
  res: ServerResponse,
  workspace: Workspace,
  requestedId: string,
  requestedPlatform: string,
  token: AdminToken,
): Office | undefined {
  if (
    (requestedId && requestedId !== token.conversationId) ||
    (requestedPlatform && requestedPlatform !== token.platform)
  ) {
    jsonRes(res, 403, { error: "Invalid conversation scope." });
    return undefined;
  }
  return workspace.office(createOfficeAddress(token.platform, token.conversationId));
}

export function officeFromQuery(
  res: ServerResponse,
  workspace: Workspace,
  url: URL,
  token: AdminToken,
): Office | undefined {
  const requested = (url.searchParams.get("conversationId") ?? "").trim();
  const platform = (url.searchParams.get("platform") ?? "").trim();
  return scopedOffice(res, workspace, requested, platform, token);
}

export function officeFromBody(
  res: ServerResponse,
  workspace: Workspace,
  body: Record<string, unknown>,
  token: AdminToken,
): Office | undefined {
  const requested = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
  const platform = typeof body.platform === "string" ? body.platform.trim() : "";
  return scopedOffice(res, workspace, requested, platform, token);
}

function serveConversationState(
  res: ServerResponse,
  url: URL,
  services: AdminServices,
  token: AdminToken,
): void {
  const office = officeFromQuery(res, services.workspace, url, token);
  if (!office) return;
  const conversationId = office.address.conversationId;

  const conversationConfig = services.readOffice(token.token);
  const conversationWorkspace = resolveWorkspaceProjection(office);

  jsonRes(res, 200, {
    conversationId,
    provider: conversationConfig.provider,
    model: conversationConfig.model,
    thinkingLevel: conversationConfig.thinkingLevel,
    officeVisibility: conversationWorkspace.visibility,
    officeVisibilitySource: conversationWorkspace.source,
    officeVisibilityOverride: loadOfficeVisibilityOverride(office),
    slack: conversationConfig.slack,
  });
}

function readModelSelection(res: ServerResponse, body: Record<string, unknown>) {
  const provider = typeof body.provider === "string" ? body.provider.trim() : "";
  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!provider || !model) {
    jsonRes(res, 400, { error: "Missing provider or model" });
    return undefined;
  }
  const thinkingLevel = isThinkingLevel(body.thinkingLevel) ? body.thinkingLevel : undefined;
  return { provider, model, thinkingLevel };
}

function serveConversationModelUpdate(
  res: ServerResponse,
  body: Record<string, unknown>,
  services: AdminServices,
  token: AdminToken,
): void {
  const selection = readModelSelection(res, body);
  if (!selection) return;
  const office = officeFromBody(res, services.workspace, body, token);
  if (!office) return;

  try {
    const result = applyConversationSettings(services.runtime, office, selection);
    if (!result.ok) {
      jsonRes(res, 409, {
        error: "Conversation has a running job; retry after it finishes (or /stop it).",
      });
      return;
    }
    jsonRes(res, 200, { ok: true, runtimeSwitched: result.runtimeSwitched });
  } catch (err) {
    jsonRes(res, 500, { error: errorMessage(err) });
  }
}

function serveConversationVisibilityUpdate(
  res: ServerResponse,
  body: Record<string, unknown>,
  services: AdminServices,
  token: AdminToken,
): void {
  if (body.visibility !== "private" && body.visibility !== "default") {
    jsonRes(res, 400, { error: "visibility must be 'private' or 'default'" });
    return;
  }
  const office = officeFromBody(res, services.workspace, body, token);
  if (!office) return;
  try {
    const result = applyOfficeVisibility(
      services.runtime,
      office,
      body.visibility === "private" ? "private" : null,
    );
    if (!result.ok) {
      jsonRes(res, 409, { error: "Conversation is busy; retry when the current run finishes" });
      return;
    }
    jsonRes(res, 200, { ok: true });
  } catch (err) {
    jsonRes(res, 500, { error: errorMessage(err) });
  }
}

function serveConversationSlackUpdate(
  res: ServerResponse,
  body: Record<string, unknown>,
  services: AdminServices,
  token: AdminToken,
): void {
  const replyMode = body.replyMode;
  if (replyMode !== "top-level" && replyMode !== "thread") {
    jsonRes(res, 400, { error: "replyMode must be 'top-level' or 'thread'" });
    return;
  }
  const office = officeFromBody(res, services.workspace, body, token);
  if (!office) return;
  respondWithSettingsUpdate(res, () => {
    applyConversationSettings(services.runtime, office, {
      slack: { replyMode },
    });
    return { ok: true };
  });
}

async function serveConversationSessionLink(
  res: ServerResponse,
  body: Record<string, unknown>,
  services: AdminServices,
  token: AdminToken,
): Promise<void> {
  const office = officeFromBody(res, services.workspace, body, token);
  if (!office) return;
  if (!services.sessionViewTokenStore) {
    jsonRes(res, 503, { error: "Session view token store not available" });
    return;
  }
  if (!services.portalBaseUrl) {
    jsonRes(res, 503, {
      error: "Portal URL not configured. Set MIKAN_LINK_URL to enable link generation.",
    });
    return;
  }

  if (!(await SessionStore.exists(office, office.address.conversationId))) {
    jsonRes(res, 404, { error: "No session found for this conversation" });
    return;
  }

  try {
    const { token: viewToken } = services.sessionViewTokenStore.create({
      platform: token.platform,
      platformUserId: token.platformUserId,
      conversationId: office.address.conversationId,
      sessionKey: office.address.conversationId,
      office,
      platformUserName: token.platformUserName,
    });
    const url = `${services.portalBaseUrl}/session?token=${encodeURIComponent(viewToken)}`;
    jsonRes(res, 200, { ok: true, url });
  } catch (err) {
    jsonRes(res, 500, { error: errorMessage(err) });
  }
}

function respondWithSettingsUpdate(res: ServerResponse, update: () => object): void {
  try {
    jsonRes(res, 200, update());
  } catch (err) {
    jsonRes(res, 500, { error: errorMessage(err) });
  }
}

const WORKSPACE_TREE_MAX_DEPTH = 4;
const WORKSPACE_TREE_MAX_ENTRIES = 800;
const PREVIEW_FILE_MAX_BYTES = 256 * 1024;

const WORKSPACE_TOP_DIRS = new Set(["scratch"]);

function isWorkspacePathAllowed(rel: string): boolean {
  if (rel === "") return true;
  const first = rel.split("/").find(Boolean);
  if (first === undefined) return true;
  return WORKSPACE_TOP_DIRS.has(first);
}

interface SafePathResult {
  absolute: string;
  error?: string;
}

function safeJoinUnderRoot(rootDir: string, relative: string): SafePathResult {
  if (relative.startsWith("/") || relative.includes("\0")) {
    return { absolute: "", error: "Invalid path" };
  }
  if (relative.split(/[\\/]+/).some((part) => part === ".." || part === "")) {
    if (relative !== "") return { absolute: "", error: "Invalid path" };
  }
  const target = pathResolve(rootDir, relative);
  const rootAbs = pathResolve(rootDir);
  if (target !== rootAbs && !target.startsWith(rootAbs + pathSep)) {
    return { absolute: "", error: "Path escapes conversation directory" };
  }
  return { absolute: target };
}

interface TreeNode {
  name: string;
  path: string;
  type: "dir" | "file";
  children?: TreeNode[];
}

function buildTree(startDir: string, relPrefix: string): TreeNode | null {
  let counter = { value: 0 };
  const walk = (dir: string, rel: string, depth: number): TreeNode | null => {
    if (counter.value >= WORKSPACE_TREE_MAX_ENTRIES) return null;
    let stats;
    try {
      stats = statSync(dir);
    } catch {
      return null;
    }
    const name = rel === "" ? "." : basename(rel);
    if (!stats.isDirectory()) {
      counter.value += 1;
      return {
        name,
        path: rel,
        type: "file",
      };
    }
    counter.value += 1;
    if (depth >= WORKSPACE_TREE_MAX_DEPTH) {
      return { name, path: rel, type: "dir" };
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return { name, path: rel, type: "dir" };
    }
    const children: TreeNode[] = [];
    for (const entry of entries.toSorted((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    })) {
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (!isWorkspacePathAllowed(childRel)) continue;
      if (counter.value >= WORKSPACE_TREE_MAX_ENTRIES) {
        break;
      }
      const node = walk(join(dir, entry.name), childRel, depth + 1);
      if (node) children.push(node);
    }
    return {
      name,
      path: rel,
      type: "dir",
      children,
    };
  };
  const node = walk(startDir, relPrefix, 0);
  return node;
}

function serveWorkspaceTree(
  res: ServerResponse,
  url: URL,
  services: AdminServices,
  token: AdminToken,
): void {
  const office = officeFromQuery(res, services.workspace, url, token);
  if (!office) return;
  const convDir = office.dir;
  if (!existsSync(convDir)) {
    jsonRes(res, 200, { conversationId: office.address.conversationId, tree: null });
    return;
  }
  const requestedSub = (url.searchParams.get("path") ?? "").trim();
  if (!isWorkspacePathAllowed(requestedSub)) {
    jsonRes(res, 403, { error: "Workspace path is not exposed" });
    return;
  }
  const startSafe = safeJoinUnderRoot(convDir, requestedSub);
  if (startSafe.error) {
    jsonRes(res, 400, { error: startSafe.error });
    return;
  }
  const tree = buildTree(startSafe.absolute, requestedSub);
  jsonRes(res, 200, {
    conversationId: office.address.conversationId,
    root: requestedSub || ".",
    tree,
  });
}

const BINARY_PROBE_BYTES = 4096;

function looksTextual(buf: Buffer): boolean {
  const limit = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i++) {
    const byte = buf[i];
    if (byte === undefined || byte === 0) return false;
    if (byte < 9) return false;
    if (byte === 11 || byte === 12) return false;
    if (byte > 13 && byte < 32) return false;
  }
  return true;
}

function servePreviewFile(
  res: ServerResponse,
  absolutePath: string,
  metadata: Record<string, unknown>,
  notFoundMessage: string,
): void {
  let stats;
  try {
    stats = statSync(absolutePath);
  } catch {
    jsonRes(res, 404, { error: notFoundMessage });
    return;
  }
  if (!stats.isFile()) {
    jsonRes(res, 400, { error: "Not a file" });
    return;
  }
  if (stats.size > PREVIEW_FILE_MAX_BYTES) {
    jsonRes(res, 413, {
      error: "File too large to preview",
      size: stats.size,
      limit: PREVIEW_FILE_MAX_BYTES,
    });
    return;
  }
  let buf: Buffer;
  try {
    buf = readFileSync(absolutePath);
  } catch (err) {
    jsonRes(res, 500, { error: errorMessage(err) });
    return;
  }
  if (!looksTextual(buf)) {
    jsonRes(res, 200, {
      ...metadata,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      binary: true,
      content: null,
    });
    return;
  }
  jsonRes(res, 200, {
    ...metadata,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    binary: false,
    content: buf.toString("utf-8"),
  });
}

function serveWorkspaceFile(
  res: ServerResponse,
  url: URL,
  services: AdminServices,
  token: AdminToken,
): void {
  const office = officeFromQuery(res, services.workspace, url, token);
  if (!office) return;
  const requestedPath = (url.searchParams.get("path") ?? "").trim();
  if (!requestedPath) {
    jsonRes(res, 400, { error: "Missing path" });
    return;
  }
  if (!isWorkspacePathAllowed(requestedPath)) {
    jsonRes(res, 403, { error: "Workspace path is not exposed" });
    return;
  }
  const convDir = office.dir;
  const safe = safeJoinUnderRoot(convDir, requestedPath);
  if (safe.error) {
    jsonRes(res, 400, { error: safe.error });
    return;
  }
  servePreviewFile(res, safe.absolute, { path: requestedPath }, "File not found");
}

type SkillRule = "+" | "-" | "!" | null;

function skillRule(directory: string, patterns: readonly string[]): SkillRule {
  let rule: SkillRule = null;
  for (const pattern of patterns) {
    const kind = pattern[0];
    const target = pattern.slice(1);
    if ((kind === "+" || kind === "-") && target === directory) rule = kind;
    else if (
      kind === "!" &&
      rule === null &&
      (target === directory || matchesGlob(directory, target))
    )
      rule = "!";
  }
  return rule;
}

function officeSkillListing(office: Office, conversation: string[]) {
  const patterns = { global: [], conversation };
  const { skills } = loadOfficeSkills({
    conversationSkillsDir: office.skillsDir,
    patterns,
  });
  const listed = skills.filter((skill) => skill.enabled !== false && !skill.disableModelInvocation);
  return {
    conversationId: office.address.conversationId,
    skills: skills.map((skill) => {
      const directory = skill.directory ?? "";
      return {
        name: skill.name,
        description: skill.description,
        source: skill.source,
        directory,
        enabled: skill.enabled !== false,
        editable: !directory.includes("/"),
        globalRule: null,
        conversationRule: skillRule(directory, patterns.conversation),
      };
    }),
    prompt: {
      listed: listed.length,
      total: skills.length,
      chars: formatSkillsForPrompt(skills).length,
    },
  };
}

function serveSkillsList(
  res: ServerResponse,
  url: URL,
  services: AdminServices,
  token: AdminToken,
): void {
  const office = officeFromQuery(res, services.workspace, url, token);
  if (!office) return;
  jsonRes(res, 200, officeSkillListing(office, services.readOffice(token.token).patterns));
}

function serveSkillToggle(
  res: ServerResponse,
  body: Record<string, unknown>,
  services: AdminServices,
  token: AdminToken,
): void {
  const office = officeFromBody(res, services.workspace, body, token);
  if (!office) return;
  if (body.scope !== "conversation" || body.source !== "conversation") {
    jsonRes(res, 403, { error: "Office skills only" });
    return;
  }
  const state = typeof body.state === "string" ? body.state : "";
  if (!["inherit", "load", "unload"].includes(state)) {
    jsonRes(res, 400, { error: "Invalid scope or state" });
    return;
  }
  const skill = officeSkillListing(office, services.readOffice(token.token).patterns).skills.find(
    (entry) => entry.source === body.source && entry.directory === body.directory,
  );
  if (!skill) {
    jsonRes(res, 404, { error: "Skill not found" });
    return;
  }
  const patterns = services
    .readOffice(token.token)
    .patterns.filter((pattern) => pattern.slice(1) !== skill.directory);
  if (state !== "inherit") patterns.push(`${state === "load" ? "+" : "-"}${skill.directory}`);
  updateSkillPatterns(office, "conversation", patterns);
  jsonRes(res, 200, officeSkillListing(office, services.readOffice(token.token).patterns));
}

function serveSkillFile(
  res: ServerResponse,
  url: URL,
  services: AdminServices,
  token: AdminToken,
): void {
  const office = officeFromQuery(res, services.workspace, url, token);
  if (!office) return;
  const source = (url.searchParams.get("source") ?? "").trim();
  const directory = (url.searchParams.get("directory") ?? "").trim();
  if (source !== "conversation") {
    jsonRes(res, 403, { error: "Office skills only" });
    return;
  }
  if (
    !directory ||
    directory.startsWith("/") ||
    directory.includes("\\") ||
    directory.split("/").includes("..")
  ) {
    jsonRes(res, 400, { error: "Invalid skill directory" });
    return;
  }

  const safe = safeJoinUnderRoot(office.skillsDir, join(directory, "SKILL.md"));
  if (safe.error) {
    jsonRes(res, 400, { error: safe.error });
    return;
  }

  servePreviewFile(res, safe.absolute, { source, directory }, "Skill file not found");
}

const SKILL_DIRECTORY_PATTERN = /^[a-z0-9-]+$/;

async function serveSkillMutation(
  res: ServerResponse,
  body: Record<string, unknown>,
  services: AdminServices,
  token: AdminToken,
): Promise<void> {
  const action = body.action;
  if (action !== "save" && action !== "delete") {
    jsonRes(res, 400, { error: "action must be 'save' or 'delete'" });
    return;
  }
  const office = officeFromBody(res, services.workspace, body, token);
  if (!office) return;
  if (body.scope === "global" || body.source !== "conversation") {
    jsonRes(res, 403, { error: "Office skills only" });
    return;
  }
  const resolved = { root: office.skillsDir, source: "conversation" };
  if ("error" in resolved) {
    jsonRes(res, 400, { error: resolved.error });
    return;
  }

  const directory = typeof body.directory === "string" ? body.directory.trim() : "";
  if (!directory || !SKILL_DIRECTORY_PATTERN.test(directory)) {
    jsonRes(res, 400, {
      error: "directory must be lowercase a-z, 0-9 and hyphens",
    });
    return;
  }
  const safe = safeJoinUnderRoot(resolved.root, directory);
  if (safe.error) {
    jsonRes(res, 400, { error: safe.error });
    return;
  }

  if (action === "delete") {
    if (!existsSync(join(safe.absolute, "SKILL.md"))) {
      jsonRes(res, 404, { error: "Skill not found" });
      return;
    }
    try {
      rmSync(safe.absolute, { recursive: true, force: true });
    } catch (err) {
      jsonRes(res, 500, { error: errorMessage(err) });
      return;
    }
    jsonRes(res, 200, { ok: true });
    return;
  }

  const name = typeof body.name === "string" ? body.name.trim() : directory;
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const content = typeof body.content === "string" ? body.content : "";
  if (!description) {
    jsonRes(res, 400, { error: "description is required" });
    return;
  }
  const errors = validateSkill(name, description);
  if (errors.length > 0) {
    jsonRes(res, 400, { error: errors.join("; ") });
    return;
  }

  try {
    if (existsSync(safe.absolute) && lstatSync(safe.absolute).isSymbolicLink()) {
      throw new Error("Refusing to write through a symlinked skill directory");
    }
    mkdirSync(safe.absolute, { recursive: true });
    const frontmatter = ["---", `name: ${name}`, `description: ${description}`, "---", ""].join(
      "\n",
    );
    atomicWritePrivateFile(join(safe.absolute, "SKILL.md"), frontmatter + content.trim() + "\n");
  } catch (err) {
    jsonRes(res, 500, { error: errorMessage(err) });
    return;
  }
  jsonRes(res, 200, { ok: true, name, directory, source: resolved.source });
}

export async function listOfficeEvents(store: EventStore): Promise<EventSummary[]> {
  const entries = await store.list();
  return entries.map((entry) => {
    const payload = entry.payload;
    return {
      name: entry.filename,
      officePlatform: store.address.platform,
      officeConversationId: store.address.conversationId,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      type: payload?.type ?? null,
      platform: payload?.platform ?? null,
      conversationId: payload?.conversationId ?? null,
      text: payload?.text ?? null,
      at: payload?.type === "one-shot" ? payload.at : null,
      schedule: payload?.type === "periodic" ? payload.schedule : null,
      timezone: payload?.type === "periodic" ? payload.timezone : null,
    };
  });
}

function requireAdminEventStore(
  res: ServerResponse,
  services: AdminServices,
  office: Office,
): EventStore | null {
  if (!services.eventStore) {
    jsonRes(res, 503, { error: "Working directory not available" });
    return null;
  }
  return services.eventStore(office);
}

async function serveConversationEventsList(
  res: ServerResponse,
  url: URL,
  services: AdminServices,
  token: AdminToken,
): Promise<void> {
  const office = officeFromQuery(res, services.workspace, url, token);
  if (!office) return;
  const store = requireAdminEventStore(res, services, office);
  if (!store) return;
  jsonRes(res, 200, {
    conversationId: office.address.conversationId,
    events: await listOfficeEvents(store),
  });
}

async function serveConversationEventDelete(
  res: ServerResponse,
  body: Record<string, unknown>,
  services: AdminServices,
  token: AdminToken,
): Promise<void> {
  const office = officeFromBody(res, services.workspace, body, token);
  if (!office) return;
  let name: string;
  try {
    name = validateEventFilename(typeof body.name === "string" ? body.name : "");
  } catch {
    jsonRes(res, 400, { error: "Invalid name" });
    return;
  }
  const store = requireAdminEventStore(res, services, office);
  if (!store) return;
  try {
    await store.delete(name);
    jsonRes(res, 200, { ok: true });
  } catch (err) {
    const message = errorMessage(err);
    jsonRes(res, /not found/.test(message) ? 404 : 500, { error: message });
  }
}

const esc = escapeHtml;

type RailIconKey =
  | "settings"
  | "workspace"
  | "skills"
  | "vault"
  | "events"
  | "session"
  | "overview"
  | "usage";

const ICONS: Record<RailIconKey, string> = {
  settings: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
  workspace: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>`,
  skills: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5V5a2 2 0 0 1 2-2h11a1 1 0 0 1 1 1v14"/><path d="M6 17h13v4H6.5A2.5 2.5 0 0 1 4 18.5v0A2.5 2.5 0 0 1 6.5 16H20"/></svg>`,
  vault: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="10" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`,
  events: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>`,
  session: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`,
  overview: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="5" rx="1.5"/><rect x="13" y="11" width="8" height="10" rx="1.5"/><rect x="3" y="14" width="8" height="7" rx="1.5"/></svg>`,
  usage: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21V3"/><path d="M3 21h18"/><path d="M7 17V11M12 17V7M17 17v-4"/></svg>`,
};

function railLink(id: string, label: string, icon: RailIconKey, active = false): string {
  const svg = ICONS[icon];
  return `<button class="rail-link${active ? " active" : ""}" type="button" data-pane="${id}" aria-current="${active ? "page" : "false"}" aria-label="${esc(label)}" title="${esc(label)}">${svg}<span>${esc(label)}</span></button>`;
}

function settingsPane(
  id: string,
  title: string,
  description: string,
  actions: string,
  body: string,
): string {
  return `<section class="pane" id="pane-${id}" data-pane="${id}">
    <header class="pane-head">
      <div><h2 class="pane-title">${esc(title)}</h2><p class="pane-desc">${esc(description)}</p></div>
      <div class="pane-actions">${actions}</div>
    </header>
    <div class="pane-body">${body}</div>
  </section>`;
}

const adminViewBody = `<div class="settings-shell">
      <aside class="settings-rail" aria-label="Admin sections">

        <nav class="rail-nav" id="rail-nav-conversation" data-scope="conversation">
          ${railLink("settings", "Settings", "settings", true)}
          ${railLink("workspace", "Workspace", "workspace")}
          ${railLink("skills", "Skills", "skills")}
          ${railLink("vault", "Vault", "vault")}
          ${railLink("events", "Events", "events")}
          ${railLink("session", "Session view", "session")}
        </nav>

      </aside>

      <div class="settings-panels">
        <div class="tab-panel active" id="panel-conversation">
          ${settingsPane("settings", "Settings", "Model, thinking level, auto-reply, and workspace visibility for this conversation.", '<button class="refresh-btn" type="button" aria-label="Refresh" title="Refresh" onclick="loadSettings()">↻</button>', '<div id="settings-content"><div class="loading-msg">Loading…</div></div>')}

          ${settingsPane("workspace", "Workspace", "Read-only browser for this conversation's files on disk.", '<button class="refresh-btn" type="button" aria-label="Refresh" title="Refresh" onclick="loadWorkspace()">↻</button>', '<div class="workspace-split"><div id="workspace-tree" class="workspace-tree"><div class="loading-msg">Loading…</div></div><div id="workspace-preview" class="workspace-preview"><div class="placeholder-msg">Click a file to preview</div></div></div>')}

          ${settingsPane("skills", "Skills", "Instructions the agent can load for specific tasks in this conversation.", '<button class="primary-action-btn" onclick="openSkillDialog(\'conversation\')">+ New skill</button><button class="refresh-btn" type="button" aria-label="Refresh" title="Refresh" onclick="loadSkills()">↻</button>', '<div class="skills-toolbar"><input id="skills-filter" class="skills-filter" type="search" placeholder="Filter skills" oninput="renderAllSkills()"><span id="skills-summary" class="skills-summary"></span></div><div class="workspace-split"><div id="skills-content" class="workspace-tree"><div class="loading-msg">Loading…</div></div><div id="skills-preview" class="workspace-preview"><div class="placeholder-msg">Click a skill to preview SKILL.md</div></div></div>')}


          ${settingsPane("vault", "Vault", "Credentials scoped to this conversation.", '<button class="primary-action-btn" onclick="openLogin()">Open in new tab ↗</button>', '<div id="vault-link-result" class="link-result" style="display:none"></div><p class="card-desc">Opens the one-time credential form for this conversation\'s vault in a new tab.</p>')}

          ${settingsPane("events", "Events", "Scheduled and one-shot events tied to this conversation.", '<button class="refresh-btn" type="button" aria-label="Refresh" title="Refresh" onclick="loadConversationEvents()">↻</button>', '<div id="events-content"><div class="loading-msg">Loading…</div></div>')}

          ${settingsPane("session", "Session view", "The full message and tool-call timeline for this conversation.", '<button class="primary-action-btn" onclick="openSessionView()">Open in new tab ↗</button>', '<div id="session-link-result" class="link-result" style="display:none"></div><p class="card-desc">Opens the session timeline for this conversation in a new tab.</p>')}
        </div>


      </div>
    </div>

    <dialog id="skill-dialog" class="mcp-dialog" aria-labelledby="skill-dialog-title">
      <div class="mcp-dialog-head">
        <div>
          <p class="eyebrow" id="skill-dialog-eyebrow">Skill</p>
          <h2 id="skill-dialog-title" class="card-title">New skill</h2>
        </div>
        <button class="mcp-dialog-close" type="button" aria-label="Close" onclick="closeSkillDialog()">×</button>
      </div>
      <div class="mcp-field">
        <span>Directory</span>
        <input id="skill-dialog-directory" class="form-input mcp-json" placeholder="my-skill" autocomplete="off" />
        <small class="mcp-secret-note">Lowercase letters, digits, hyphens. Cannot be changed after creation.</small>
      </div>
      <div class="mcp-field">
        <span>Name</span>
        <input id="skill-dialog-name" class="form-input mcp-json" placeholder="my-skill" autocomplete="off" />
      </div>
      <div class="mcp-field">
        <span>Description</span>
        <input id="skill-dialog-description" class="form-input mcp-json" placeholder="Use when …" autocomplete="off" />
      </div>
      <div class="mcp-field">
        <span>Instructions (SKILL.md body)</span>
        <textarea id="skill-dialog-content" class="form-input mcp-json" spellcheck="false" rows="12" placeholder="# My skill&#10;&#10;Instructions here."></textarea>
      </div>
      <div id="skill-dialog-error" class="inline-result err" style="display:none"></div>
      <div class="mcp-dialog-actions">
        <button class="mcp-btn" type="button" onclick="closeSkillDialog()">Cancel</button>
        <button id="skill-dialog-submit" class="primary-action-btn" type="button" onclick="submitSkillDialog(this)">Save</button>
      </div>
    </dialog>`;

function renderAdminPage(token: AdminToken): string {
  const userLabel = token.platformUserName ?? token.platformUserId;
  const script = `
    const adminToken = ${JSON.stringify(token.token)};
    const defaultConversationKey = ${JSON.stringify(`${token.platform}:${token.conversationId}`)};
${adminViewFunctionsScript}
${adminViewStartupScript}`;

  return renderPortalShell({
    activeView: "admin",
    pageTitle: "Admin",
    identity: { primary: token.platform, secondary: userLabel },

    body: adminViewBody,
    extraStyles: adminViewStyles,
    inlineScript: script,
  });
}

function renderAdminErrorPage(message: string): string {
  return renderStatusPage({
    activeView: "admin",
    pageTitle: "Admin",
    eyebrow: `${PRODUCT_NAME} admin`,
    title: "Access Denied",
    message,
    tone: "err",
  });
}
