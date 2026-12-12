import { issueTestLink } from "./fixtures/host-links.js";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { findMcpPreset, listMcpPresets, materializeMcpPreset } from "../harness/mcp.js";
import { createOfficeAddress } from "../office/index.js";
import { handleAdminRequest, InMemoryAdminTokenStore } from "../adapters/web/admin/portal.js";
import type { AdminServices } from "../adapters/web/admin/types.js";
import { createWorkspace } from "./workspace-fixture.js";

const CONVERSATION_ID = "C-MCP";
const ADDRESS = createOfficeAddress("slack", CONVERSATION_ID);

let base: string;
let stateDir: string;
let server: Server;
let origin: string;
let token: string;

import { mutateOfficeSkill } from "../infrastructure/skill-tree.js";
import { withWorkspaceBrowser } from "../infrastructure/workspace-browser.js";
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

interface McpServerSetting {
  url?: string;
  headers?: Record<string, string>;
}

interface GlobalSettingsFile {
  mcpServers?: Record<string, McpServerSetting>;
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

function globalSettings(): GlobalSettingsFile {
  return JSON.parse(readFileSync(join(stateDir, "settings.json"), "utf-8"));
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "mikan-admin-mcp-"));
  stateDir = join(base, "state");
  const workspaceDir = join(base, "workspace");
  mkdirSync(stateDir, { recursive: true });
  const workspace = createWorkspace({ root: workspaceDir, stateDir });
  workspace.office(ADDRESS).ensure();
  writeFileSync(
    join(stateDir, "settings.json"),
    JSON.stringify({
      llm: { provider: "anthropic", model: "claude-sonnet-4-6", thinkingLevel: "off" },
    }),
  );

  const adminTokenStore = new InMemoryAdminTokenStore(issueTestLink);
  token = adminTokenStore.create({
    platform: "slack",
    platformUserId: "U1",
    conversationId: CONVERSATION_ID,
  }).token;
  const started = await startServer({
    ...portalOfficeAccess(
      workspace,
      (bearer) => adminTokenStore.peek(bearer),
      mutateOfficeSkill,
      withWorkspaceBrowser,
      {
        registeredModel: () => false,
      },
    ),
    adminTokenStore,
    describeSkills: describeSkillDocuments,
  });
  server = started.server;
  origin = started.origin;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(base, { recursive: true, force: true });
});

describe("MCP preset catalog", () => {
  test("contains reviewed, pinned recipes", () => {
    const presets = listMcpPresets();

    expect(presets.map((preset) => preset.id)).toEqual(["metabase"]);
    for (const preset of presets) {
      expect(JSON.stringify(preset.server)).not.toContain("@latest");
      expect(preset.sourceUrl).toMatch(/^https:\/\/github\.com\//);
    }
  });

  test("materializes a remote URL and API key", () => {
    const preset = findMcpPreset("metabase")!;

    expect(
      materializeMcpPreset(preset, {
        url: "https://metabase.example.com/api/metabase-mcp",
        "x-api-key": "mb_key_123",
      }),
    ).toEqual({
      url: "https://metabase.example.com/api/metabase-mcp",
      headers: { "x-api-key": "mb_key_123" },
    });
  });

  test("rejects missing credentials and invalid remote URLs", () => {
    expect(() => materializeMcpPreset(findMcpPreset("metabase")!, {})).toThrow(
      "Metabase MCP server URL is required",
    );
    expect(() =>
      materializeMcpPreset(findMcpPreset("metabase")!, {
        url: "metabase.example.com/api/metabase-mcp",
        "x-api-key": "mb_key_123",
      }),
    ).toThrow("Metabase MCP server URL must be a valid HTTP URL");
  });
});

function startFakeHttpMcpServer(): Promise<{
  server: Server;
  url: string;
  requests: () => number;
}> {
  let requests = 0;
  const instance = createServer(async (req, res) => {
    requests += 1;
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const message = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
      id?: string | number;
      method?: string;
    };
    if (req.headers.authorization !== undefined) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32000, message: "No API token provided" },
        }),
      );
      return;
    }
    if (message.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    const result =
      message.method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "fake", version: "1.0.0" },
          }
        : {
            tools: [
              { name: "one", inputSchema: { type: "object" } },
              { name: "two", inputSchema: { type: "object" } },
            ],
          };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  return new Promise((resolve) => {
    instance.listen(0, "127.0.0.1", () => {
      const address = instance.address() as AddressInfo;
      resolve({
        server: instance,
        url: `http://127.0.0.1:${address.port}/mcp`,
        requests: () => requests,
      });
    });
  });
}

describe("DM portal MCP isolation", () => {
  test.each(["conversation", "global"])(
    "cannot list, add, test or reconnect a %s server",
    async (scope) => {
      const fake = await startFakeHttpMcpServer();
      try {
        const saved = { ...globalSettings(), mcpServers: { existing: { url: fake.url } } };
        writeFileSync(join(stateDir, "settings.json"), JSON.stringify(saved));
        const payload = {
          scope,
          conversationId: CONVERSATION_ID,
          name: "existing",
          json: JSON.stringify({ mcpServers: { added: { url: fake.url } } }),
        };
        const results = await Promise.all([
          get("/admin/api/mcp-servers"),
          ...["import", "test", "toggle"].map((action) =>
            post("/admin/api/mcp-servers/mutate", { ...payload, action }),
          ),
        ]);
        expect(results.map((result) => result.status)).toEqual([404, 404, 404, 404]);
        expect(fake.requests()).toBe(0);
        expect(globalSettings()).toEqual(saved);
      } finally {
        await new Promise<void>((resolve) => fake.server.close(() => resolve()));
      }
    },
  );
});
