import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { findMcpPreset, listMcpPresets, materializeMcpPreset } from "../harness/mcp.js";
import { createOfficeAddress, createWorkspace } from "../office/index.js";
import { handleAdminRequest, InMemoryAdminTokenStore } from "../adapters/web/admin/portal.js";
import type { AdminServices } from "../adapters/web/admin/types.js";

const CONVERSATION_ID = "C-MCP";
const ADDRESS = createOfficeAddress("slack", CONVERSATION_ID);

let base: string;
let stateDir: string;
let server: Server;
let origin: string;
let token: string;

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

interface McpServerSummary {
  command?: string;
  url?: string;
  envKeys: string[];
  headerKeys: string[];
  inert?: boolean;
}

interface McpListBody {
  presets: { id: string }[];
  global: Record<string, McpServerSummary>;
  conversation: Record<string, McpServerSummary>;
}

interface McpVerifyBody {
  results: { tools?: number; error?: string }[];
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

  const adminTokenStore = new InMemoryAdminTokenStore();
  token = adminTokenStore.create({
    platform: "slack",
    platformUserId: "U1",
    conversationId: CONVERSATION_ID,
  }).token;
  const started = await startServer({
    adminTokenStore,
    workspace,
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

describe("Admin MCP preset API", () => {
  test("lists presets with the two settings scopes", async () => {
    const response = await get<McpListBody>(
      `/admin/api/mcp-servers?conversationId=${CONVERSATION_ID}`,
    );

    expect(response.status).toBe(200);
    expect(response.body.presets.map((preset) => preset.id)).toEqual(["metabase"]);
    expect(response.body.global).toEqual({});
    expect(response.body.conversation).toEqual({});
  });

  test("installs a Metabase preset with a redacted API key", async () => {
    const installed = await post("/admin/api/mcp-servers/mutate", {
      action: "install",
      scope: "global",
      presetId: "metabase",
      credentials: {
        url: "https://metabase.example.com/api/metabase-mcp",
        "x-api-key": "mb_key_123",
      },
      conversationId: CONVERSATION_ID,
    });

    expect(installed.status).toBe(200);
    expect(globalSettings().mcpServers?.metabase).toEqual({
      url: "https://metabase.example.com/api/metabase-mcp",
      headers: { "x-api-key": "mb_key_123" },
    });

    const listed = await get<McpListBody>(
      `/admin/api/mcp-servers?conversationId=${CONVERSATION_ID}`,
    );
    expect(listed.body.global.metabase).toEqual({
      url: "https://metabase.example.com",
      envKeys: [],
      headerKeys: ["x-api-key"],
      inert: true,
    });
    expect(installed.body).toEqual({ ok: true, results: [{ error: INERT }] });
    expect(JSON.stringify(listed.body.global)).not.toContain("mb_key_123");
  });

  test("rejects unknown presets and missing required credentials", async () => {
    const unknown = await post("/admin/api/mcp-servers/mutate", {
      action: "install",
      scope: "global",
      presetId: "unknown",
      credentials: {},
      conversationId: CONVERSATION_ID,
    });
    const missing = await post("/admin/api/mcp-servers/mutate", {
      action: "install",
      scope: "global",
      presetId: "metabase",
      credentials: {},
      conversationId: CONVERSATION_ID,
    });

    expect(unknown).toMatchObject({ status: 400, body: { error: "unknown MCP preset" } });
    expect(missing).toMatchObject({
      status: 400,
      body: { error: "Metabase MCP server URL is required" },
    });
    expect(globalSettings().mcpServers).toBeUndefined();
  });
});

const INERT = "inert in 2.0: shared credentials are not supported; use per-person OpenConnector";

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

describe("Admin MCP import API", () => {
  test("imports a credential-free mcpServers block, stores the normalized shape, and reports tools", async () => {
    const fake = await startFakeHttpMcpServer();
    try {
      const imported = await post<McpVerifyBody>("/admin/api/mcp-servers/mutate", {
        action: "import",
        scope: "global",
        json: JSON.stringify({ mcpServers: { browser: { type: "http", url: fake.url } } }),
        conversationId: CONVERSATION_ID,
      });

      expect(imported.status).toBe(200);
      expect(imported.body.results).toEqual([{ tools: 2 }]);
      expect(globalSettings().mcpServers?.browser).toEqual({ url: fake.url });

      const tested = await post<McpVerifyBody>("/admin/api/mcp-servers/mutate", {
        action: "test",
        scope: "global",
        name: "browser",
        conversationId: CONVERSATION_ID,
      });
      expect(tested.body.results).toEqual([{ tools: 2 }]);
    } finally {
      await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    }
  });

  test.each([
    ["a bearer header", (url: string) => ({ url, headers: { Authorization: "Bearer shared" } })],
    ["a token in the URL query", (url: string) => ({ url: `${url}?token=wrong-secret` })],
    ["a token in the URL path", (url: string) => ({ url: `${url}/ghp_canary123` })],
    ["a case-variant Headers field", (url: string) => ({ url, Headers: { "X-Key": "x" } })],
    ["a nested auth field", (url: string) => ({ url, options: { auth: { id: "x" } } })],
    ["a nested private_key", (url: string) => ({ url, options: { tls: { private_key: "x" } } })],
    ["a nested privateKey", (url: string) => ({ url, config: { privateKey: "x" } })],
  ])(
    "an import carrying %s is refused whole: nothing stored, nothing contacted",
    async (_case, entry) => {
      const fake = await startFakeHttpMcpServer();
      try {
        const imported = await post("/admin/api/mcp-servers/mutate", {
          action: "import",
          scope: "global",
          json: JSON.stringify({ mcpServers: { browser: entry(fake.url) } }),
          conversationId: CONVERSATION_ID,
        });

        expect(imported.status).toBe(400);
        expect(imported.body.error).toMatch(/shared credential/);
        expect(fake.requests()).toBe(0);
        expect(globalSettings().mcpServers).toBeUndefined();
      } finally {
        await new Promise<void>((resolve) => fake.server.close(() => resolve()));
      }
    },
  );

  test("a stored credentialed entry stays inert on test, and the server is never contacted", async () => {
    const fake = await startFakeHttpMcpServer();
    try {
      writeFileSync(
        join(stateDir, "settings.json"),
        JSON.stringify({
          ...globalSettings(),
          mcpServers: { browser: { url: fake.url, headers: { Authorization: "Bearer shared" } } },
        }),
      );
      const tested = await post<McpVerifyBody>("/admin/api/mcp-servers/mutate", {
        action: "test",
        scope: "global",
        name: "browser",
        conversationId: CONVERSATION_ID,
      });

      expect(tested.body.results).toEqual([{ error: INERT }]);
      expect(fake.requests()).toBe(0);
    } finally {
      await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    }
  });

  test("the listing shows only the command name and the URL origin, never a stored secret", async () => {
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({
        ...globalSettings(),
        mcpServers: {
          local: { command: "/usr/local/bin/mcp-server", args: ["--token", "canary-argv"] },
          remote: {
            url: "https://canary-user:canary-pass@mcp.example.com/canary-path/mcp?key=canary-query#canary-hash",
          },
        },
      }),
    );

    const listed = await get<McpListBody>(
      `/admin/api/mcp-servers?conversationId=${CONVERSATION_ID}`,
    );

    expect(JSON.stringify(listed.body)).not.toMatch(/canary/);
    expect(listed.body.global.local).toMatchObject({ command: "mcp-server", inert: true });
    expect(listed.body.global.local).not.toHaveProperty("args");
    expect(listed.body.global.remote).toMatchObject({
      url: "https://mcp.example.com",
      inert: true,
    });
  });

  test("rejects legacy 'set' payloads and malformed JSON with a clear error", async () => {
    const malformed = await post("/admin/api/mcp-servers/mutate", {
      action: "import",
      scope: "global",
      json: "{ not json",
      conversationId: CONVERSATION_ID,
    });
    const legacy = await post("/admin/api/mcp-servers/mutate", {
      action: "set",
      scope: "global",
      name: "s",
      server: { url: "https://s.test/mcp" },
      conversationId: CONVERSATION_ID,
    });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toMatch(/not valid JSON/);
    expect(legacy.status).toBe(400);
    expect(globalSettings().mcpServers).toBeUndefined();
  });
});
