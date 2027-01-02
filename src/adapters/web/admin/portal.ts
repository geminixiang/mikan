import { validateEventFilename } from "../../../events/index.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, matchesGlob } from "node:path";
import { formatSkillFrontmatter, validateSkill } from "../../../harness/skills.js";
import type { AdminOfficeScope } from "../../../office/types.js";
import { isThinkingLevel } from "../../../settings/index.js";
import { errorMessage } from "../../../unknown-values.js";
import { jsonResponse as jsonRes, readJsonBody, writePortalPage } from "../portal-shell.js";
import { InMemoryTokenStore } from "../token-store.js";
import { renderAdminPage } from "./page.js";
import { ADMIN_API_PREFIX } from "./client-assets.js";
import type { AdminServices, AdminToken, AdminTokenCreateOptions } from "./types.js";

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

function usesProject({ project }: AdminServices, { platform, conversationId }: AdminToken) {
  return project?.({ platform, conversationId }) ?? false;
}

export async function handleAdminRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  services: AdminServices,
): Promise<boolean> {
  if (req.method === "GET" && url.pathname === "/admin") {
    const token = services.adminTokenStore.peek(url.searchParams.get("token") ?? "");
    writePortalPage(res, token ? 200 : 403, () =>
      renderAdminPage(token, token && usesProject(services, token)),
    );
    return true;
  }

  if (url.pathname.startsWith(ADMIN_API_PREFIX)) {
    await routeApiRequest(req, res, url, services);
    return true;
  }

  return false;
}

const ADMIN_SCOPE_FIELDS = ["token", "conversationId", "platform"];

async function routeApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  services: AdminServices,
): Promise<void> {
  const { method } = req;
  const path = url.pathname.slice(ADMIN_API_PREFIX.length);
  if (method !== "GET" && method !== "POST") return reject(res, 405, "Method not allowed");
  const limit = path === "skills/mutate" ? 256 * 1024 : 32 * 1024;
  const body: Record<string, unknown> | null =
    method === "GET"
      ? Object.fromEntries(ADMIN_SCOPE_FIELDS.map((key) => [key, url.searchParams.get(key)]))
      : await readJsonBody(req, res, limit);
  if (!body) return;
  const api = authorizeAdminApi(res, services, body);
  if (!api) return;
  if (
    (path === "skills" || path.startsWith("skills/") || path.startsWith("workspace/")) &&
    usesProject(services, api.token)
  )
    return reject(res, 403, "Workspace and skill controls are unavailable for this SSH project.");
  switch (`${method} ${path}`) {
    case "GET conversation-state":
      return serveConversationState(api);
    case "GET workspace/tree":
      return serveWorkspace(api, url, "tree");
    case "GET workspace/file":
      return serveWorkspace(api, url, "file");
    case "GET skills":
      return jsonRes(res, 200, officeSkillListing(services, api.token));
    case "GET skills/file":
      return serveSkillFile(api, url);
    case "GET conversations/events":
      return serveConversationEventsList(api);
    case "POST conversations/model":
      return serveConversationModelUpdate(api);
    case "POST conversations/slack":
      return serveConversationSlackUpdate(api);
    case "POST conversations/session-link":
      return serveConversationSessionLink(api);
    case "POST conversations/events/delete":
      return serveConversationEventDelete(api);
    case "POST skills/mutate":
      return serveSkillMutation(api);
    case "POST skills/toggle":
      return serveSkillToggle(api);
    default:
      reject(res, 404, "Not found");
  }
}

function reject(res: ServerResponse, status: number, error: string): void {
  jsonRes(res, status, { error });
}

interface AdminApiRequest {
  res: ServerResponse;
  services: AdminServices;
  token: AdminToken;
  body: Record<string, unknown>;
}

function authorizeAdminApi(
  res: ServerResponse,
  services: AdminServices,
  body: Record<string, unknown>,
): AdminApiRequest | void {
  const token = services.adminTokenStore.peek(typeof body.token === "string" ? body.token : "");
  if (!token) return reject(res, 403, "Unauthorized");
  const { conversationId, platform } = body;
  if (
    (conversationId && conversationId !== token.conversationId) ||
    (platform && platform !== token.platform)
  )
    return reject(res, 403, "Invalid conversation scope.");

  return { res, services, token, body };
}

function serveConversationState({ res, services, token }: AdminApiRequest): void {
  const { provider, model, thinkingLevel, slack } = services.readOffice(token.token);
  jsonRes(res, 200, {
    conversationId: token.conversationId,
    provider,
    model,
    thinkingLevel,
    slack,
  });
}

function field(value: unknown, fallback = "") {
  return typeof value === "string" ? value.trim() : fallback;
}

function serveConversationModelUpdate({ res, services, token, body }: AdminApiRequest): void {
  const provider = field(body.provider);
  const model = field(body.model);
  if (!provider || !model) return reject(res, 400, "Missing provider or model");
  const thinkingLevel = isThinkingLevel(body.thinkingLevel) ? body.thinkingLevel : undefined;
  try {
    const result = services.officeSettings.model(token.token, provider, model, thinkingLevel);
    if (!result) return reject(res, 400, "Unknown provider or model");
    if (!result.ok)
      return reject(
        res,
        409,
        "Conversation has a running job; retry after it finishes (or /stop it).",
      );
    jsonRes(res, 200, { ok: true, runtimeSwitched: result.runtimeSwitched });
  } catch (err) {
    reject(res, 500, errorMessage(err));
  }
}

function serveConversationSlackUpdate({ res, services, token, body }: AdminApiRequest): void {
  const replyMode = body.replyMode;
  if (replyMode !== "top-level" && replyMode !== "thread")
    return reject(res, 400, "replyMode must be 'top-level' or 'thread'");

  try {
    services.officeSettings.replyMode(token.token, replyMode);
    jsonRes(res, 200, { ok: true });
  } catch (err) {
    reject(res, 500, errorMessage(err));
  }
}

async function serveConversationSessionLink({
  res,
  services,
  token,
  body,
}: AdminApiRequest): Promise<void> {
  if (Object.keys(body).some((key) => !ADMIN_SCOPE_FIELDS.includes(key)))
    return reject(res, 403, "Invalid session link request");
  if (!services.issueSessionLink) return reject(res, 503, "Session view token store not available");
  if (!services.portalBaseUrl)
    return reject(
      res,
      503,
      "Portal URL not configured. Set MIKAN_LINK_URL to enable link generation.",
    );

  try {
    const viewToken = await services.issueSessionLink(token.token);
    if (!viewToken) return reject(res, 404, "No session found for this conversation");
    const url = `${services.portalBaseUrl}/session?token=${encodeURIComponent(viewToken)}`;
    jsonRes(res, 200, { ok: true, url });
  } catch (err) {
    reject(res, 500, errorMessage(err));
  }
}

const WORKSPACE_TREE_MAX_DEPTH = 4;
const WORKSPACE_TREE_MAX_ENTRIES = 800;

function isWorkspacePathAllowed(rel: string): boolean {
  const first = rel.split("/").find(Boolean);
  return first === undefined || first === "scratch";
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
  { res, services, token }: AdminApiRequest,
  url: URL,
  mode: "tree" | "file",
): void {
  const path = url.searchParams.get("path") ?? "";
  if (!isWorkspacePathAllowed(path)) return reject(res, 403, "Invalid workspace scope");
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
    if (error instanceof RangeError) return reject(res, 413, "File too large to preview");
    reject(res, 403, "Workspace entry unavailable");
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

function serveSkillToggle({ res, services, token, body }: AdminApiRequest): void {
  if (body.scope !== "conversation" || body.source !== "conversation")
    return reject(res, 403, "Office skills only");
  const { state } = body;
  if (state !== "inherit" && state !== "load" && state !== "unload")
    return reject(res, 400, "Invalid scope or state");
  const skill = officeSkillListing(services, token).skills.find(
    (entry) => entry.source === body.source && entry.directory === body.directory,
  );
  if (!skill) return reject(res, 404, "Skill not found");
  services.officeSettings.skill(token.token, skill.directory, state);
  jsonRes(res, 200, officeSkillListing(services, token));
}

function serveSkillFile({ res, services, token }: AdminApiRequest, url: URL): void {
  const source = field(url.searchParams.get("source"));
  const directory = field(url.searchParams.get("directory"));
  if (source !== "conversation") return reject(res, 403, "Office skills only");
  if (
    !directory ||
    directory.startsWith("/") ||
    directory.includes("\\") ||
    directory.split("/").includes("..")
  )
    return reject(res, 400, "Invalid skill directory");

  try {
    const result = services.withAdminOffice(token.token, (scope) =>
      previewBody(scope.workspaceBrowser().preview("skills/" + directory + "/SKILL.md")),
    );
    jsonRes(res, 200, { source, directory, ...result });
  } catch (error) {
    reject(res, error instanceof RangeError ? 413 : 404, "Skill preview unavailable");
  }
}

const SKILL_DIRECTORY_PATTERN = /^[a-z0-9-]+$/;

function serveSkillMutation({ res, services, token, body }: AdminApiRequest): void {
  const action = body.action;
  if (action !== "save" && action !== "delete")
    return reject(res, 400, "action must be 'save' or 'delete'");

  if (body.scope === "global" || body.source !== "conversation")
    return reject(res, 403, "Office skills only");
  const directory = field(body.directory);
  if (!SKILL_DIRECTORY_PATTERN.test(directory))
    return reject(res, 400, "directory must be lowercase a-z, 0-9 and hyphens");
  try {
    if (action === "delete") {
      if (!services.mutateSkill(token.token, directory, { action }))
        return reject(res, 404, "Skill not found");
      return jsonRes(res, 200, { ok: true });
    }

    const name = field(body.name, directory);
    const description = field(body.description);
    if (!description) return reject(res, 400, "description is required");
    const errors = validateSkill(name, description);
    if (errors.length > 0) return reject(res, 400, errors.join("; "));

    const frontmatter = formatSkillFrontmatter(name, description);
    services.mutateSkill(token.token, directory, {
      action,
      content: frontmatter + field(body.content) + "\n",
    });
    jsonRes(res, 200, { ok: true, name, directory, source: "conversation" });
  } catch (err) {
    reject(res, 500, errorMessage(err));
  }
}

async function serveConversationEventsList({
  res,
  services,
  token,
}: AdminApiRequest): Promise<void> {
  if (!services.schedules) return reject(res, 503, "Schedules unavailable");
  jsonRes(res, 200, {
    conversationId: token.conversationId,
    events: await services.schedules.list(token.token),
  });
}

async function serveConversationEventDelete({
  res,
  services,
  token,
  body,
}: AdminApiRequest): Promise<void> {
  let name: string;
  try {
    name = validateEventFilename(typeof body.name === "string" ? body.name : "");
  } catch {
    return reject(res, 400, "Invalid name");
  }
  if (!services.schedules) return reject(res, 503, "Schedules unavailable");
  try {
    await services.schedules.delete(token.token, name);
    jsonRes(res, 200, { ok: true });
  } catch (err) {
    const message = errorMessage(err);
    reject(res, /not found/.test(message) ? 404 : 500, message);
  }
}
