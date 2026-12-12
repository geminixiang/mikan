import { validateEventFilename } from "../../../events/index.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, matchesGlob } from "node:path";
import { validateSkill } from "../../../harness/skills.js";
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

import { isThinkingLevel } from "../../../settings/index.js";
import {
  escapeHtml,
  jsonResponse as jsonRes,
  readJsonBody,
  renderPortalShell,
  renderStatusPage,
} from "../portal-shell.js";
import { PRODUCT_NAME } from "../../messages.js";

import type { AdminServices } from "./types.js";
import type { AdminOfficeScope } from "../../../office/types.js";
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
  if (
    !matchesOffice(
      res,
      url.searchParams.get("conversationId"),
      url.searchParams.get("platform"),
      token,
    )
  )
    return;
  switch (url.pathname) {
    case "/admin/api/conversation-state":
      return serveConversationState(res, services, token);
    case "/admin/api/workspace/tree":
      return serveWorkspace(res, url, services, token, "tree");
    case "/admin/api/workspace/file":
      return serveWorkspace(res, url, services, token, "file");
    case "/admin/api/skills":
      return serveSkillsList(res, services, token);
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
  if (!matchesOffice(res, body.conversationId, body.platform, token)) return;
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

function matchesOffice(res: ServerResponse, id: unknown, platform: unknown, token: AdminToken) {
  if ((id && id !== token.conversationId) || (platform && platform !== token.platform)) {
    jsonRes(res, 403, { error: "Invalid conversation scope." });
    return false;
  }
  return true;
}
function serveConversationState(
  res: ServerResponse,
  services: AdminServices,
  token: AdminToken,
): void {
  const conversationId = token.conversationId;

  const conversationConfig = services.readOffice(token.token);
  const { visibility, source } = conversationConfig.visibility;

  jsonRes(res, 200, {
    conversationId,
    provider: conversationConfig.provider,
    model: conversationConfig.model,
    thinkingLevel: conversationConfig.thinkingLevel,
    officeVisibility: visibility,
    officeVisibilitySource: source,
    officeVisibilityOverride: source === "override" ? "private" : null,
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

  try {
    const result = services.officeSettings.model(
      token.token,
      selection.provider,
      selection.model,
      selection.thinkingLevel,
    );
    if (!result) {
      jsonRes(res, 400, { error: "Unknown provider or model" });
      return;
    }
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

  try {
    const result = services.officeSettings.visibility(
      token.token,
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

  respondWithSettingsUpdate(res, () => {
    services.officeSettings.replyMode(token.token, replyMode);
    return { ok: true };
  });
}

async function serveConversationSessionLink(
  res: ServerResponse,
  body: Record<string, unknown>,
  services: AdminServices,
  token: AdminToken,
): Promise<void> {
  if (Object.keys(body).some((key) => !["token", "conversationId", "platform"].includes(key))) {
    jsonRes(res, 403, { error: "Invalid session link request" });
    return;
  }
  if (!services.issueSessionLink) {
    jsonRes(res, 503, { error: "Session view token store not available" });
    return;
  }
  if (!services.portalBaseUrl) {
    jsonRes(res, 503, {
      error: "Portal URL not configured. Set MIKAN_LINK_URL to enable link generation.",
    });
    return;
  }

  try {
    const viewToken = await services.issueSessionLink(token.token);
    if (!viewToken) {
      jsonRes(res, 404, { error: "No session found for this conversation" });
      return;
    }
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

const WORKSPACE_TOP_DIRS = new Set(["scratch"]);

function isWorkspacePathAllowed(rel: string): boolean {
  if (rel === "") return true;
  const first = rel.split("/").find(Boolean);
  if (first === undefined) return true;
  return WORKSPACE_TOP_DIRS.has(first);
}

interface TreeNode {
  name: string;
  path: string;
  type: "dir" | "file";
  children?: TreeNode[];
}

type Browser = ReturnType<AdminOfficeScope["workspaceBrowser"]>;
function buildTree(browser: Browser, start: string): TreeNode {
  let count = 0;
  function walk(path: string, type: TreeNode["type"], depth: number): TreeNode {
    count++;
    const node: TreeNode = { name: path ? basename(path) : ".", path, type };
    if (type !== "dir" || depth >= WORKSPACE_TREE_MAX_DEPTH) return node;
    node.children = [];
    for (const entry of browser
      .list(path)
      .toSorted((a, b) =>
        a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1,
      )) {
      if (count >= WORKSPACE_TREE_MAX_ENTRIES) break;
      const child = path ? path + "/" + entry.name : entry.name;
      if (isWorkspacePathAllowed(child)) node.children.push(walk(child, entry.kind, depth + 1));
    }
    return node;
  }
  return walk(start, "dir", 0);
}

function previewBody({ bytes, contentType, mtime }: ReturnType<Browser["preview"]>) {
  const binary = contentType === "application/octet-stream";
  return {
    size: bytes.length,
    mtimeMs: mtime,
    contentType,
    binary,
    content: binary ? null : bytes.toString("utf8"),
  };
}

function serveWorkspace(
  res: ServerResponse,
  url: URL,
  services: AdminServices,
  token: AdminToken,
  mode: "tree" | "file",
): void {
  const requested = url.searchParams.get("conversationId");
  const platform = url.searchParams.get("platform");
  const path = url.searchParams.get("path") ?? "";
  if (
    (requested && requested !== token.conversationId) ||
    (platform && platform !== token.platform) ||
    !isWorkspacePathAllowed(path)
  ) {
    jsonRes(res, 403, { error: "Invalid workspace scope" });
    return;
  }
  try {
    const body = services.withAdminOffice(token.token, (scope) => {
      const browser = scope.workspaceBrowser();
      if (mode === "tree")
        return {
          conversationId: token.conversationId,
          root: path || ".",
          tree: buildTree(browser, path),
        };
      return { path, ...previewBody(browser.preview(path)) };
    });
    jsonRes(res, 200, body);
  } catch (error) {
    if (error instanceof RangeError) jsonRes(res, 413, { error: "File too large to preview" });
    else jsonRes(res, 403, { error: "Workspace entry unavailable" });
  }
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

function officeSkillListing(services: AdminServices, token: AdminToken) {
  const patterns = services.readOffice(token.token).patterns;
  return services.withAdminOffice(token.token, (scope) => {
    const browser = scope.workspaceBrowser();
    const documents: { ref: string; text: string }[] = [];
    function collect(dir: string) {
      const entries = browser.list(dir);
      const read = (name: string) => {
        const ref = dir + "/" + name;
        const { bytes, contentType } = browser.preview(ref);
        if (contentType.startsWith("text/")) documents.push({ ref, text: bytes.toString("utf8") });
      };
      if (entries.some((e) => e.name === "SKILL.md" && e.kind === "file")) {
        read("SKILL.md");
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".") || e.name === "node_modules") continue;
        if (e.kind === "dir") collect(dir + "/" + e.name);
        else if (dir === "skills" && e.name.endsWith(".md")) read(e.name);
      }
    }
    if (browser.list("").some((e) => e.name === "skills" && e.kind === "dir")) collect("skills");
    const { skills, prompt } = services.describeSkills(documents, patterns);
    return {
      conversationId: token.conversationId,
      skills: skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        directory: skill.directory,
        source: skill.source,
        enabled: skill.enabled,
        editable: !skill.directory.includes("/"),
        globalRule: null,
        conversationRule: skillRule(skill.directory, patterns),
      })),
      prompt,
    };
  });
}

function serveSkillsList(res: ServerResponse, services: AdminServices, token: AdminToken): void {
  jsonRes(res, 200, officeSkillListing(services, token));
}

function serveSkillToggle(
  res: ServerResponse,
  body: Record<string, unknown>,
  services: AdminServices,
  token: AdminToken,
): void {
  if (body.scope !== "conversation" || body.source !== "conversation") {
    jsonRes(res, 403, { error: "Office skills only" });
    return;
  }
  const state = typeof body.state === "string" ? body.state : "";
  if (state !== "inherit" && state !== "load" && state !== "unload") {
    jsonRes(res, 400, { error: "Invalid scope or state" });
    return;
  }
  const skill = officeSkillListing(services, token).skills.find(
    (entry) => entry.source === body.source && entry.directory === body.directory,
  );
  if (!skill) {
    jsonRes(res, 404, { error: "Skill not found" });
    return;
  }
  services.officeSettings.skill(token.token, skill.directory, state);
  jsonRes(res, 200, officeSkillListing(services, token));
}

function serveSkillFile(
  res: ServerResponse,
  url: URL,
  services: AdminServices,
  token: AdminToken,
): void {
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

  try {
    const result = services.withAdminOffice(token.token, (scope) =>
      previewBody(scope.workspaceBrowser().preview("skills/" + directory + "/SKILL.md")),
    );
    jsonRes(res, 200, { source, directory, ...result });
  } catch (error) {
    jsonRes(res, error instanceof RangeError ? 413 : 404, { error: "Skill preview unavailable" });
  }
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

  if (body.scope === "global" || body.source !== "conversation") {
    jsonRes(res, 403, { error: "Office skills only" });
    return;
  }
  const directory = typeof body.directory === "string" ? body.directory.trim() : "";
  if (!directory || !SKILL_DIRECTORY_PATTERN.test(directory)) {
    jsonRes(res, 400, {
      error: "directory must be lowercase a-z, 0-9 and hyphens",
    });
    return;
  }
  if (action === "delete") {
    try {
      if (!services.mutateSkill(token.token, directory, { action })) {
        jsonRes(res, 404, { error: "Skill not found" });
        return;
      }
      jsonRes(res, 200, { ok: true });
    } catch (err) {
      jsonRes(res, 500, { error: errorMessage(err) });
    }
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
    const frontmatter = ["---", `name: ${name}`, `description: ${description}`, "---", ""].join(
      "\n",
    );
    services.mutateSkill(token.token, directory, {
      action,
      content: frontmatter + content.trim() + "\n",
    });
  } catch (err) {
    jsonRes(res, 500, { error: errorMessage(err) });
    return;
  }
  jsonRes(res, 200, { ok: true, name, directory, source: "conversation" });
}

async function serveConversationEventsList(
  res: ServerResponse,
  url: URL,
  services: AdminServices,
  token: AdminToken,
): Promise<void> {
  if (
    !matchesOffice(
      res,
      url.searchParams.get("conversationId"),
      url.searchParams.get("platform"),
      token,
    )
  )
    return;
  if (!services.schedules) {
    jsonRes(res, 503, { error: "Schedules unavailable" });
    return;
  }
  jsonRes(res, 200, {
    conversationId: token.conversationId,
    events: await services.schedules.list(token.token),
  });
}

async function serveConversationEventDelete(
  res: ServerResponse,
  body: Record<string, unknown>,
  services: AdminServices,
  token: AdminToken,
): Promise<void> {
  if (!matchesOffice(res, body.conversationId, body.platform, token)) return;
  let name: string;
  try {
    name = validateEventFilename(typeof body.name === "string" ? body.name : "");
  } catch {
    jsonRes(res, 400, { error: "Invalid name" });
    return;
  }
  if (!services.schedules) {
    jsonRes(res, 503, { error: "Schedules unavailable" });
    return;
  }
  try {
    await services.schedules.delete(token.token, name);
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
