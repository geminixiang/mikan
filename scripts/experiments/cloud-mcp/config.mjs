import { createRequire } from "node:module";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
const load = createRequire(resolve("package.json"));
const { createConnectApp } = load("./src/server/connect-app.ts");
const { createCatalogStore } = load("./src/catalog-store.ts");
const { ProviderLoader } = load("./src/providers/provider-loader.ts");
const { TransitFileService } = load("./src/server/files/transit-files.ts");
const { SqliteRuntimeDatabase } = load("./src/server/storage/sqlite/runtime-store.ts");
const { createSecretCodec } = load("./src/server/secrets/secret-codec.ts");
const { provider } = load("./src/providers/google_cloud_mcp/definition.ts");
const database = new SqliteRuntimeDatabase(":memory:");
const service = provider.service;
const rows = Array.from({ length: 1000 }, (_, i) => "logging.googleapis.com tool_" + i).join("\n");
const local = Array.from({ length: 99 }, (_, i) => ({
  ...provider,
  service: "fake" + i,
  displayName: "fake" + i,
  actions: [],
}));
const catalog = createCatalogStore([...local, provider]);
await database.oauthClientConfigStore.set({
  service,
  clientId: "owner",
  clientSecret: "inert",
  extra: { mcpTools: rows },
  secretExtra: {},
});
const publicOrigin = "https://example.invalid";
const { app } = await createConnectApp({
  publicOrigin,
  adminToken: "fake-admin",
  runtimeToken: "fake-runtime",
  runtimeDatabase: database,
  catalog,
  secretCodec: createSecretCodec(),
  transitFiles: new TransitFileService({ rootDir: ".tmp/local", publicOrigin }),
  providerLoader: new ProviderLoader({}),
});
for (const suffix of ["", "?service=google_cloud_mcp", "?service=google_cloud_mcp&view=status"]) {
  const samples = [];
  let bytes;
  for (let i = 0; i < 110; i++) {
    const start = performance.now();
    const r = await app.request("/api/oauth/configs" + suffix, {
      headers: { authorization: "Bearer fake-admin" },
    });
    const data = await r.text();
    const configs = JSON.parse(data);
    assert.equal(r.status, 200);
    assert.equal(configs.find((v) => v.service === service).configured, true);
    assert.equal(configs.length, suffix ? 1 : 100);
    const time = performance.now() - start;
    bytes = Buffer.byteLength(data);
    if (i >= 10) samples.push(time);
  }
  samples.sort((a, b) => a - b);
  console.log(
    suffix || "all",
    bytes,
    "p50 us",
    Math.round(samples[49] * 1000),
    "p95 us",
    Math.round(samples[94] * 1000),
  );
}
database.close();
