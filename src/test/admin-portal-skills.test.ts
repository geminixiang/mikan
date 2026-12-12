import { issueTestLink } from "./fixtures/host-links.js";
import { createServer, type Server } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createOfficeAddress, officeKey } from "../office/index.js";
import { handleAdminRequest, InMemoryAdminTokenStore } from "../adapters/web/admin/portal.js";
import type { AdminServices } from "../adapters/web/admin/types.js";
import { SessionStore, backfillImportedUsage } from "../sessions/session-store.js";
import { RUN_CAUSE_CUSTOM_TYPE } from "../runtime/types.js";
import { createWorkspace } from "./workspace-fixture.js";

const CONVERSATION_ID = "C-SKILLS";
const ADDRESS = createOfficeAddress("slack", CONVERSATION_ID);

let base: string;
let workspaceDir: string;
let server: Server;
let origin: string;
let token: string;
let otherToken: string;

import { mutateOfficeSkill } from "../infrastructure/skill-tree.js";
import { withWorkspaceBrowser } from "../infrastructure/workspace-browser.js";
import { OfficeEventStore } from "../events/index.js";
import { describeSkillDocuments } from "../harness/skills.js";
import { portalOfficeAccess } from "../office/portal-view.js";
function startServer(services: AdminServices): Promise<{ server: Server; origin: string }> {
  const instance = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    void handleAdminRequest(req, res, url, services).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  return new Promise((resolve) => {
    instance.listen(0, "127.0.0.1", () => {
      const address = instance.address() as AddressInfo;
      resolve({ server: instance, origin: `http://127.0.0.1:${address.port}` });
    });
  });
}

interface ErrorBody {
  error: string;
}

interface SkillsListBody {
  skills: { name: string; description: string; directory: string }[];
}

interface JsonResponse<T> {
  status: number;
  body: T;
}

async function readJsonResponse<T>(response: Response): Promise<JsonResponse<T>> {
  return { status: response.status, body: JSON.parse(await response.text()) };
}

async function get<T>(path: string): Promise<JsonResponse<T>> {
  const response = await fetch(
    `${origin}${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`,
  );
  return readJsonResponse<T>(response);
}

async function post<T = ErrorBody>(path: string, body: object): Promise<JsonResponse<T>> {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, ...body }),
  });
  return readJsonResponse<T>(response);
}

let displayPatterns: string[] | undefined;
beforeEach(async () => {
  displayPatterns = undefined;
  base = mkdtempSync(join(realpathSync(homedir()), ".mikan-admin-skills-"));
  const stateDir = join(base, "state");
  workspaceDir = join(base, "workspace");
  mkdirSync(stateDir, { recursive: true });
  const workspace = createWorkspace({ root: workspaceDir, stateDir });
  workspace.office(ADDRESS).ensure();

  const adminTokenStore = new InMemoryAdminTokenStore(issueTestLink);
  token = adminTokenStore.create({
    platform: "slack",
    platformUserId: "U1",
    conversationId: CONVERSATION_ID,
  }).token;
  otherToken = adminTokenStore.create({
    platform: "slack",
    platformUserId: "U2",
    conversationId: "D-OTHER",
  }).token;
  const access = portalOfficeAccess(
    workspace,
    (bearer) => adminTokenStore.peek(bearer),
    mutateOfficeSkill,
    withWorkspaceBrowser,
    {
      schedules: {
        list: (office) => new OfficeEventStore(office.eventFiles()).listSummaries(),
        delete: (office, name) => new OfficeEventStore(office.eventFiles()).delete(name),
      },
      sessionLink: async (office, principal) =>
        `${principal.platformUserId}:${office.address.conversationId}`,
      registeredModel: (provider, model) => provider === "acme" && model === "registered",
    },
  );
  const started = await startServer({
    ...access,
    readOffice(bearer) {
      const view = access.readOffice(bearer);
      return { ...view, patterns: displayPatterns ?? view.patterns };
    },
    adminTokenStore,
    describeSkills: describeSkillDocuments,
    portalBaseUrl: "https://example.com",
  });
  server = started.server;
  origin = started.origin;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(base, { recursive: true, force: true });
});

describe("Admin conversation scope", () => {
  test("the admin bearer issues only its own top-level session link", async () => {
    const route = "/admin/api/conversations/session-link";
    expect(await post(route, {})).toMatchObject({
      status: 200,
      body: { url: `https://example.com/session?token=U1%3A${CONVERSATION_ID}` },
    });
    expect((await post(route, { token: otherToken, conversationId: CONVERSATION_ID })).status).toBe(
      403,
    );
    expect((await post(route, { sessionKey: `${CONVERSATION_ID}:foreign` })).status).toBe(403);
  });
  test("the schedule operation takes its office from the admin bearer, never from request fields", async () => {
    const workspace = createWorkspace({ root: workspaceDir, stateDir: join(base, "state") });
    const sibling = workspace.office(createOfficeAddress("slack", "D-OTHER"));
    sibling.ensure();
    const otherSchedules = new OfficeEventStore(sibling.eventFiles());
    await otherSchedules.create("notice.json", {
      type: "one-shot",
      platform: "slack",
      conversationId: "D-OTHER",
      conversationKind: "direct",
      text: "sibling only",
      at: "2099-01-01T00:00:00Z",
    });
    const own = await get<{ events: unknown[] }>("/admin/api/conversations/events");
    expect(own).toMatchObject({
      status: 200,
      body: { conversationId: CONVERSATION_ID, events: [] },
    });
    const foreign = await fetch(
      `${origin}/admin/api/conversations/events?token=${otherToken}&conversationId=${CONVERSATION_ID}`,
    );
    expect(foreign.status).toBe(403);
    expect(
      (
        await post("/admin/api/conversations/events/delete", {
          conversationId: "D-OTHER",
          name: "notice.json",
        })
      ).status,
    ).toBe(403);
    expect(
      (await post("/admin/api/conversations/events/delete", { name: "notice.json" })).status,
    ).toBe(404);
    expect(await otherSchedules.list()).toHaveLength(1);
  });
  test("a valid office bearer cannot set an unregistered model", async () => {
    const accepted = await post("/admin/api/conversations/model", {
      conversationId: CONVERSATION_ID,
      provider: "acme",
      model: "registered",
    });
    expect(accepted.status).toBe(200);
    const response = await post("/admin/api/conversations/model", {
      conversationId: CONVERSATION_ID,
      provider: "acme",
      model: "not-registered",
    });
    expect(response.status).toBe(400);
    const state = await get<{ model?: string }>("/admin/api/conversation-state");
    expect(state.body.model).toBe("registered");
  });
  test("every conversation endpoint refuses an invalid conversation the same way", async () => {
    const query = "conversationId=..%2Fescape";
    const responses = await Promise.all([
      get(`/admin/api/conversation-state?${query}`),
      get(`/admin/api/workspace/tree?${query}`),
      get(`/admin/api/workspace/file?${query}&path=MEMORY.md`),
      get(`/admin/api/skills?${query}`),
      get(`/admin/api/skills/file?${query}&source=conversation&directory=demo`),
      get(`/admin/api/conversations/events?${query}`),
      post("/admin/api/conversations/model", {
        conversationId: "../escape",
        provider: "anthropic",
        model: "claude",
      }),
      post("/admin/api/conversations/visibility", {
        conversationId: "../escape",
        visibility: "private",
      }),
      post("/admin/api/skills/mutate", {
        conversationId: "../escape",
        action: "delete",
        source: "conversation",
        directory: "demo",
      }),
    ]);

    expect(responses.map((response) => response.status)).toEqual(responses.map(() => 403));
  });
});

describe("Admin response metadata", () => {
  test("reading office visibility does not provision installation memory or skills", async () => {
    const memory = join(workspaceDir, "MEMORY.md"),
      skills = join(workspaceDir, "skills");
    expect([existsSync(memory), existsSync(skills)]).toEqual([false, false]);
    const response = await get<{ officeVisibility: string }>("/admin/api/conversation-state");
    expect(response.status).toBe(200);
    expect(response.body.officeVisibility).toBe("private");
    expect([existsSync(memory), existsSync(skills)]).toEqual([false, false]);
  });
  test("workspace browser confines list and preview to the token's office", async () => {
    const scratch = join(workspaceDir, officeKey(ADDRESS), "scratch");
    const other = createOfficeAddress("slack", "D-OTHER");
    const foreign = join(workspaceDir, officeKey(other), "scratch");
    mkdirSync(scratch, { recursive: true });
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "foreign.txt"), "foreign office content");
    writeFileSync(join(scratch, "mine.txt"), "own content");
    symlinkSync(foreign, join(scratch, "foreign"));
    const own = await get<{ content: string }>("/admin/api/workspace/file?path=scratch/mine.txt");
    expect(own.body.content).toBe("own content");
    const tree = await get("/admin/api/workspace/tree?path=scratch");
    expect(JSON.stringify(tree.body)).not.toContain("foreign");
    for (const path of [
      "tree?path=scratch/foreign",
      "file?path=scratch/foreign/foreign.txt",
      "tree?path=scratch/..",
      "file?path=scratch/../MEMORY.md",
      "file?path=scratch/mine.txt&conversationId=D-OTHER",
    ]) {
      const response = await get(`/admin/api/workspace/${path}`);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(response.body)).not.toContain("foreign office content");
      expect(JSON.stringify(response.body)).not.toContain(base);
    }
    const foreignRequest = (query: string) =>
      fetch(`${origin}/admin/api/workspace/file?token=${otherToken}&${query}`);
    expect(
      (await foreignRequest(`conversationId=${CONVERSATION_ID}&path=scratch/mine.txt`)).status,
    ).toBe(403);
    const foreignPreview = await foreignRequest("path=scratch/foreign.txt");
    expect(await foreignPreview.json()).toMatchObject({ content: "foreign office content" });
    expect(JSON.stringify([tree.body, own.body])).not.toContain(base);
  });
  test("returns workspace tree navigation fields without unused metadata", async () => {
    const scratch = join(workspaceDir, officeKey(ADDRESS), "scratch");
    mkdirSync(join(scratch, "a", "b", "c"), { recursive: true });
    writeFileSync(join(scratch, "file.txt"), "preview me");

    const response = await get<{ tree: unknown }>(
      `/admin/api/workspace/tree?conversationId=${CONVERSATION_ID}`,
    );

    expect(response.status).toBe(200);
    expect(response.body.tree).toEqual({
      name: ".",
      path: "",
      type: "dir",
      children: [
        {
          name: "scratch",
          path: "scratch",
          type: "dir",
          children: [
            {
              name: "a",
              path: "scratch/a",
              type: "dir",
              children: [
                {
                  name: "b",
                  path: "scratch/a/b",
                  type: "dir",
                  children: [{ name: "c", path: "scratch/a/b/c", type: "dir" }],
                },
              ],
            },
            { name: "file.txt", path: "scratch/file.txt", type: "file" },
          ],
        },
      ],
    });
  });

  test("denies installation usage even when the token office has real sessions", async () => {
    const office = createWorkspace({ root: workspaceDir, stateDir: join(base, "state") }).office(
      ADDRESS,
    );
    const session = await SessionStore.open(office, ADDRESS.conversationId);
    await session.appendCustomEntry(RUN_CAUSE_CUSTOM_TYPE, { messageId: "1000.1" });
    await session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-test",
      usage: {
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 3,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    });
    await session.close();
    await backfillImportedUsage(office.sessionsPath, false);
    const thread = `${ADDRESS.conversationId}:1000.1`;
    const answer = (await SessionStore.sessionEntries(office, ADDRESS.conversationId))!.findLast(
      (entry) => entry.type === "message" && entry.message.role === "assistant",
    )!;
    await SessionStore.forkRun(office, thread, ADDRESS.conversationId, answer.id, []);

    const response = await get<{ sessions: { sessionKey: string }[] }>("/admin/api/session-usage");

    expect(response.status).toBe(404);
    expect(response.body).not.toHaveProperty("sessions");
  });
});

describe("Admin skills mutation API", () => {
  test("a skill preview cannot follow a directory link to another office", async () => {
    const skills = join(workspaceDir, officeKey(ADDRESS), "skills");
    const other = join(workspaceDir, officeKey(createOfficeAddress("slack", "D-OTHER")), "skills");
    writeSkill(other, "private", "sibling-only");
    mkdirSync(skills, { recursive: true });
    symlinkSync(join(other, "private"), join(skills, "linked"));
    const preview = await get("/admin/api/skills/file?source=conversation&directory=linked");
    expect(preview.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(preview.body)).not.toContain("sibling-only");
    expect(JSON.stringify(preview.body)).not.toContain(base);
  });
  test("creates a conversation-scoped skill", async () => {
    const created = await post("/admin/api/skills/mutate", {
      action: "save",
      scope: "conversation",
      source: "conversation",
      directory: "deploy-prod",
      name: "deploy-prod",
      description: "Ship to production",
      content: "Run the deploy script.",
      conversationId: CONVERSATION_ID,
    });

    expect(created).toMatchObject({
      status: 200,
      body: { ok: true, name: "deploy-prod", directory: "deploy-prod", source: "conversation" },
    });

    const skillPath = join(workspaceDir, officeKey(ADDRESS), "skills", "deploy-prod", "SKILL.md");
    expect(existsSync(skillPath)).toBe(true);
    const listed = await get<SkillsListBody>(`/admin/api/skills?conversationId=${CONVERSATION_ID}`);
    expect(listed.body.skills).toContainEqual(
      expect.objectContaining({ name: "deploy-prod", description: "Ship to production" }),
    );
  });

  test("an office admin cannot widen a skill write to the installation", async () => {
    const created = await post("/admin/api/skills/mutate", {
      action: "save",
      scope: "global",
      source: "global",
      directory: "team-norms",
      name: "team-norms",
      description: "Use when discussing team conventions",
      content: "Follow the team style guide.",
      conversationId: CONVERSATION_ID,
    });
    const path = join(workspaceDir, "skills", "team-norms", "SKILL.md");
    expect(existsSync(path)).toBe(false);
    expect(created.status).toBe(403);
  });

  test("edits an existing skill in place", async () => {
    await post("/admin/api/skills/mutate", {
      action: "save",
      source: "conversation",
      directory: "runbook",
      name: "runbook",
      description: "First version",
      content: "v1",
      conversationId: CONVERSATION_ID,
    });

    const updated = await post("/admin/api/skills/mutate", {
      action: "save",
      source: "conversation",
      directory: "runbook",
      name: "runbook",
      description: "Second version",
      content: "v2",
      conversationId: CONVERSATION_ID,
    });
    expect(updated.status).toBe(200);

    const listed = await get<SkillsListBody>(`/admin/api/skills?conversationId=${CONVERSATION_ID}`);
    expect(listed.body.skills).toContainEqual(
      expect.objectContaining({ name: "runbook", description: "Second version" }),
    );
  });

  test("deletes a skill", async () => {
    await post("/admin/api/skills/mutate", {
      action: "save",
      source: "conversation",
      directory: "throwaway",
      name: "throwaway",
      description: "Temporary",
      content: "x",
      conversationId: CONVERSATION_ID,
    });

    const deleted = await post("/admin/api/skills/mutate", {
      action: "delete",
      source: "conversation",
      directory: "throwaway",
      conversationId: CONVERSATION_ID,
    });
    expect(deleted).toMatchObject({ status: 200, body: { ok: true } });

    const listed = await get<SkillsListBody>(`/admin/api/skills?conversationId=${CONVERSATION_ID}`);
    expect(listed.body.skills.map((s) => s.directory)).not.toContain("throwaway");
  });

  test("rejects a delete for a skill that does not exist", async () => {
    const response = await post("/admin/api/skills/mutate", {
      action: "delete",
      source: "conversation",
      directory: "missing",
      conversationId: CONVERSATION_ID,
    });
    expect(response).toMatchObject({ status: 404, body: { error: "Skill not found" } });
  });

  test("rejects an invalid directory name", async () => {
    const response = await post("/admin/api/skills/mutate", {
      action: "save",
      source: "conversation",
      directory: "Not Valid!",
      name: "x",
      description: "y",
      content: "z",
      conversationId: CONVERSATION_ID,
    });
    expect(response.status).toBe(400);
    expect(response.body.error).toContain("directory must be");
  });

  test("rejects a missing description", async () => {
    const response = await post("/admin/api/skills/mutate", {
      action: "save",
      source: "conversation",
      directory: "no-desc",
      name: "no-desc",
      description: "",
      content: "body",
      conversationId: CONVERSATION_ID,
    });
    expect(response).toMatchObject({ status: 400, body: { error: "description is required" } });
  });

  test("rejects an invalid action", async () => {
    const response = await post("/admin/api/skills/mutate", {
      action: "wipe",
      source: "conversation",
      directory: "x",
      conversationId: CONVERSATION_ID,
    });
    expect(response.status).toBe(400);
  });

  test("rejects a path-escaping directory", async () => {
    const response = await post("/admin/api/skills/mutate", {
      action: "save",
      source: "conversation",
      directory: "../../etc",
      name: "x",
      description: "y",
      content: "z",
      conversationId: CONVERSATION_ID,
    });
    expect(response.status).toBe(400);
  });

  test.each(["save", "delete"])(
    "%s refuses a replaced office ancestor and preserves the outside skill",
    async (action) => {
      const office = join(workspaceDir, officeKey(ADDRESS));
      const outside = join(base, "outside");
      writeSkill(join(outside, "skills"), "sample", "sample");
      const file = join(outside, "skills", "sample", "SKILL.md");
      const before = readFileSync(file);
      rmSync(office, { recursive: true });
      symlinkSync(outside, office);
      const response = await post("/admin/api/skills/mutate", {
        action,
        source: "conversation",
        directory: "sample",
        description: "updated",
        content: "changed",
      });
      expect(response.status).toBe(500);
      expect(readFileSync(file)).toEqual(before);
    },
  );

  test("refuses to write through a symlinked skill directory", async () => {
    const skillsDir = join(workspaceDir, officeKey(ADDRESS), "skills");
    mkdirSync(skillsDir, { recursive: true });
    const outsideTarget = mkdtempSync(join(tmpdir(), "mikan-admin-skills-outside-"));
    symlinkSync(outsideTarget, join(skillsDir, "linked"));

    const response = await post("/admin/api/skills/mutate", {
      action: "save",
      source: "conversation",
      directory: "linked",
      name: "linked",
      description: "should not write",
      content: "x",
      conversationId: CONVERSATION_ID,
    });

    expect(response.status).toBe(500);
    expect(existsSync(join(outsideTarget, "SKILL.md"))).toBe(false);
    rmSync(outsideTarget, { recursive: true, force: true });
  });
});

interface Listed {
  name: string;
  source: string;
  directory: string;
  enabled: boolean;
  globalRule: string | null;
  conversationRule: string | null;
}
interface ListBody {
  skills: Listed[];
  prompt: { listed: number; total: number; chars: number };
}

function writeSkill(root: string, directory: string, name: string): void {
  mkdirSync(join(root, directory), { recursive: true });
  writeFileSync(
    join(root, directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} instructions\n---\nBody`,
  );
}

const skillStates = (body: ListBody) =>
  Object.fromEntries(
    body.skills.map((s) => [s.name, [s.enabled, s.globalRule, s.conversationRule]]),
  );

describe("Admin skill enablement", () => {
  beforeEach(() => {
    const stateDir = join(base, "state");
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({ llm: { provider: "anthropic", model: "m", thinkingLevel: "off" } }),
    );
    const office = createWorkspace({ root: workspaceDir, stateDir }).office(ADDRESS);
    writeSkill(join(workspaceDir, "skills"), "secret", "secret");
    writeSkill(office.skillsDir, "bundle/vendors/alpha", "alpha");
    writeSkill(office.skillsDir, "beta", "beta");
  });

  test("lists only office skills, never installation skills", async () => {
    const listed = await get<ListBody>(`/admin/api/skills?conversationId=${CONVERSATION_ID}`);
    expect(listed.status).toBe(200);
    expect(listed.body.skills.map((s) => [s.name, s.directory])).toEqual([
      ["beta", "beta"],
      ["alpha", "bundle/vendors/alpha"],
    ]);
    expect(skillStates(listed.body)).toEqual({
      alpha: [true, null, null],
      beta: [true, null, null],
    });
    expect(listed.body.prompt).toMatchObject({ listed: 2, total: 2 });
  });

  test("denies global reads and toggles; office rules can cycle inherit, load and unload", async () => {
    const toggle = (body: object) =>
      post<ListBody>("/admin/api/skills/toggle", { conversationId: CONVERSATION_ID, ...body });

    let result = await toggle({
      scope: "global",
      source: "global",
      directory: "bundle/vendors/alpha",
      state: "unload",
    });
    expect(result.status).toBe(403);
    expect(
      JSON.parse(readFileSync(join(base, "state", "settings.json"), "utf8")).skills,
    ).toBeUndefined();
    expect((await get("/admin/api/skills/file?source=global&directory=secret")).status).toBe(403);
    result = await toggle({
      scope: "conversation",
      source: "conversation",
      directory: "bundle/vendors/alpha",
      state: "load",
    });
    expect(skillStates(result.body).alpha).toEqual([true, null, "+"]);
    result = await toggle({
      scope: "conversation",
      source: "conversation",
      directory: "beta",
      state: "unload",
    });
    expect(skillStates(result.body).beta).toEqual([false, null, "-"]);
    const office = createWorkspace({ root: workspaceDir, stateDir: join(base, "state") }).office(
      ADDRESS,
    );
    expect(
      JSON.parse(readFileSync(join(office.stateDir, "settings.json"), "utf-8")).skills,
    ).toEqual(["+bundle/vendors/alpha", "-beta"]);

    result = await toggle({
      scope: "conversation",
      source: "conversation",
      directory: "bundle/vendors/alpha",
      state: "inherit",
    });
    expect(skillStates(result.body).alpha).toEqual([true, null, null]);
  });

  test("a portal toggle changes one skill without importing patterns from its display snapshot", async () => {
    displayPatterns = ["-foreign"];
    const result = await post("/admin/api/skills/toggle", {
      conversationId: CONVERSATION_ID,
      scope: "conversation",
      source: "conversation",
      directory: "beta",
      state: "unload",
    });
    expect(result.status).toBe(200);
    const office = createWorkspace({ root: workspaceDir, stateDir: join(base, "state") }).office(
      ADDRESS,
    );
    expect(JSON.parse(readFileSync(join(office.stateDir, "settings.json"), "utf8")).skills).toEqual(
      ["-beta"],
    );
  });

  test("rejects an unknown skill or state", async () => {
    const bad = await post("/admin/api/skills/toggle", {
      conversationId: CONVERSATION_ID,
      scope: "conversation",
      source: "conversation",
      directory: "missing",
      state: "unload",
    });
    expect(bad.status).toBe(404);
    const invalid = await post("/admin/api/skills/toggle", {
      conversationId: CONVERSATION_ID,
      scope: "conversation",
      source: "conversation",
      directory: "beta",
      state: "invalid",
    });
    expect(invalid.status).toBe(400);
  });
});
