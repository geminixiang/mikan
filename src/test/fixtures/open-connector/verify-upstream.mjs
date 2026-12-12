import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { bindOwnedFiles } from "../../../../dist/infrastructure/owned-files.js";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { prepareOpenConnector } from "../../../../dist/vault/connector-binding/transport.js";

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

const authMetadata = {};
const { personalCatalog } = await import("../../../../dist/vault/personal-catalog.js");
for (const { service, actions } of personalCatalog()) {
  const { provider } = await load("providers/" + service + "/definition.ts");
  assert.equal(provider.service, service);
  authMetadata[service] = provider.authTypes;
  for (const operation of actions) {
    const action = provider.actions.find((a) => a.id === operation.id);
    assert.equal(action?.operationType, "read", operation.id);
    for (const [key, rule] of Object.entries(operation.output)) {
      const type = action.outputSchema.properties[key]?.type;
      assert.equal(type === "integer" ? "number" : type, rule, operation.id + "." + key);
    }
  }
}
const authFile = new URL("../../../../src/vault/pinned-provider-auth.ts", import.meta.url);
const generated =
  "export const pinnedProviderAuth: Readonly<Record<string, readonly string[]>> = {\n" +
  Object.entries(authMetadata)
    .map(
      ([service, types]) =>
        "  " + service + ": [" + types.map((t) => JSON.stringify(t)).join(", ") + "],",
    )
    .join("\n") +
  "\n};\n";
if (process.argv.includes("--write-auth")) writeFileSync(authFile, generated);
else assert.equal(readFileSync(authFile, "utf8"), generated);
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
const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "mikan-oc-pinned-"));
const journal = bindOwnedFiles(stateDir, [
  {
    ref: "open-connector-mint-intents.json",
    modes: ["read", "writeAtomic"],
    maxBytes: 4 * 1024 * 1024,
  },
]);
try {
  const credential = (apiKey) => ({
    authType: "api_key",
    apiKey,
    metadata: {},
    profile: { accountId: apiKey, grantedScopes: [] },
  });
  await db.connectionStore.set("example", "alice", credential("account-a-key"));
  await db.connectionStore.set("example", "default", credential("account-b-key"));
  const runtimeTokens = new RuntimeTokenService(db.runtimeTokenStore);
  const connections = new ConnectionService({ catalog, providerLoader, store: db.connectionStore });
  const makeApp = (runtimeToken) =>
    new ConnectServer({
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
        runtimeToken,
        hasRuntimeTokens: async () => (await runtimeTokens.listTokens()).length > 0,
        resolveRuntimeToken: (bearer) => runtimeTokens.resolveToken(bearer),
      },
      compressApiResponses: false,
      serveDocumentation: false,
    }).createApp();
  const app = makeApp("legacy-bootstrap-fixture");
  const calls = [];
  const config = {
    endpoint,
    adminToken,
    issuerIdentity: JSON.stringify([
      "oc-issuer-v1",
      new URL(endpoint).origin,
      "5d10f03f-70c6-4a98-9257-34a1fd57b281",
    ]),
    journalFiles: journal.files,
    fetch: (url, init) => {
      const req = new Request(url, init);
      assert.equal(new URL(req.url).origin, new URL(endpoint).origin);
      calls.push([req.method, new URL(req.url).pathname]);
      return app.fetch(req);
    },
  };
  await assert.rejects(
    prepareOpenConnector(config),
    /stored connections inventory|stored connection inventory|unknown stored connections/,
  );
  assert(calls.some(([method, path]) => method === "GET" && path === "/v1/connections"));
  assert(calls.every(([method]) => method === "GET"));
  assert.deepEqual(dispatches, []);
} finally {
  db.close();
  journal.close();
  rmSync(stateDir, { recursive: true, force: true });
}
