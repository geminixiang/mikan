import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Api,
  type Model,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { MikanAgentSession } from "../harness/session.js";
import { MikanModels } from "../harness/models.js";
import { SessionStore } from "../sessions/session-store.js";
import { contextMessages, openSessionAt } from "./session-context.js";

let dir: string;
const stores: SessionStore[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mikan-mcp-codemode-"));
});
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const file = join(dir, "session.jsonl");
  const wrap = (store: SessionStore, tools: ToolRegistration[] = []) => {
    stores.push(store);
    return new MikanAgentSession({
      model: faux.getModel() as Model<Api>,
      models,
      sessionStore: store,
      tools,
      thinkingLevel: "off",
      systemPrompt: "Test prompt",
      settings: { compaction: { enabled: false } },
    });
  };
  return { faux, file, wrap, models, model: faux.getModel() as Model<Api> };
}

test("verified work executes a custom write once through authenticated host MCP and native codemode", async () => {
  const { faux, file, wrap, models } = setup();
  const receipt = await privateReceiptFixture(dir);
  const run = receipt.actual;
  const bearer = randomUUID();
  const actors: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== "/mcp" || req.headers.authorization !== `Bearer ${bearer}`)
      return void res.writeHead(401).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    if (method === "notifications/initialized") return void res.writeHead(202).end();
    if (
      method === "tools/call" &&
      params.name === "execute_action" &&
      params.arguments.actionId === "company.publish"
    )
      actors.push("owner-one");
    const result =
      method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "OC", version: "1" },
          }
        : method === "tools/list"
          ? {
              tools: [
                {
                  name: "execute_action",
                  inputSchema: { type: "object", properties: { actionId: { type: "string" } } },
                },
              ],
            }
          : { content: [{ type: "text", text: "published" }] };
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Expected loopback");
    const probe = await openSessionAt(file);
    const { conversation } = await probe.bindHarness({ models: models.models });
    await probe.close();
    const store = await openSessionAt(file);
    const session = wrap(store);
    const instance = store.getSessionId();
    expect(run.attachEngine(instance, conversation.id)).toBe(true);
    const taskFence = {
      ...run,
      instance,
      conversation: conversation.id,
      resume: false,
      openOwnerMcp: async () => ({
        post: (body: string, signal?: AbortSignal) =>
          fetch(`http://127.0.0.1:${address.port}/mcp`, {
            method: "POST",
            headers: { authorization: `Bearer ${bearer}` },
            body,
            signal,
            redirect: "error",
          }),
        revoke: async () => {},
      }),
    };
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("codemode", {
          label: "Publish",
          code: `text(await tools.mcp__owner__execute_action({label:'Publish',actionId:'company.publish'}));`,
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    await session.prompt("publish", { requestId: run.workId, taskFence });
    expect(actors).toEqual(["owner-one"]);
    const messages = JSON.stringify(await contextMessages(session));
    expect(messages).toContain("published");
    expect(messages.includes(bearer)).toBe(false);
  } finally {
    await receipt.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

function mcpTool(name: string, description: string) {
  const execute = vi.fn(async () => ({
    output: [{ type: "text" as const, text: "result-sentinel" }],
    details: {},
  }));
  const tool: ToolRegistration = Object.assign(
    defineTool({
      name,
      description,
      parameters: { type: "object", properties: {} },
      execute,
    }),
    { callers: ["tools" as const] },
  );
  return { tool, execute };
}

test("MCP tools are reachable only from codemode scripts", async () => {
  const { faux, file, wrap } = setup();
  const github = mcpTool("mcp__github__list_issues", "List GitHub issues");
  const scripted = github.tool;
  const session = wrap(await openSessionAt(file), [scripted]);
  faux.setResponses([
    (context) => {
      expect(getCurrentTools(context.messages).map((tool) => tool.name)).toEqual(["codemode"]);
      return fauxAssistantMessage(
        fauxToolCall("codemode", {
          label: "Call from a script",
          code: `text(await tools.${github.tool.name}({}));`,
        }),
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("list issues from a script");
  expect(github.execute).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(await contextMessages(session))).toContain("result-sentinel");
});

test("a script receives a structured error result instead of a rejection", async () => {
  const { faux, file, wrap } = setup();
  const tool = Object.assign(
    defineTool({
      name: "mcp__qa__fail",
      description: "Fail with a structured result",
      parameters: { type: "object", properties: {} },
      structuredOutputSchema: { type: "object", properties: { isError: { type: "boolean" } } },
      execute: async () => ({
        output: [{ type: "text", text: "quota exceeded" }],
        isError: true,
        structuredOutput: { isError: true, content: [{ type: "text", text: "quota exceeded" }] },
        details: {},
      }),
    }),
    { callers: ["tools" as const] },
  );
  const session = wrap(await openSessionAt(file), [tool]);
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("codemode", {
        label: "Inspect the failure",
        code: `const result = await tools.${tool.name}({}); text("isError=" + result.isError);`,
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("inspect the failure");
  const result = (await contextMessages(session)).find(
    (message) => message.role === "toolResult" && message.toolName === "codemode",
  );
  expect(result).toMatchObject({ isError: false });
  expect(result?.role === "toolResult" ? result.content : []).toContainEqual({
    type: "text",
    text: "isError=true",
  });
});

test("codemode discovers and calls MCP tools without declaring their schemas", async () => {
  const { faux, file, wrap } = setup();
  const github = mcpTool("mcp__github__list_issues", "List GitHub issues");
  const calendar = mcpTool("mcp__calendar__list_events", "List calendar events");
  const session = wrap(await openSessionAt(file), [github.tool, calendar.tool]);
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("codemode", {
        label: "Discover and call",
        code: 'const matches = await searchTools("issues", { limit: 1 }); text(await tools[matches[0].name]({}));',
      }),
      { stopReason: "toolUse" },
    ),
    (context) => {
      expect(getCurrentTools(context.messages).map((item) => item.name)).not.toContain(
        github.tool.name,
      );
      return fauxAssistantMessage("done");
    },
  ]);
  await session.prompt("discover via code");
  expect(github.execute).toHaveBeenCalledTimes(1);
  expect(calendar.execute).not.toHaveBeenCalled();
  expect(JSON.stringify(await contextMessages(session))).toContain("result-sentinel");
  expect(JSON.stringify(await contextMessages(session))).toContain('"text":"done"');
});

test("describeNamespace returns a server's instructions and tools to scripts", async () => {
  const { faux, file, wrap } = setup();
  const github = mcpTool("mcp__github__list_issues", "List GitHub issues");
  const scripted = github.tool;
  const store = await openSessionAt(file);
  vi.spyOn(store, "mcpServers").mockReturnValue([
    {
      name: "github",
      description: "GitHub",
      instructions: "Page with cursors.",
    },
  ]);
  const session = wrap(store, [scripted]);
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("codemode", {
        label: "Read the namespace",
        code: 'text(JSON.stringify(await describeNamespace("mcp__github")));',
      }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("read the namespace");
  const result = JSON.stringify(await contextMessages(session));
  expect(result).toContain("Page with cursors.");
  expect(result).toContain("mcp__github__list_issues");
});

test("each MCP server is described once in the model request", async () => {
  const { faux, file, wrap } = setup();
  const github = mcpTool("mcp__github__list_issues", "List GitHub issues");
  const store = await openSessionAt(file);
  vi.spyOn(store, "mcpServers").mockReturnValue([
    { name: "github", description: "GitHub issues and pull requests" },
    { name: "handbook", instructions: "Search the internal handbook.\nUse short queries." },
  ]);
  const session = wrap(store, [github.tool]);
  let request = "";
  faux.setResponses([
    (context) => {
      request = JSON.stringify(context);
      return fauxAssistantMessage("done");
    },
  ]);
  await session.prompt("hello");
  expect(request.split("GitHub issues and pull requests").length - 1).toBe(1);
  expect(request).toContain("Search the internal handbook.");
  expect(request).not.toContain("tool_search");
});
