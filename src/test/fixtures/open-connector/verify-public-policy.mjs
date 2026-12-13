import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  publicReadPolicy,
  verifyPublicReadPolicy,
} from "../../../../dist/vault/public-read-policy.js";

import { publicStorySchemas as schemas } from "../../../../dist/vault/public-story-schemas.js";
import { bindOwnedFiles } from "../../../../dist/infrastructure/owned-files.js";
import { mintJournal } from "../../../../dist/vault/connector-binding/journal.js";
import {
  bindPublicTopStories,
  prepareOpenConnector,
} from "../../../../dist/vault/connector-binding/transport.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
const checkout = resolve(process.argv[2]);
const git = (...args) =>
  execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
assert.equal(git("rev-parse", "HEAD"), "3d673b103d5c14b4ade6b8fc4802fcbdafe62091");
assert.equal(git("status", "--porcelain", "--untracked-files=no"), "");
const load = (path) => import(pathToFileURL(resolve(checkout, "src", path + ".ts")).href);
const { readTokenPolicy } = await load("server/api/policy-input");
const { RuntimeTokenService } = await load("server/storage/runtime-token-service");
const { SqliteRuntimeDatabase } = await load("server/storage/sqlite/runtime-store");
const { ActionPolicyService } = await load("core/action-policy");
const { createCatalogStore } = await load("catalog-store");
const { provider: hackernews } = await load("providers/hackernews/definition");
const { provider: sentry } = await load("providers/sentry/definition");
const reviewed = "hackernews.get_top_stories";
const catalog = (hn) =>
  createCatalogStore([hn, sentry], {
    executableActionIds: [...hn.actions, ...sentry.actions].map((a) => a.id),
  });
const original = catalog(hackernews);
const requested = publicReadPolicy("attested-fixture");
assert.deepEqual(hackernews.authTypes, ["no_auth"]);
assert.deepEqual(
  requested.blockedActions.toSorted(),
  hackernews.actions
    .map((a) => a.id)
    .filter((id) => id !== reviewed)
    .toSorted(),
);
const db = new SqliteRuntimeDatabase(":memory:");
try {
  const tokens = new RuntimeTokenService(db.runtimeTokenStore);
  const { token, record } = await tokens.createToken(
    "fixture-public",
    readTokenPolicy(requested),
    requested,
  );
  assert.ok(verifyPublicReadPolicy("attested-fixture", record));
  const template = await original.getAction(reviewed);
  assert.ok(template);
  assert.deepEqual(template.inputSchema, schemas.inputSchema);
  assert.deepEqual(template.outputSchema, schemas.outputSchema);
  const future = { ...template, name: "new_read", id: "hackernews.new_read" };
  assert.equal(await original.getAction(future.id), undefined);
  const expanded = catalog({ ...hackernews, actions: [...hackernews.actions, future] });
  const grant = await tokens.resolveToken(token);
  assert.ok(grant);
  const policy = new ActionPolicyService().createSnapshot(undefined, grant);
  const { ConnectionService } = await load("connection-service");
  const ownerScope = "p2:" + "a".repeat(64);
  await db.connectionStore.set(
    "hackernews",
    "default",
    {
      authType: "api_key",
      apiKey: "fixture-only",
      metadata: {},
      profile: { accountId: "owner", grantedScopes: [] },
    },
    ownerScope,
  );
  const connections = new ConnectionService({
    catalog: expanded,
    store: db.connectionStore,
    providerLoader: {},
  });
  const personal = await connections.getConnectionSummary("hackernews", "default", undefined, {
    scope: ownerScope,
  });
  assert.equal(personal.scope, ownerScope);
  assert.equal(personal.authType, "api_key");
  const selected = await connections.resolveConnection(
    "hackernews",
    "default",
    undefined,
    policy.within,
  );
  assert.equal(selected.summary.virtual, true);
  assert.equal(selected.summary.default, true);
  assert.deepEqual(selected.credential, { authType: "no_auth" });
  const { hackernewsActionHandlers } = await load("providers/hackernews/executors");
  const output = await hackernewsActionHandlers.get_top_stories(
    {},
    {
      fetcher: async (input, init) => {
        const request = new Request(input, init);
        assert.equal(request.url, "https://hacker-news.firebaseio.com/v0/topstories.json");
        assert.equal(request.method, "GET");
        assert.deepEqual([...request.headers], []);
        return Response.json([123, 456]);
      },
    },
  );
  assert.deepEqual(output, { story_ids: [123, 456], count: 2 });
  for (const [id, allowed] of [
    [reviewed, true],
    [sentry.actions[0].id, false],
    [future.id, false],
    ...requested.blockedActions.map((sibling) => [sibling, false]),
  ]) {
    const action = await expanded.getAction(id);
    assert.ok(action);
    assert.equal(policy.evaluate(action).allowed, allowed, id);
  }
  console.log(
    "Pinned OC: reviewed action allowed; 13 siblings, unrelated service and post-mint catalog addition denied.",
  );
} finally {
  db.close();
}

const root = mkdtempSync(resolve(realpathSync(tmpdir()), "oc-public-restart-"));
const endpoint = "https://issuer.example/mcp",
  issuerIdentity = "restart-fixture",
  adminToken = randomUUID();
const pin = () =>
  bindOwnedFiles(
    root,
    ["open-connector-mint-intents.json", "public-mint-intents.json"].map((ref) => ({
      ref,
      modes: ["read", "writeAtomic"],
      maxBytes: 4194304,
    })),
  );
let files = pin(),
  store = new SqliteRuntimeDatabase(resolve(root, "issuer.sqlite"));
try {
  const issuer = new RuntimeTokenService(store.runtimeTokenStore);
  for (const kind of ["dm", "public"]) {
    const journal = mintJournal(files.files, endpoint, issuerIdentity, kind),
      name = `mikan-${kind}:${randomUUID()}`;
    journal.record(name, null);
    const pub = publicReadPolicy(issuerIdentity);
    const policy =
      kind === "public"
        ? pub
        : {
            ...pub,
            scope: "p2:" + "a".repeat(64),
            allowedConnections: ["owner-fixture"],
            allowedActions: ["sentry.list_organization_integrations"],
            blockedActions: [],
          };
    const { record } = await issuer.createToken(name, readTokenPolicy(policy), policy);
    if (kind === "dm") journal.record(name, record.id);
  }
  assert.equal((await issuer.listTokens()).length, 2);
  files.close();
  store.close();
  files = pin();
  store = new SqliteRuntimeDatabase(resolve(root, "issuer.sqlite"));
  const { createConnectApp } = await load("server/connect-app");
  const { ProviderLoader } = await load("providers/provider-loader");
  const { PlainTextSecretCodec } = await load("server/secrets/secret-codec-core");
  const { TransitFileService } = await load("server/files/transit-files");
  const origin = new URL(endpoint).origin;
  const { app } = await createConnectApp({
    logger: { info() {}, warn() {}, error() {} },
    publicOrigin: origin,
    authMode: "runtime_token",
    requireRuntimeAuth: true,
    adminToken,
    runtimeDatabase: store,
    catalog: original,
    providerLoader: new ProviderLoader({
      hackernews: async () => ({
        executors: {
          [reviewed]: async () => ({ ok: true, output: { story_ids: [123, 456], count: 2 } }),
        },
      }),
    }),
    secretCodec: new PlainTextSecretCodec(),
    transitFiles: new TransitFileService({
      rootDir: root,
      publicOrigin: origin,
      ttlSeconds: 60,
      maxBytes: 1024,
    }),
  });
  const recovered = await prepareOpenConnector({
    endpoint,
    issuerIdentity,
    adminToken,
    journalFiles: files.files,
    publicJournalFiles: files.files,
    fetch: (url, init) => {
      assert.equal(new URL(url).origin, origin);
      return app.fetch(new Request(url, init));
    },
  });
  assert.deepEqual(await new RuntimeTokenService(store.runtimeTokenStore).listTokens(), []);
  const next = await bindPublicTopStories(recovered, {
    current: () => true,
    verify: async () => true,
  });
  try {
    assert.deepEqual(await next.read(), [123, 456]);
  } finally {
    await next.revoke();
  }
  for (const kind of ["dm", "public"])
    assert.deepEqual(mintJournal(files.files, endpoint, issuerIdentity, kind).entries(), []);
} finally {
  files.close();
  store.close();
  rmSync(root, { recursive: true, force: true });
}
