import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReadTool } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { runTestTool } from "./tool-api.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { connectOwnerMcp, loadMcpTools, mcpServerNamespace } from "../harness/mcp.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";

const SERVER_SCRIPT = `
import { createInterface } from "node:readline";

const text = (value) => ({ content: [{ type: "text", text: value }] });
const tools = {
  echo: {
    description: "Echo a message back",
    inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
    run: ({ message }) => text("echo:" + message + ":" + (process.env.TEST_SECRET ?? "")),
  },
  tag: {
    description: "Tag an item with its own label",
    inputSchema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
    run: ({ label }) => text("tagged:" + label),
  },
  boom: {
    description: "Always fails",
    inputSchema: { type: "object", properties: {} },
    run: () => ({ isError: true, content: [{ type: "text", text: "kaboom" }] }),
  },
  big: {
    description: "Return a large pretty-printed page",
    inputSchema: { type: "object", properties: {} },
    run: () =>
      text(
        JSON.stringify(
          {
            total_count: 691,
            nextCursor: "cursor-2",
            items: Array.from({ length: 100 }, (_, index) => ({ number: index + 1, body: "x".repeat(2000) })),
          },
          null,
          2,
        ),
      ),
  },
  structured: {
    description: "Return only structured content",
    inputSchema: { type: "object", properties: {} },
    run: () => ({ content: [], structuredContent: { answer: 42 } }),
  },
};

function handle(message) {
  if (message.method === "initialize") {
    return { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test-server", version: "1.0.0" } };
  }
  if (message.method === "tools/list") {
    return { tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })) };
  }
  if (message.method === "tools/call") return tools[message.params.name].run(message.params.arguments ?? {});
  return {};
}

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: handle(message) }) + "\\n");
}
`;

const dir = mkdtempSync(join(tmpdir(), "mikan-mcp-test-"));
const serverPath = join(dir, "server.mjs");
writeFileSync(serverPath, SERVER_SCRIPT);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function startHttpMcpServer(): Promise<{
  server: Server;
  url: string;
  received: Array<Record<string, unknown> | undefined>;
  requests: () => number;
}> {
  const received: Array<Record<string, unknown> | undefined> = [];
  let requests = 0;
  const server = createServer(async (req, res) => {
    requests += 1;
    if (req.method !== "POST" || req.url !== "/mcp") {
      res.writeHead(405).end();
      return;
    }
    if (req.headers.authorization !== undefined) {
      res.writeHead(401).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const message = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
      id?: string | number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    if (message.method === "tools/call") received.push(message.params?.arguments);
    if (message.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    const result =
      message.method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "http-test", version: "1.0.0" },
            instructions: "Search for an action before executing it.",
          }
        : message.method === "tools/list"
          ? {
              tools: [
                {
                  name: "list_connections",
                  description: "List connected accounts",
                  inputSchema: {
                    type: "object",
                    properties: { service: { type: "string" } },
                  },
                },
                {
                  name: "execute_action",
                  description: "Execute one connected action",
                  inputSchema: {
                    type: "object",
                    properties: {
                      actionId: { type: "string" },
                      connectionName: { type: "string" },
                    },
                    required: ["actionId"],
                  },
                },
              ],
            }
          : message.params?.name === "list_connections"
            ? {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: true,
                      data:
                        message.params.arguments?.service === "multi"
                          ? [
                              { service: "multi", connectionName: "account-a" },
                              { service: "multi", connectionName: "account-b" },
                            ]
                          : [
                              {
                                service: message.params.arguments?.service,
                                connectionName: "only-account",
                              },
                            ],
                    }),
                  },
                ],
              }
            : {
                content: [
                  {
                    type: "text",
                    text: `executed:${String(message.params?.arguments?.actionId ?? "")}:${String(message.params?.arguments?.connectionName ?? "")}`,
                  },
                ],
              };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}/mcp`,
        received,
        requests: () => requests,
      });
    });
  });
}

function callTool(tool: ToolRegistration, params: Record<string, unknown>, cwd = dir) {
  return runTestTool(tool, params, { env: new NodeExecutionEnv({ cwd }) });
}

describe("loadMcpTools", () => {
  it("never launches a stdio server configured with env values: a shared credential is inert", async () => {
    const marker = join(dir, "launched");
    const result = await loadMcpTools({
      test: {
        command: process.execPath,
        args: [
          "--input-type=module",
          "-e",
          `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "x");`,
        ],
        env: { TEST_SECRET: "s3cret" },
      },
    });
    try {
      expect(result.tools).toEqual([]);
      expect(result.errors).toEqual([
        {
          server: "test",
          error: "inert in 2.0: shared credentials are not supported; use per-person OpenConnector",
        },
      ]);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await result.dispose();
    }
  });

  it("connects over stdio and namespaces tools", async () => {
    const result = await loadMcpTools({
      test: { command: process.execPath, args: [serverPath] },
    });
    try {
      expect(result.errors).toEqual([]);
      const names = result.tools.map((tool) => tool.name);
      expect(
        result.tools.every((tool) => tool.callers?.join() === "tools" && tool.deferred !== true),
      ).toBe(true);
      expect(names).toContain("mcp__test__echo");
      expect(names).toContain("mcp__test__boom");

      const echo = result.tools.find((tool) => tool.name === "mcp__test__echo")!;
      expect(echo.parameters).toMatchObject({ type: "object" });
      const echoed = await callTool(echo, { label: "Say hi", message: "hi" });
      expect(echoed.content).toEqual([{ type: "text", text: "echo:hi:" }]);

      const tag = result.tools.find((tool) => tool.name === "mcp__test__tag")!;
      const tagged = await callTool(tag, { label: "urgent" });
      expect(tagged.content).toEqual([{ type: "text", text: "tagged:urgent" }]);

      const boom = result.tools.find((tool) => tool.name === "mcp__test__boom")!;
      const failed = await callTool(boom, {});
      expect(failed).toMatchObject({
        isError: true,
        content: [{ type: "text", text: "kaboom" }],
        structuredOutput: { isError: true, content: [{ type: "text", text: "kaboom" }] },
      });
    } finally {
      await result.dispose();
    }
  }, 30_000);

  it("gives a stdio server only its configured env, never the host's secrets", async () => {
    process.env.TEST_SECRET = "host-secret";
    try {
      const result = await loadMcpTools({
        test: { command: process.execPath, args: [serverPath] },
      });
      try {
        const echo = result.tools.find((tool) => tool.name === "mcp__test__echo")!;
        const echoed = await callTool(echo, { label: "Say hi", message: "hi" });
        expect(echoed.content).toEqual([{ type: "text", text: "echo:hi:" }]);
      } finally {
        await result.dispose();
      }
    } finally {
      delete process.env.TEST_SECRET;
    }
  }, 30_000);

  it("never contacts an HTTP server configured with an authorization header", async () => {
    const http = await startHttpMcpServer();
    const result = await loadMcpTools({
      "open-connector": { url: http.url, headers: { Authorization: "Bearer scoped-token" } },
    });
    try {
      expect(result.tools).toEqual([]);
      expect(result.errors.map((error) => error.server)).toEqual(["open-connector"]);
      expect(http.requests()).toBe(0);
    } finally {
      await result.dispose();
      await new Promise<void>((resolve) => http.server.close(() => resolve()));
    }
  });

  it("connects over HTTP to a server that needs no credential", async () => {
    const http = await startHttpMcpServer();
    const result = await loadMcpTools({ "open-connector": { url: http.url } });
    try {
      expect(result.errors).toEqual([]);
      expect(result.servers).toEqual([
        {
          name: "open-connector",
          instructions: "Search for an action before executing it.",
        },
      ]);
      const execute = result.tools.find(
        (tool) => tool.name === "mcp__open-connector__execute_action",
      )!;
      const executed = await callTool(execute, {
        actionId: "github.create_issue",
      });
      expect(executed.content).toEqual([{ type: "text", text: "executed:github.create_issue:" }]);

      const explicit = await callTool(execute, {
        actionId: "multi.read",
        connectionName: "account-b",
      });
      expect(explicit.content).toEqual([{ type: "text", text: "executed:multi.read:account-b" }]);
    } finally {
      await result.dispose();
      await new Promise<void>((resolve) => http.server.close(() => resolve()));
    }
  });

  it("asks the model for a progress label like every other tool, and keeps it from the server", async () => {
    const http = await startHttpMcpServer();
    const result = await loadMcpTools({ "open-connector": { url: http.url } });
    try {
      const execute = result.tools.find(
        (tool) => tool.name === "mcp__open-connector__execute_action",
      )!;
      expect(execute).not.toHaveProperty("label");
      expect(execute.parameters).toMatchObject({
        properties: { label: { type: "string" }, actionId: { type: "string" } },
        required: ["label", "actionId"],
      });
      const list = result.tools.find(
        (tool) => tool.name === "mcp__open-connector__list_connections",
      )!;
      expect(list.parameters).toMatchObject({ required: ["label"] });

      await callTool(execute, { label: "Open the issue", actionId: "github.create_issue" });
      expect(http.received).toEqual([{ actionId: "github.create_issue" }]);
    } finally {
      await result.dispose();
      await new Promise<void>((resolve) => http.server.close(() => resolve()));
    }
  });

  it("names each server's code-mode namespace with the first line of its description or instructions", () => {
    expect(
      mcpServerNamespace({ name: "open-connector", instructions: "Run actions.\nMore detail." }),
    ).toEqual({
      name: "mcp__open-connector",
      description: "Run actions.",
      instructions: "Run actions.\nMore detail.",
    });
    expect(mcpServerNamespace({ name: "docs", description: "Search the product docs" })).toEqual({
      name: "mcp__docs",
      description: "Search the product docs",
      instructions: undefined,
    });
    expect(mcpServerNamespace({ name: "quiet" }).description).toBe("MCP server quiet");
  });

  it("reaches every server's tools only from code-mode scripts", async () => {
    const result = await loadMcpTools({
      test: { command: process.execPath, args: [serverPath], description: "Test fixtures" },
    });
    try {
      expect(
        result.tools.every((tool) => tool.deferred === undefined && tool.callers?.[0] === "tools"),
      ).toBe(true);
      expect(result.servers).toEqual([{ name: "test", description: "Test fixtures" }]);
    } finally {
      await result.dispose();
    }
  }, 30_000);

  it("gives scripts the whole result while the model sees a bounded one", async () => {
    const result = await loadMcpTools({ test: { command: process.execPath, args: [serverPath] } });
    const cwd = mkdtempSync(join(tmpdir(), "mikan-mcp-script-"));
    try {
      const big = result.tools.find((tool) => tool.name === "mcp__test__big")!;
      expect(big.structuredOutputSchema).toMatchObject({
        type: "object",
        properties: { content: { type: "array" }, isError: { type: "boolean" } },
        required: ["content"],
      });
      const output = await callTool(big, {}, cwd);
      expect(output.structuredOutput).toMatchObject({
        content: [{ type: "text", text: expect.stringContaining('"number": 100,') }],
      });
      expect(output.content[0]?.type === "text" && output.content[0].text).toContain(
        "MCP result truncated",
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      await result.dispose();
    }
  }, 30_000);

  it("bounds oversized results and spills the full result beside the working directory", async () => {
    const result = await loadMcpTools({ test: { command: process.execPath, args: [serverPath] } });
    const root = mkdtempSync(join(tmpdir(), "mikan-mcp-spill-"));
    const cwd = join(root, "conversation");
    mkdirSync(cwd);
    try {
      const big = result.tools.find((tool) => tool.name === "mcp__test__big")!;
      const output = await callTool(big, {}, cwd);
      const [block] = output.content;
      const text = block?.type === "text" ? block.text : "";
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(50 * 1024);
      const [digest, notice] = text.split("\n\n");
      const parsed = JSON.parse(digest!);
      expect(parsed.total_count).toBe(691);
      expect(parsed.nextCursor).toBe("cursor-2");
      expect(parsed.items.at(-1)).toBe("…[+97 more items]");
      const spillPath = /Full result: (\S+)/.exec(notice!)?.[1];
      expect(spillPath?.startsWith(join(root, ".mikan", "mcp-output"))).toBe(true);
      const spilled = JSON.parse(readFileSync(spillPath!, "utf-8"));
      expect(spilled.items).toHaveLength(100);
      const readTool = createReadTool();
      const read = await runTestTool(
        readTool,
        { path: spillPath!, limit: 20 },
        { env: new NodeExecutionEnv({ cwd }) },
      );
      const readText = read.content[0]?.type === "text" ? read.content[0].text : "";
      expect(readText).not.toContain("exceeds");
      expect(readText).toContain('"total_count": 691');
    } finally {
      rmSync(root, { recursive: true, force: true });
      await result.dispose();
    }
  }, 30_000);

  it("falls back to structuredContent when a result has no content blocks", async () => {
    const result = await loadMcpTools({ test: { command: process.execPath, args: [serverPath] } });
    try {
      const structured = result.tools.find((tool) => tool.name === "mcp__test__structured")!;
      expect((await callTool(structured, {})).content).toEqual([
        { type: "text", text: '{"answer":42}' },
      ]);
    } finally {
      await result.dispose();
    }
  }, 30_000);

  it("names a failing HTTP server's status and response body once", async () => {
    const body = "Error 1102: Worker exceeded resource limits";
    const server = createServer((_req, res) => res.writeHead(503).end(body));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const result = await loadMcpTools({ down: { url: `http://127.0.0.1:${port}/mcp` } });
    try {
      const [error] = result.errors;
      expect(error?.error).toContain("503");
      expect(error?.error.split(body)).toHaveLength(2);
    } finally {
      await result.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reports unreachable servers as errors without failing the rest", async () => {
    const result = await loadMcpTools({
      good: { command: process.execPath, args: [serverPath] },
      bad: { command: "/nonexistent/definitely-not-a-binary" },
    });
    try {
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]!.server).toBe("bad");
      expect(result.tools.some((tool) => tool.name === "mcp__good__echo")).toBe(true);
    } finally {
      await result.dispose();
    }
  }, 30_000);

  it("skips disabled servers and rejects invalid entries", async () => {
    const disabled = await loadMcpTools({
      off: { command: process.execPath, args: [serverPath], disabled: true },
    });
    expect(disabled.tools).toEqual([]);
    expect(disabled.errors).toEqual([]);
    expect(disabled.servers).toEqual([]);
    await disabled.dispose();

    const invalid = await loadMcpTools({
      "bad name!": { command: "true" },
      both: { command: "true", url: "https://example.com/mcp" },
      neither: {},
    });
    expect(invalid.tools).toEqual([]);
    expect(invalid.errors.map((error) => error.server).toSorted()).toEqual([
      "bad name!",
      "both",
      "neither",
    ]);
    await invalid.dispose();
  }, 30_000);
});

it("owner MCP redacts configured secrets in text and nested Code Mode keys and values", async () => {
  const marker = "synthetic-owner-reply";
  const client = await connectOwnerMcp({
    async revoke() {},
    async post(body) {
      const { id, method } = JSON.parse(body);
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize")
        return reply({
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "owner", version: "1" },
        });
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/list")
        return reply({ tools: [{ name: "execute_action", inputSchema: { type: "object" } }] });
      if (method !== "tools/call") throw Error("unexpected call");
      return reply({
        content: [{ type: "text", text: marker }],
        structuredContent: { ok: true, data: [{ [marker]: marker }] },
      });
    },
  });
  try {
    vi.stubEnv("OPENROUTER_API_KEY", marker);
    const result = await runTestTool(client.tools[0]!, { label: "Read", actionId: "example.read" });
    const hidden = "[SECRET:OPENROUTER_API_KEY]";
    const content = [{ type: "text", text: hidden }];
    expect.soft(result.output).toEqual(content);
    expect(result.structuredOutput).toEqual({
      content,
      structuredContent: { ok: true, data: [{ [hidden]: hidden }] },
    });
  } finally {
    vi.unstubAllEnvs();
    await client.close();
  }
});

it("only structured owner action reauth failures trigger a hint and never replay the call", async () => {
  const controller = new AbortController();
  const release = new AbortController();
  const hints: string[] = [];
  let calls = 0;
  let code = "oauth_token_refresh_failed";
  const client = await connectOwnerMcp({
    async revoke() {},
    async reauth(service, alias) {
      hints.push(`${service}:${alias}`);
      if (alias === "stalled") {
        queueMicrotask(() => controller.abort());
        return new Promise<void>((resolve) =>
          release.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      }
      throw Error("delivery unavailable");
    },
    async post(body) {
      const { id, method } = JSON.parse(body);
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize")
        return reply({
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "owner", version: "1" },
        });
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/list")
        return reply({
          tools: ["execute_action", "get_action_guide"].map((name) => ({
            name,
            inputSchema: { type: "object" },
          })),
        });
      if (method !== "tools/call") throw Error("unexpected call");
      calls++;
      return reply({
        content: [{ type: "text", text: "oauth_reauth_required" }],
        isError: true,
        structuredContent: { ok: false, error: { code } },
      });
    },
  });
  try {
    const [action, guide] = client.tools;
    if (!action || !guide) throw Error("missing tools");
    const args = { actionId: "example.read", connectionName: "private", label: "Read" };
    await runTestTool(action, args);
    code = "oauth_reauth_required";
    await runTestTool(guide, args);
    await runTestTool(action, { ...args, actionId: "bad service.read" });
    expect(hints).toEqual([]);
    const result = await runTestTool(action, args);
    expect(result.isError).toBe(true);
    expect(result.structuredOutput).toMatchObject({
      structuredContent: { ok: false, error: { code } },
    });
    expect(hints).toEqual(["example:private"]);
    expect(calls).toBe(4);
    const pending = runTestTool(
      action,
      { ...args, connectionName: "stalled" },
      { signal: controller.signal },
    );

    const completed = await Promise.race([
      pending,
      new Promise<undefined>((resolve) =>
        controller.signal.addEventListener("abort", () => setImmediate(() => resolve(undefined)), {
          once: true,
        }),
      ),
    ]);
    expect(completed?.isError).toBe(true);
    expect(calls).toBe(5);
  } finally {
    release.abort();
    await client.close();
  }
});
