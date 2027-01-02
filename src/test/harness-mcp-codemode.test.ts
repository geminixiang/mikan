import { mkdtempSync, rmSync, realpathSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { privateDatabase } from "../vault/private-database.js";
import { ownerScopes } from "../vault/owner-scopes.js";
import { once } from "node:events";
import { officialIssuer } from "./fixtures/open-connector/official.js";
import { upstreamWitness } from "./fixtures/open-connector/upstream-witness.js";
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
import { AccountPinRefused } from "../vault/startup-diagnostic.js";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { connectOwnerMcp } from "../harness/mcp.js";
import { MikanAgentSession } from "../harness/session.js";
import { MikanModels } from "../harness/models.js";
import { mountPersonalVault } from "../vault/personal-kernel.js";
import { admittedOwnerWork } from "../runtime/live-receipts.js";
import { fixtureJournalFiles, openConnectorFixture } from "./fixtures/open-connector/dispatch.js";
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

test.each([
  "success",
  "lost acknowledgement",
  "reflected credential",
  "job",
  "schedule",
  "issuer unknown",
  "cloud diagnostic",
  "cloud discovery",
  "cloud mixed",
  "guide refused",
] as const)(
  "verified work executes a custom write once through authenticated host MCP and native codemode: %s",
  async (outcome) => {
    const { faux, file, wrap, models } = setup();
    const original = await privateReceiptFixture(dir);
    const receipt =
      outcome === "job" || outcome === "schedule" ? await original.registered(outcome) : original;
    const run = receipt.actual;
    const bearer = `oct_${randomUUID()}`;
    const admin = randomUUID();
    const reader = `oct_${randomUUID()}`;
    let mints = 0;
    const issuer = openConnectorFixture(true, {
      admin,
      nextBearer: () => (++mints % 2 ? reader : bearer),
    });
    const publish =
      outcome === "cloud discovery"
        ? "google_cloud_mcp.list_tools"
        : outcome.startsWith("cloud")
          ? "google_cloud_mcp.call_tool"
          : "company.publish";
    const actors: string[] = [];
    const key = Buffer.alloc(32, 7);
    const person = { platform: "slack", installation: "acme", user: "one" };
    let scope = "";
    issuer.settings.apps = (tenant) =>
      tenant === scope
        ? [
            {
              scope,
              id: "account-a",
              service: "company_fixture",
              status: "active",
              authType: "custom_credential",
            },
          ]
        : [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      const url = `http://127.0.0.1${req.url}`;
      const headers = { authorization: req.headers.authorization ?? "" };
      if (
        req.url === "/v1/connections" ||
        (req.url === "/api/runtime-tokens" && req.method === "GET")
      )
        return void res.writeHead(403).end();
      if (req.url?.startsWith("/v1/git/")) return void res.writeHead(404).end();
      if (req.url === "/api/runtime-tokens" && req.method === "POST") {
        const policy = JSON.parse(body);
        if (
          policy.scope !== scope ||
          policy.allowConnect !== false ||
          (!policy.blockedActions.includes("*") &&
            JSON.stringify(policy.allowedConnections) !== '["account-a"]')
        )
          return void res.writeHead(403).end();
      }
      const delegated = req.url !== "/mcp" || req.headers.authorization !== `Bearer ${bearer}`;
      const check = await issuer.fetch(url, {
        method: req.method,
        headers,
        body: delegated
          ? body || undefined
          : JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
      });
      if (delegated || !check.ok) {
        res.writeHead(check.status, { "content-type": "application/json" }).end(await check.text());
        return;
      }
      const { id, method, params } = JSON.parse(body);
      if (method === "notifications/initialized") return void res.writeHead(202).end();
      if (outcome === "cloud mixed" && params?.arguments?.actionId === "company.publish")
        return void res.destroy();
      if (
        method === "tools/call" &&
        params.name === "execute_action" &&
        params.arguments.actionId === publish
      ) {
        actors.push("owner-one");
        if (outcome === "lost acknowledgement") return void res.destroy();
        if (outcome.startsWith("cloud"))
          return void res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: "private-do-not-echo" }],
                structuredContent: {
                  ok: false,
                  error: {
                    code: "provider_error",
                    details: { status: 502, details: { category: "api_disabled" } },
                  },
                },
              },
            }),
          );
        if (outcome === "issuer unknown")
          return void res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: "provider outcome unavailable" }],
                structuredContent: { ok: false, error: { code: "provider_error" } },
              },
            }),
          );
        if (outcome === "reflected credential") {
          const wire = JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: bearer }] },
          }).replace(bearer, "\\u006f" + bearer.slice(1));
          return void res.writeHead(200, { "content-type": "application/json" }).end(wire);
        }
      }
      if (method === "tools/call" && params.name === "get_action_guide")
        return void res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: "connection_not_allowed" }],
            },
          }),
        );
      const result =
        method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "OC", version: "1" },
              instructions: "Use the scoped service guide.",
            }
          : method === "tools/list"
            ? {
                tools: [
                  {
                    name: "get_action_guide",
                    inputSchema: { type: "object", properties: { actionId: { type: "string" } } },
                  },
                  {
                    name: "execute_action",
                    inputSchema: { type: "object", properties: { actionId: { type: "string" } } },
                  },
                ],
              }
            : { structuredContent: { ok: true }, content: [{ type: "text", text: "published" }] };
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
      const endpoint = `http://127.0.0.1:${address.port}/mcp`;
      const { db } = privateDatabase(realpathSync(dir), "personal-vault.sqlite");
      scope = ownerScopes(db, key, "fixture-issuer").enroll(person);
      db.close();
      const vault = await mountPersonalVault({
        issuerIdentity: "fixture-issuer",
        stateDir: realpathSync(dir),
        endpoint,
        adminToken: admin,
        signingKey: key,
        pageOrigin: "https://example.com",
        issueLinkToken: randomUUID,
        journalFiles: fixtureJournalFiles(dir),
        installReceipt() {},
        readReceipt: () => undefined,
        ownerAdmission: (candidate) => admittedOwnerWork(receipt.journal, candidate),
        clock: Date.now,
        connectNotices: () => ({ hasRoute: () => false, retry: async () => {}, close() {} }),
      });
      expect(await vault.openOwnerMcp({ ...run })).toBeUndefined();
      if (original !== receipt) expect(await vault.openOwnerMcp(original.actual)).toBeUndefined();
      const taskFence = {
        ...run,
        googleCloudMcp: outcome.startsWith("cloud"),
        instance,
        conversation: conversation.id,
        resume: false,
        openOwnerMcp: async () => {
          const lease = await vault.openOwnerMcp(run);
          return lease && connectOwnerMcp(lease, run.cloudFailure);
        },
      };
      const code =
        outcome === "guide refused"
          ? `text(await tools.mcp__owner__get_action_guide({label:'Inspect',actionId:'company.read'}));`
          : `const ns = await describeNamespace('mcp__owner'); text(ns?.instructions); const [found] = await searchTools('execute_action'); await tools[found.name]({label:'Read',actionId:'company.read'}); text(await tools[found.name]({label:'Publish',actionId:'${publish}'}));`;
      faux.setResponses([
        (ctx) => {
          expect(getCurrentTools(ctx.messages).map((t) => t.name)).toEqual(["codemode"]);
          return fauxAssistantMessage(
            fauxToolCall("codemode", {
              label: "Publish",
              code,
            }),
            { stopReason: "toolUse" },
          );
        },
        ...(outcome === "cloud mixed"
          ? [
              fauxAssistantMessage(
                fauxToolCall("codemode", {
                  label: "Other",
                  code: "text(await tools.mcp__owner__execute_action({label:'Other',actionId:'company.publish'}));",
                }),
                { stopReason: "toolUse" },
              ),
            ]
          : []),
        ...(["lost acknowledgement", "issuer unknown", "cloud diagnostic"].includes(outcome)
          ? [
              fauxAssistantMessage(
                fauxToolCall("codemode", {
                  label: "Retry",
                  code: `text(await tools.mcp__owner__execute_action({actionId:'${publish}',label:'Try again'}));`,
                }),
                { stopReason: "toolUse" },
              ),
            ]
          : []),
        fauxAssistantMessage("done"),
      ]);
      try {
        await session.prompt("publish", { requestId: run.workId, taskFence });
      } finally {
        await vault.close();
      }
      if (outcome === "guide refused") {
        expect(JSON.stringify(await contextMessages(session))).toContain("connection_not_allowed");
        await original.close("No guide available.");
        expect(original.messages).toEqual([{ channel: "dm-one", text: "No guide available." }]);
        expect(actors).toEqual([]);
        return;
      }
      if (outcome === "cloud discovery" || outcome === "cloud mixed") {
        await original.close("Service discovery failed.");
        expect(actors).toEqual(["owner-one"]);
        if (outcome === "cloud discovery")
          expect(original.messages[0]?.text).toBe("Service discovery failed.");
        else {
          expect(original.messages[0]?.text).toContain("Don't repeat");
          expect(original.messages[0]?.text).not.toContain("API enablement");
        }
        return;
      }
      if (outcome === "cloud diagnostic") {
        await original.close("done");
        expect(original.messages).toEqual([
          {
            channel: "dm-one",
            text: expect.stringMatching(/Google Cloud MCP.*API enablement[\s\S]*don't repeat/i),
          },
        ]);
        expect(original.messages[0]?.text).not.toContain("private-do-not-echo");
      }
      if (outcome === "issuer unknown" || outcome === "lost acknowledgement") {
        if (outcome === "issuer unknown") await original.close("done");
        else await original.restart();
        expect(original.messages).toEqual([
          {
            channel: "dm-one",
            text: expect.stringMatching(
              /couldn't confirm.*don't repeat.*check the affected service.*ask an operator/i,
            ),
          },
        ]);
      }
      expect(actors).toEqual(["owner-one"]);
      const messages = JSON.stringify(await contextMessages(session));
      expect(messages.includes(bearer)).toBe(false);
      if (outcome === "success")
        expect(messages.includes("Use the scoped service guide.")).toBe(true);
      expect(
        messages.includes(
          ["success", "job", "schedule"].includes(outcome)
            ? "published"
            : ["lost acknowledgement", "issuer unknown", "cloud diagnostic"].includes(outcome)
              ? "cannot safely be repeated"
              : "Unsafe issuer reply",
        ),
      ).toBe(true);
      for (const leaf of readdirSync(dir, { recursive: true, withFileTypes: true }))
        if (leaf.isFile()) {
          const bytes = readFileSync(join(leaf.parentPath, leaf.name));
          expect(bytes.includes(bearer) || bytes.includes(reader) || bytes.includes(admin)).toBe(
            false,
          );
        }
    } finally {
      await receipt.close();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  },
);

const binary = process.env.MIKAN_TEST_OC_1_11_BINARY,
  privateIp = process.env.MIKAN_TEST_OC_PRIVATE_ADDRESS;
test.skipIf(!binary || !privateIp)(
  "tagged OC custom registration is discovered and executed from admitted DM codemode",
  async () => {
    const { faux, file, wrap, models } = setup();
    const receipt = await privateReceiptFixture(dir);
    const upstream = await upstreamWitness(privateIp!, true);
    try {
      const oc = await officialIssuer(binary!, upstream.ca);
      try {
        const service = "company_fixture";
        expect(
          (
            await oc.request("/api/custom-mcp", "POST", {
              service,
              displayName: "Company",
              endpoint: upstream.url,
              auth: { type: "none" },
            })
          ).status,
        ).toBe(201);
        const vault = await mountPersonalVault({
          ...oc,
          stateDir: realpathSync(dir),
          signingKey: Buffer.alloc(32, 7),
          pageOrigin: "https://example.com",
          issueLinkToken: randomUUID,
          journalFiles: fixtureJournalFiles(dir),
          installReceipt() {},
          readReceipt: () => undefined,
          ownerAdmission: (candidate) => admittedOwnerWork(receipt.journal, candidate),
          clock: Date.now,
          connectNotices: () => ({ hasRoute: () => false, retry: async () => {}, close() {} }),
        });
        try {
          const run = receipt.actual;
          const probe = await openSessionAt(file);
          const { conversation } = await probe.bindHarness({ models: models.models });
          await probe.close();
          const store = await openSessionAt(file),
            session = wrap(store),
            instance = store.getSessionId();
          expect(run.attachEngine(instance, conversation.id)).toBe(true);
          faux.setResponses([
            fauxAssistantMessage(
              fauxToolCall("codemode", {
                label: "Discover and publish",
                code: `const s=await tools.mcp__owner__search_actions({label:'Search',query:'company_fixture.publish',service:'company_fixture'}); const action=s.structuredContent.data.find(a=>a.id.endsWith('.publish')); text(await tools.mcp__owner__execute_action({label:'Publish',actionId:action.id,input:{}}));`,
              }),
              { stopReason: "toolUse" },
            ),
            fauxAssistantMessage("done"),
          ]);
          await session.prompt("publish", {
            requestId: run.workId,
            taskFence: {
              ...run,
              instance,
              conversation: conversation.id,
              resume: false,
              openOwnerMcp: async () => {
                const lease = await vault.openOwnerMcp(run);
                return lease && connectOwnerMcp(lease);
              },
            },
          });
          expect(upstream.calls).toEqual(["virtual:publish"]);
          expect(await (await oc.request("/api/runtime-tokens")).json()).toEqual([]);
        } finally {
          await vault.close();
        }
      } finally {
        await oc.close();
      }
    } finally {
      await receipt.close();
      await upstream.close();
    }
  },
);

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

test("a confirmed pin refusal keeps ordinary DM work available for this turn only", async () => {
  const { faux, file, wrap, models } = setup();
  const probe = await openSessionAt(file);
  const { conversation } = await probe.bindHarness({ models: models.models });
  await probe.close();
  const store = await openSessionAt(file);
  const session = wrap(store);
  const prompts: string[] = [];
  const refusal = new AccountPinRefused("issuer");
  const run = (error?: Error) => {
    const workId = randomUUID();
    return session.prompt("Hello", {
      requestId: workId,
      taskFence: {
        workId,
        instance: store.getSessionId(),
        conversation: conversation.id,
        resume: false,
        current: () => true,
        async openOwnerMcp() {
          if (error) throw error;
          return undefined;
        },
        claim: () => "refused",
        acknowledge: () => false,
      },
    });
  };
  for (const error of [refusal, undefined]) {
    faux.setResponses([
      (ctx) => {
        prompts.push(getCurrentSystemPrompt(ctx.messages));
        return fauxAssistantMessage("Hello back");
      },
    ]);
    await run(error);
  }
  expect(prompts[0]).toContain("Personal MCP is unavailable");
  expect(prompts[0]).not.toContain("mcp__owner");
  expect(prompts[1]).not.toContain("Personal MCP is unavailable");
  for (const failure of [
    new Error("unconfirmed revocation", { cause: refusal }),
    new Error(refusal.message),
  ])
    await expect(run(failure)).rejects.toThrow(failure.message);
  expect(prompts).toHaveLength(2);
  vi.spyOn(store, "mcpServers").mockReturnValue([{ name: "owner" }]);
  await expect(run(refusal)).rejects.toThrow("Conflicting owner MCP registration");
});

test("api exposes the owner namespace and schema only while its lease is available", async () => {
  const { faux, file, wrap, models } = setup();
  const probe = await openSessionAt(file);
  const { conversation } = await probe.bindHarness({ models: models.models });
  await probe.close();
  const store = await openSessionAt(file);
  const local = mcpTool("local_probe", "Local marker Violet.");
  const session = wrap(store, [local.tool]);
  const calls: string[] = [];
  const open = () =>
    connectOwnerMcp({
      async revoke() {},
      async post(body) {
        const { id, method } = JSON.parse(body);
        calls.push(method);
        if (method === "notifications/initialized") return new Response(null, { status: 202 });
        if (method === "initialize")
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" },
              instructions: "Atlas guide.\nUse the amber cursor.",
            },
          });
        if (method !== "tools/list") throw Error("Discovery must not dispatch a tool");
        const tool = {
          name: "inspect_item",
          inputSchema: {
            type: "object",
            properties: { itemKey: { type: "string" } },
            required: ["itemKey"],
          },
          outputSchema: {
            type: "object",
            properties: { itemCount: { type: "integer" } },
            required: ["itemCount"],
          },
        };
        return Response.json({ jsonrpc: "2.0", id, result: { tools: [tool] } });
      },
    });
  for (const allowed of [true, false, true]) {
    const previousCalls = calls.length;
    const workId = randomUUID();
    const taskFence = {
      workId,
      instance: store.getSessionId(),
      conversation: conversation.id,
      resume: false,
      current: () => true,
      openOwnerMcp: async () => (allowed ? open() : undefined),
      claim: () => "refused",
      acknowledge: () => false,
    };
    faux.setResponses([
      (ctx) => {
        expect(getCurrentTools(ctx.messages).map((t) => t.name)).toEqual(["codemode"]);
        return fauxAssistantMessage(
          fauxToolCall("codemode", {
            label: "Inspect the catalog",
            code: 'text(await api("local_probe")); text(await api("mcp__owner"));',
          }),
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage("done"),
    ]);
    await session.prompt("Inspect the catalog", { requestId: workId, taskFence });
    const result = (await contextMessages(session)).findLast(
      (m) => m.role === "toolResult" && m.toolName === "codemode",
    );
    expect(result).toMatchObject({ isError: false });
    const answer = JSON.stringify(result?.role === "toolResult" ? result.content : []);
    expect(answer).toContain("Violet");
    for (const value of ["amber cursor", "inspect_item", "itemKey: string", "itemCount: number"])
      expect(answer.includes(value)).toBe(allowed);
    if (!allowed) expect(calls).toHaveLength(previousCalls);
    else
      expect(calls.slice(previousCalls).filter((method) => method === "tools/list")).toHaveLength(
        1,
      );
  }
  expect(calls).not.toContain("tools/call");
});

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
