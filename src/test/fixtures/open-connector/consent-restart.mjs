import assert from "node:assert/strict";
import { mock } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mountPersonalVault } from "../../../../dist/vault/personal-kernel.js";
import { bindOwnedFiles } from "../../../../dist/infrastructure/owned-files.js";
import { enrollmentNoticeDelivery } from "../../../../dist/runtime/reply-outbox.js";
const checkout = resolve(process.argv[2]);
const git = (...args) =>
  execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
assert.equal(git("rev-parse", "HEAD"), "3d673b103d5c14b4ade6b8fc4802fcbdafe62091");
assert.equal(git("status", "--porcelain", "--untracked-files=no"), "");
const load = (p) => import(pathToFileURL(join(checkout, "src", p)).href);
const [
  { createConnectApp },
  { SqliteRuntimeDatabase },
  { PlainTextSecretCodec },
  { TransitFileService },
  { createCatalogStore },
  { ProviderLoader },
] = await Promise.all(
  [
    "server/connect-app.ts",
    "server/storage/sqlite/runtime-store.ts",
    "server/secrets/secret-codec-core.ts",
    "server/files/transit-files.ts",
    "catalog-store.ts",
    "providers/provider-loader.ts",
  ].map(load),
);
const { executors } = await load("providers/github/executors.ts");
(await load("core/guarded-fetch.ts")).setDefaultGuardedFetchDnsLookup(null);
const providerCalls = [];
globalThis.fetch = async (target, init) => {
  const req = new Request(target, init);
  assert.equal(req.method, "GET");
  assert.equal(req.url, "https://api.github.com/user");
  const auth = req.headers.get("authorization");
  const actor = auth === "Bearer two" ? 202 : auth === "Bearer one" ? 101 : null;
  assert(actor);
  providerCalls.push(actor);
  return Response.json({ login: `user-${actor}`, id: actor, type: "User" });
};
await run(process.argv[3]);
async function run(scenario) {
  const forget = scenario.startsWith("forgotten");
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "consent-restart-")),
    db = new SqliteRuntimeDatabase(":memory:"),
    origin = "https://issuer.example",
    adminToken = randomUUID(),
    journal = bindOwnedFiles(stateDir, [
      {
        ref: "open-connector-mint-intents.json",
        modes: ["read", "writeAtomic"],
        maxBytes: 4194304,
      },
    ]);
  let kernel;
  try {
    const definition = {
      service: "github",
      displayName: "Fixture",
      categories: [],
      authTypes: ["oauth2", "api_key"],
      auth: [
        {
          type: "oauth2",
          authorizationUrl: "https://provider.example/authorize",
          tokenUrl: "https://provider.example/token",
          scopes: ["read"],
          tokenEndpointAuthMethod: "client_secret_post",
        },
      ],
      actions: (await load("providers/github/definition.ts")).provider.actions.filter((action) =>
        ["github.get_repository", "github.get_current_user"].includes(action.id),
      ),
    };
    const { app } = await createConnectApp({
      logger: { info() {}, warn() {}, error() {} },
      adminToken,
      authMode: "runtime_token",
      requireRuntimeAuth: true,
      catalog: createCatalogStore([definition], {
        executableActionIds: definition.actions.map((action) => action.id),
      }),
      runtimeDatabase: db,
      providerLoader: new ProviderLoader({
        github: async () => ({
          executors: { "github.get_current_user": executors["github.get_current_user"] },
          oauth: {
            exchangeCode: async ({ code }) => ({
              accessToken: code,
              tokenType: "Bearer",
              metadata: { scope: "read" },
            }),
          },
          credentialValidators: {
            oauth2: async (input) => ({
              profile: {
                accountId: input.accessToken === "two" ? "user-202" : "user-101",
                displayName: "same-label@example.com",
              },
            }),
          },
        }),
      }),
      transitFiles: new TransitFileService({
        rootDir: stateDir,
        publicOrigin: origin,
        ttlSeconds: 60,
        maxBytes: 1024,
      }),
      publicOrigin: origin,
      secretCodec: new PlainTextSecretCodec(),
    });
    let owner = "one",
      operation = "enroll",
      confirmation,
      latestRequest,
      seq = 0,
      receive;
    let clock = Date.now();
    let dmAvailable = true;
    const offlineAttempts = [];
    const handle = {},
      sent = [];
    const mount = () =>
      mountPersonalVault({
        stateDir,
        endpoint: origin + "/mcp",
        issuerIdentity: "isolated-issuer",
        adminToken,
        fetch: async (u, init) => {
          const r = new Request(u, init);
          assert.equal(new URL(r.url).origin, origin);
          if (r.method === "DELETE")
            assert(new URL(r.url).pathname.startsWith("/api/runtime-tokens/"));
          const response = await app.fetch(r);
          if (response.ok && new URL(r.url).pathname === "/v1/connections/github/connect")
            latestRequest = (await response.clone().json()).data.connectionRequestId;
          return response;
        },
        journalFiles: journal.files,
        signingKey: Buffer.alloc(32, 13),
        pageOrigin: "https://vault.example",
        issueLinkToken: randomUUID,
        clock: () => clock,
        installReceipt: (fn) => {
          receive = fn;
        },
        ownerAdmission: (h) =>
          h === handle
            ? {
                person: { platform: "slack", installation: "fixture", user: owner },
                current: () => true,
                onClose() {},
              }
            : undefined,
        readReceipt: (h) =>
          h === handle
            ? {
                thread: null,
                office: "dm-" + owner,
                peer: owner,
                kind: "direct",
                origin: "own_message",
                occurrence: String(seq),
                command: operation,
                family: "github",
                confirmation,
                person: { platform: "slack", installation: "fixture", user: owner },
              }
            : undefined,
        connectNotices: enrollmentNoticeDelivery([
          {
            platform: "slack",
            installation: "fixture",
            locate: async (office) => ({
              peer: office.slice(3),
              reply: async (text) => {
                if (!dmAvailable) {
                  offlineAttempts.push(office);
                  throw Error("DM temporarily offline");
                }
                sent.push({ office, text });
              },
            }),
          },
        ]),
      });
    async function command(name) {
      operation = name;
      seq++;
      return receive(handle);
    }
    async function consent() {
      const link = await command("enroll");
      const r = await kernel.handlePage(
        new Request(link, {
          method: "POST",
          headers: {
            origin: "https://vault.example",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "",
        }),
      );
      assert.equal(r.status, 303);
      return new URL(r.headers.get("location")).searchParams.get("state");
    }
    async function callback(state, code) {
      assert(state);
      const r = await app.request("/oauth/callback?" + new URLSearchParams({ state, code }));
      assert.equal(r.status, 200);
    }
    kernel = await mount();
    assert.match(
      await command("enroll"),
      /GitHub sign-in isn't set up.*OAuth app is missing in OpenConnector/,
    );
    await db.oauthClientConfigStore.set({
      service: "github",
      clientId: "fixture",
      clientSecret: "synthetic",
      extra: {},
      secretExtra: {},
    });
    owner = "two";
    await callback(await consent(), "two");
    clock += 2100;
    await kernel.poll();
    confirmation = sent.at(-1)?.text.match(/confirm github ([0-9a-f-]{36})/)?.[1];
    assert(confirmation);
    await command("confirm");
    assert.match(sent.at(-1).text, /Connected to github as user-202/);
    const sibling = (await db.connectionStore.list())[0].id;
    owner = "one";
    const state = await consent();
    if (forget) await command("forget");
    const completedRequest = latestRequest;
    if (scenario === "replaced-past-retention") {
      await callback(state, "one");
      assert.match(await command("enroll"), /^https:/);
    }
    await kernel.close();
    kernel = undefined;
    if (scenario !== "replaced-past-retention" && scenario !== "pending-after-restart")
      await callback(state, "one");
    const expired = scenario.includes("past-retention");
    if (expired) {
      assert(completedRequest);
      const completion = await db.connectionRequestStore.get(completedRequest);
      assert.equal(completion.status, "connected");
      assert.notEqual(completion.appId, sibling);
      const ids = [completion.appId, sibling].toSorted();
      clock += 48 * 60 * 60 * 1000;
      mock.timers.enable({ apis: ["Date"], now: clock });
      assert.equal(await db.connectionRequestStore.get(completedRequest), undefined);
      dmAvailable = false;
      kernel = await mount();
      await kernel.poll();
      assert.deepEqual(
        offlineAttempts,
        forget || scenario.startsWith("replaced") ? [] : ["dm-one"],
      );
      if (scenario.endsWith("then-forget")) await command("forget");
      if (scenario.endsWith("then-replace")) assert.match(await command("enroll"), /^https:/);
      await kernel.close();
      dmAvailable = true;
      kernel = await mount();
      await kernel.poll();
      assert.deepEqual((await db.connectionStore.list()).map((r) => r.id).toSorted(), ids);
      await kernel.close();
    }
    clock += 2100;
    kernel = await mount();
    if (scenario === "pending-after-restart") {
      assert(sent.every((r) => r.office !== "dm-one"));
      await callback(state, "one");
    }
    await kernel.poll();
    const rows = await db.connectionStore.list();
    assert(rows.some((r) => r.id === sibling));
    assert.equal(rows.length, 2);
    if (forget || expired) {
      assert.equal(await kernel.openOwnerMcp(handle), undefined);
      owner = "two";
      const client = await kernel.openOwnerMcp(handle);
      assert(client);
      const response = await client.post(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_connections", arguments: { service: "github" } },
        }),
      );
      const wire = await response.text();
      const data = JSON.parse(wire.startsWith("event:") ? wire.split("\ndata: ")[1].trim() : wire);
      const connections = data.result.structuredContent;
      assert(connections.ok);
      assert.deepEqual(
        connections.data.map((r) => r.connectionName),
        [rows.find((r) => r.id === sibling).connectionName],
      );
      providerCalls.length = 0;
      const action = await client.post(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "execute_action",
            arguments: {
              actionId: "github.get_current_user",
              connectionName: connections.data[0].connectionName,
              input: {},
            },
          },
        }),
      );
      const text = await action.text();
      assert.equal(
        JSON.parse(text.match(/^data: (.+)$/m)?.[1] ?? text).result.structuredContent.ok,
        true,
      );
      assert.deepEqual(providerCalls, [202]);
      await client.revoke();
    }
    assert.equal(
      sent.filter((r) => r.office === "dm-one" && r.text.includes("confirm github")).length,
      forget || expired ? 0 : 1,
    );
    if (expired) {
      const notices = sent.filter((r) => r.office === "dm-one");
      assert.equal(notices.length, scenario === "past-retention" ? 1 : 0);
      if (notices.length) assert.match(notices[0].text, /expired.*\/pi-login github/i);
      assert.equal(sent.filter((r) => r.office === "dm-two").length, 2);
    }
  } finally {
    mock.timers.reset();
    await kernel?.close();
    journal.close();
    db.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
}
