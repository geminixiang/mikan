import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { bindOpenConnector } from "../../../../dist/vault/connector-binding/transport.js";

const pin = "632042fd6c8c3669707aedfb133cd5205e929aa9";
const checkout = resolve(process.argv[2] ?? "../open-connector");
const git = (...args) =>
  execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
assert.equal(git("rev-parse", "HEAD"), pin);
assert.equal(git("status", "--porcelain", "--untracked-files=no"), "");
const load = (path) => import(pathToFileURL(resolve(checkout, "src", path)).href);
const [
  { ConnectServer },
  { RuntimeTokenService },
  { SqliteRuntimeDatabase },
  { ActionRunner },
  { ConnectionService },
  { createCatalogStore },
] = await Promise.all([
  load("server/connect-server.ts"),
  load("server/storage/runtime-token-service.ts"),
  load("server/storage/sqlite/runtime-store.ts"),
  load("server/actions/action-runner.ts"),
  load("connection-service.ts"),
  load("catalog-store.ts"),
]);

const dispatches = [];
const endpoint = "http://127.0.0.1:3737/mcp";
const adminToken = "test-admin-canary";
const action = (name) => ({
  id: `example.${name}`,
  service: "example",
  name,
  description: `${name} example`,
  operationType: name,
  requiredScopes: [],
  providerPermissions: [],
  inputSchema: { type: "object" },
  outputSchema: { type: "object" },
});
const catalog = createCatalogStore(
  [
    {
      service: "example",
      displayName: "Example",
      categories: [],
      authTypes: ["api_key"],
      auth: [{ type: "api_key" }],
      actions: [action("read"), action("write")],
    },
  ],
  { executableActionIds: ["example.read", "example.write"] },
);
const providerLoader = {
  async loadActionExecutor() {
    return async (_input, context) => {
      const credential = await context.getCredential("example");
      dispatches.push(credential.apiKey);
      return {
        ok: true,
        output: { principal: credential.apiKey === "account-a-key" ? "alice" : "bob" },
      };
    };
  },
};
const db = new SqliteRuntimeDatabase(":memory:");
try {
  const credential = (apiKey) => ({
    authType: "api_key",
    apiKey,
    metadata: {},
    profile: { accountId: apiKey, grantedScopes: [] },
  });
  const a = await db.connectionStore.set("example", "alice", credential("account-a-key"));
  await db.connectionStore.set("example", "default", credential("account-b-key"));
  const runtimeTokens = new RuntimeTokenService(db.runtimeTokenStore);
  const connections = new ConnectionService({ catalog, providerLoader, store: db.connectionStore });
  const app = new ConnectServer({
    catalog,
    publicOrigin: new URL(endpoint).origin,
    providerLoader,
    connections,
    actions: new ActionRunner({ catalog, providerLoader, connections, runs: db.runLogStore }),
    runtimeTokens,
    runtimePolicyStore: db.runtimePolicyStore,
    idempotency: db.idempotencyStore,
    auth: {
      adminToken,
      runtimeToken: "separate-bootstrap-not-issued-to-Mikan",
      hasRuntimeTokens: async () => (await runtimeTokens.listTokens()).length > 0,
      resolveRuntimeToken: (bearer) => runtimeTokens.resolveToken(bearer),
    },
    compressApiResponses: false,
    serveDocumentation: false,
  }).createApp();
  let bearer;
  const fetch = async (url, init) => {
    const request = new Request(url, init);
    assert.equal(new URL(request.url).origin, new URL(endpoint).origin);
    if (request.url === endpoint) bearer = request.headers.get("authorization");
    return app.fetch(request);
  };
  let grant = {
    version: "alice-1",
    connectionIds: [a.id],
    actions: [{ id: "example.read", connectionName: "alice" }],
  };
  const handle = await bindOpenConnector({
    endpoint,
    adminToken,
    fetch,
    currentGrant: () => grant,
  });
  assert(handle);
  assert.equal((await handle.execute("example.read", {})).data.principal, "alice");
  const payload = async (response) => {
    const text = await response.text();
    const data = text.split("\n").find((line) => line.startsWith("data: "));
    return JSON.parse(data?.slice(6) ?? text).result.structuredContent;
  };
  const raw = (args) =>
    app.request(endpoint, {
      method: "POST",
      headers: {
        Authorization: bearer,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-03-26",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "execute_action", arguments: args },
      }),
    });
  for (const connectionName of [undefined, "default", "missing"]) {
    const response = await raw({ actionId: "example.read", connectionName });
    assert.equal((await payload(response)).error.code, "connection_not_allowed");
  }
  const unapproved = await raw({ actionId: "example.write", connectionName: "alice" });
  assert.equal((await payload(unapproved)).error.code, "action_not_allowed");
  grant = undefined;
  await assert.rejects(handle.execute("example.read", {}), /no longer authorized/);
  assert.equal((await raw({ actionId: "example.read", connectionName: "alice" })).status, 401);
  assert.deepEqual(dispatches, ["account-a-key"]);
  console.log(
    `OpenConnector ${pin}: owner-only dispatch, denied default/alien/missing and unapproved action, revoked final bearer denied`,
  );
} finally {
  db.close();
}
