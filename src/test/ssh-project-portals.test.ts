import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";
import { handleAdminRequest, InMemoryAdminTokenStore } from "../adapters/web/admin/portal.js";
import type { AdminServices } from "../adapters/web/admin/types.js";
import {
  handleSessionViewRequest,
  InMemorySessionViewTokenStore,
} from "../adapters/web/session-view/portal.js";
import type { SessionViewInteractiveOptions } from "../adapters/web/session-view/types.js";
import { sessionViewScript } from "../adapters/web/session-view/client-assets.js";
import type { OfficeAddress } from "../office/types.js";

const dm = { platform: "slack", conversationId: "D1", platformUserId: "U1" } as const;
function project({ platform, conversationId }: OfficeAddress) {
  return platform === dm.platform && conversationId === dm.conversationId;
}
async function request(
  handle: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>,
  path: string,
  body?: object,
) {
  const req = new IncomingMessage(new Socket());
  req.method = body ? "POST" : "GET";
  if (body) req.push(Buffer.from(JSON.stringify(body)));
  req.push(null);
  const res = new ServerResponse(req);
  const end = vi.spyOn(res, "end");
  expect(await handle(req, res, new URL(path, "http://localhost"))).toBe(true);
  return { status: res.statusCode, text: String(end.mock.calls[0]?.[0]) };
}
function session() {
  const tokens = new InMemorySessionViewTokenStore(
    () => "test-link",
    () => () => ({
      current: async () => true,
      captured: "instance",
      admitted: async () => false,
      inspectSession: async () => [{ kind: "user", text: "visible transcript" }],
    }),
  );
  const { token, sessionKey } = tokens.create({ ...dm, origin: {}, sessionKey: "D1:123.1" });
  const interactive: SessionViewInteractiveOptions = {
    project,
    handler: {
      isRunning: () => false,
      getRunningSessions: () => [],
      handleEvent: vi.fn(),
      handleStop: vi.fn(),
      forceStop: vi.fn(),
    },
    runEvents: { subscribe: vi.fn() },
    botsByPlatform: {},
    interruptedViewer: vi.fn(),
  };
  const handle = (req: IncomingMessage, res: ServerResponse, url: URL) =>
    handleSessionViewRequest(req, res, url, tokens, interactive);
  return { token, sessionKey, interactive, handle };
}

test("SSH project thread shows its live transcript without a composer", async () => {
  const { token, sessionKey, handle, interactive } = session();
  const url = "/session?token=" + token;
  const page = await request(handle, url);
  expect(page.status).toBe(200);
  expect(page.text).toContain("visible transcript");
  expect(page.text).not.toContain("<textarea");
  expect(page.text).toContain("read-only");
  const stream = /data-session-stream="([^"]+)"/.exec(page.text)?.[1]?.replaceAll("&amp;", "&");
  const urls: string[] = [];
  runInNewContext(sessionViewScript, {
    document: Object.assign(new EventTarget(), {
      body: { dataset: { sessionStream: stream } },
      querySelector: () => null,
    }),
    window: new EventTarget(),
    EventSource: function (value: string) {
      urls.push(value);
    },
  });
  expect(urls).toEqual([
    `/session/stream?token=${token}&session=${encodeURIComponent(sessionKey)}`,
  ]);
  interactive.project = () => false;
  expect((await request(handle, url)).text).toContain("<textarea");
});

test("SSH project session POST checks link scope then refuses before claiming a submission", async () => {
  const { token, sessionKey, handle, interactive } = session();
  const input = { token, sessionKey, submissionId: "1".repeat(32), text: "run this" };
  expect((await request(handle, "/session/message", { ...input, sessionKey: "D2" })).status).toBe(
    400,
  );
  const refusal = await request(handle, "/session/message", input);
  expect(refusal.status).toBe(403);
  expect(refusal.text).toContain("read-only");
  expect(interactive.interruptedViewer).not.toHaveBeenCalled();
});

function admin() {
  const adminTokenStore = new InMemoryAdminTokenStore(() => "test-link");
  const { token } = adminTokenStore.create(dm);
  const services: AdminServices = {
    adminTokenStore,
    project,
    withAdminOffice: vi.fn(() => {
      throw Error("Unexpected workspace access");
    }),
    mutateSkill: vi.fn(),
    describeSkills: vi.fn(),
    readOffice: () => ({ patterns: [], provider: "test", model: "original" }),
    officeSettings: {
      model: vi.fn(() => ({ ok: true as const, runtimeSwitched: true })),
      skill: vi.fn(),
      replyMode: vi.fn(),
    },
  };
  const handle = (req: IncomingMessage, res: ServerResponse, url: URL) =>
    handleAdminRequest(req, res, url, services);
  return { token, services, handle };
}

test("SSH project Admin shows settings and session links without host workspace or skill controls", async () => {
  const { token, services, handle } = admin();
  const url = "/admin?token=" + token;
  const page = await request(handle, url);
  expect(page.text).toContain('data-pane="settings"');
  expect(page.text).toContain('data-pane="session"');
  expect(page.text).not.toMatch(/data-pane="(skills|workspace)"|<dialog id="skill-dialog"/);
  const body = { token, provider: "test", model: "other" };
  expect((await request(handle, "/admin/api/conversations/model", body)).status).toBe(200);
  expect(services.officeSettings.model).toHaveBeenCalledWith(token, "test", "other", undefined);
  services.project = () => false;
  expect((await request(handle, url)).text).toContain('data-pane="skills"');
});

test("SSH project Admin refuses workspace and skill APIs before touching the managed office", async () => {
  const { token, services, handle } = admin();
  for (const path of ["workspace/tree", "workspace/file", "skills", "skills/file"]) {
    const response = await request(handle, `/admin/api/${path}?token=${token}`);
    expect(response.status).toBe(403);
    expect(response.text).toContain("SSH project");
  }
  for (const path of ["skills/mutate", "skills/toggle"]) {
    const response = await request(handle, `/admin/api/${path}`, {
      token,
      action: "delete",
      directory: "demo",
      source: "conversation",
      state: "load",
      scope: "conversation",
    });
    expect(response.status).toBe(403);
    expect(response.text).toContain("SSH project");
  }
  expect(services.withAdminOffice).not.toHaveBeenCalled();
  expect(services.mutateSkill).not.toHaveBeenCalled();
  expect(services.officeSettings.skill).not.toHaveBeenCalled();
});
