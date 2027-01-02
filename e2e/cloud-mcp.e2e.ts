import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { connectOwnerMcp } from "../src/harness/mcp.js";
import { admittedOwnerWork } from "../src/runtime/live-receipts.js";
import { enrollmentNoticeDelivery } from "../src/runtime/reply-outbox.js";
import { issueTestLink } from "../src/test/fixtures/host-links.js";
import { fixtureJournalFiles } from "../src/test/fixtures/open-connector/dispatch.js";
import { privateReceiptFixture } from "../src/test/fixtures/vault-private-receipt.js";
import { runTestTool } from "../src/test/tool-api.js";
import { mountPersonalVault } from "../src/vault/personal-kernel.js";

const origin = "https://oc.example.com";
const pageOrigin = "https://mikan.example.com";
const service = "google_cloud_mcp";
const server = "logging.googleapis.com";
const tool = "list_log_entries";
const quotaProject = "project-one";
const clientId = "same-client";
const email = "owner@example.invalid";
const args = { filter: "private-filter" };
const content = [{ type: "text", text: "private-result" }];

function upstream(accessToken: string) {
  const calls: unknown[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const request = new Request(url, init);
    if (
      request.url !== `https://${server}/mcp` ||
      request.headers.get("authorization") !== `Bearer ${accessToken}` ||
      request.headers.get("x-goog-user-project") !== quotaProject
    )
      throw Error("Unexpected Cloud MCP request");
    if (request.method === "GET") return new Response(null, { status: 405 });
    const { method, id, params } = JSON.parse(await request.text());
    const reply = (result: object) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize")
      return reply({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    calls.push({ method, params });
    if (method === "tools/list")
      return reply({
        tools: [tool, "new_tool"].map((name) => ({ name, inputSchema: { type: "object" } })),
      });
    if (method === "tools/call" && params.arguments.filter === "invalid")
      return reply({
        isError: true,
        content: [{ type: "text", text: "private-reason" }],
        structuredContent: { error: { status: "INVALID_ARGUMENT", message: "private-detail" } },
      });
    if (method === "tools/call") return reply({ content });
    throw Error("Unexpected Cloud MCP method");
  };
  vi.stubGlobal("fetch", fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return calls;
}

async function issuer(root: string) {
  const source = process.env.MIKAN_TEST_OWNER_OC_CHECKOUT;
  if (!source)
    throw Error("Set MIKAN_TEST_OWNER_OC_CHECKOUT to a local OC checkout with Google Cloud MCP");
  const checkout = realpathSync(source);
  const load = createRequire(join(checkout, "package.json"));
  const { createConnectApp } = load("./src/server/connect-app.ts");
  const { loadCatalog } = load("./src/catalog-store.ts");
  const { ProviderLoader } = load("./src/providers/provider-loader.ts");
  const catalog = join(root, "catalog");
  mkdirSync(catalog);
  copyFileSync(join(checkout, "catalog/apps", `${service}.json`), join(catalog, `${service}.json`));
  const { createSecretCodec } = load("./src/server/secrets/secret-codec.ts");
  const { TransitFileService } = load("./src/server/files/transit-files.ts");
  const { SqliteRuntimeDatabase } = load("./src/server/storage/sqlite/runtime-store.ts");
  const { setDefaultGuardedFetchDnsLookup } = load("./src/core/guarded-fetch.ts");
  setDefaultGuardedFetchDnsLookup(null);
  onTestFinished(() => setDefaultGuardedFetchDnsLookup(undefined));
  const database = new SqliteRuntimeDatabase(":memory:");
  onTestFinished(() => database.close());
  await database.oauthClientConfigStore.set({
    service,
    clientId,
    clientSecret: randomUUID(),
    extra: { mcpTools: `${server} ${tool}`, quotaProject },
    secretExtra: {},
  });
  const accessToken = randomUUID();
  const calls = upstream(accessToken);
  const adminToken = randomUUID();
  const { app } = await createConnectApp({
    publicOrigin: origin,
    adminToken,
    runtimeToken: randomUUID(),
    runtimeDatabase: database,
    catalog: await loadCatalog(catalog, { executableServices: [service] }),
    secretCodec: createSecretCodec(),
    transitFiles: new TransitFileService({ rootDir: join(root, "files"), publicOrigin: origin }),
    providerLoader: new ProviderLoader({
      [service]: async () => load("./src/providers/google_cloud_mcp/executors.ts"),
    }),
  });
  const connectionRequestId = randomUUID();
  let appId: string | undefined;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const request = new Request(url, init);
    const path = new URL(request.url).pathname;
    const data = (value: object) => Response.json({ success: true, data: value });
    if (path === `/v1/connections/${service}/connect`) {
      const { scope } = JSON.parse(await request.text());
      if (typeof scope !== "string" || !scope) throw Error("No owner scope");
      const row = await database.connectionStore.set(
        service,
        "personal",
        {
          authType: "oauth2",
          accessToken,
          tokenType: "Bearer",
          profile: { accountId: "sub", displayName: "Owner", grantedScopes: [] },
          metadata: { oauthClientId: clientId, providerAccountVerified: true },
          verifiedAccount: { subject: "sub", email },
        },
        scope,
      );
      appId = row.id;
      return data({
        connectionRequestId,
        status: "initiated",
        authorizationUrl: "https://example.com/authorize",
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      });
    }
    if (path === `/v1/connection-requests/${connectionRequestId}`)
      return data({ connectionRequestId, service, status: "connected", appId });
    return app.fetch(request);
  };
  return { adminToken, fetch, database, calls, accessToken };
}

async function confirmedOwner() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "cloud-mcp-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const oc = await issuer(root);
  const dm = await privateReceiptFixture(root, "probe", { office: "DM-one" });
  let journal = dm.journal;
  let now = Date.now();
  const vault = await mountPersonalVault({
    stateDir: root,
    endpoint: origin + "/mcp",
    adminToken: oc.adminToken,
    fetch: oc.fetch,
    issuerIdentity: "fixture-issuer",
    pageOrigin,
    clock: () => now,
    signingKey: randomBytes(32),
    journalFiles: fixtureJournalFiles(root),
    publicJournalFiles: fixtureJournalFiles(root),
    issueLinkToken: issueTestLink,
    ownerAdmission: (work) => admittedOwnerWork(journal, work),
    ...dm.enrollment,
    connectNotices: enrollmentNoticeDelivery([dm.github.recovery]),
  });
  onTestFinished(() => vault.close());
  const notice = await dm.loginSlash("one", service);
  expect(notice).toContain("cloud-platform");
  const link = notice?.split("\n").at(-1);
  if (!link?.startsWith(pageOrigin)) throw Error("No login page");
  const page = await vault.handlePage(
    new Request(link, {
      method: "POST",
      headers: { origin: pageOrigin, "content-type": "application/x-www-form-urlencoded" },
      body: "",
    }),
  );
  expect(page.status).toBe(303);
  now += 3000;
  await vault.poll();
  const prompt = dm.messages.at(-1)?.text;
  expect(prompt).toContain(email);
  const command = prompt?.match(/confirm google_cloud_mcp [0-9a-f-]{36}/)?.[0];
  if (!command) throw Error("No confirmation");
  expect(await vault.openOwnerMcp(dm.actual)).toBeUndefined();
  await dm.loginSlash("one", command);
  const lease = await vault.openOwnerMcp(dm.actual);
  if (!lease) throw Error("No owner lease");
  const diagnostic = vi.fn();
  const client = await connectOwnerMcp(lease, diagnostic);
  onTestFinished(client.close);
  const [grant] = await oc.database.runtimeTokenStore.list();
  expect(grant.expectedAccounts).toEqual([
    { connectionId: grant.allowedConnections[0], accountId: "sub" },
  ]);
  const action = client.tools.find((t) => t.name === "mcp__owner__execute_action");
  if (!action) throw Error("No OC action");
  return {
    oc,
    diagnostic,
    execute: (name: string, input: object) =>
      runTestTool(action, { label: "Cloud", actionId: `${service}.${name}`, input }),
    async forget() {
      await dm.loginSlash("one", `forget ${service}`);
      expect(await vault.openOwnerMcp(dm.actual)).toBeUndefined();
    },
    async background() {
      const job = await dm.registered("job");
      journal = job.journal;
      expect(admittedOwnerWork(journal, job.actual)?.current()).toBe(true);
      expect(await vault.openOwnerMcp(job.actual)).toBeUndefined();
    },
  };
}

test("a confirmed live DM discovers and calls enabled Cloud tools through OC until unlinked", async () => {
  const { oc, execute, forget } = await confirmedOwner();
  expect((await execute("list_servers", { query: "logging" })).structuredOutput).toMatchObject({
    structuredContent: { ok: true, data: { servers: [{ server, enabledToolCount: 1 }] } },
  });
  expect(oc.calls).toEqual([]);
  expect((await execute("list_tools", { server })).structuredOutput).toMatchObject({
    structuredContent: {
      ok: true,
      data: {
        tools: [
          { name: tool, enabled: true },
          { name: "new_tool", enabled: false },
        ],
      },
    },
  });
  const input = { server, tool, arguments: args };
  const denied = await execute("call_tool", { ...input, tool: "new_tool" });
  expect(denied.structuredOutput).toMatchObject({ structuredContent: { ok: false } });
  const result = await execute("call_tool", input);
  expect(result.structuredOutput).toMatchObject({
    structuredContent: { ok: true, data: { content } },
  });
  expect(oc.calls).toMatchObject([
    { method: "tools/list" },
    { method: "tools/call", params: { name: tool, arguments: args } },
  ]);
  const logs = await oc.database.runLogStore.list({ service });
  expect(logs.items).toContainEqual(
    expect.objectContaining({ actionId: `${service}.call_tool`, ok: true }),
  );
  expect(JSON.stringify(logs)).not.toMatch(/private-filter|private-result/);
  expect(JSON.stringify([logs, result]).includes(oc.accessToken)).toBe(false);
  await forget();
  await expect(execute("call_tool", input)).rejects.toThrow();
  expect(oc.calls).toHaveLength(2);
  expect(await oc.database.runtimeTokenStore.list()).toHaveLength(0);
});

test("a registered job cannot reopen Cloud MCP or reuse its parent DM's action", async () => {
  const { oc, execute, background } = await confirmedOwner();
  await background();
  await expect(execute("call_tool", { server, tool, arguments: args })).rejects.toThrow();
  expect(oc.calls).toEqual([]);
  expect(await oc.database.runtimeTokenStore.list()).toHaveLength(0);
});

test("only the classified tool failure reaches the Cloud diagnostic callback, with no replay", async () => {
  const { oc, execute, diagnostic } = await confirmedOwner();
  const result = await execute("call_tool", { server, tool, arguments: { filter: "invalid" } });
  expect(result.structuredOutput).toMatchObject({ structuredContent: { ok: false } });
  expect(JSON.stringify(result)).not.toMatch(/private-reason|private-detail/);
  expect(diagnostic).toHaveBeenCalledExactlyOnceWith("invalid_arguments", expect.any(Number));
  expect(oc.calls).toHaveLength(1);
});
