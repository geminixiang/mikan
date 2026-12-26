import { mkdtemp, rm, mkdir, copyFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
const revision = readFileSync(new URL("./oc-revision.txt", import.meta.url), "utf8").trim();
assert.match(revision, /^[a-f0-9]{40}$/);
assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), revision);
const { createConnectorRuntime } = await import(
  pathToFileURL(resolve("src/server/connector-runtime.ts")).href
);
const { createAdaptorServer } = await import(
  pathToFileURL(resolve("node_modules/@hono/node-server/dist/index.mjs")).href
);
const size = Number(process.argv[2]);
assert([20, 128, 512].includes(size));
const rss = () => Math.round(process.memoryUsage.rss() / 1048576);
const width = 2,
  chunkSize = 65536,
  N = size * 16,
  admin = randomUUID(),
  secret = randomUUID(),
  root = await mkdtemp("/tmp/ocbench-"),
  socketPath = root + "/sock",
  origin = "http://localhost",
  service = "fixtures",
  catalogDir = root + "/catalog";
const states = [];
let unlock;
const gate = new Promise((r) => {
  unlock = r;
});
let seen = 0;
const proxy = Object.assign(
  async () => {
    throw Error("unexpected");
  },
  {
    prepareDownload(req) {
      if (req.path !== "/example.bin") return 400;
      return {
        access: "read",
        async send(ctx) {
          assert((await ctx.getCredential(service)).apiKey === secret);
          const state = { n: 0 };
          states.push(state);
          const source = new ReadableStream({
            async pull(c) {
              if (state.n === 1) await gate;
              if (state.n === N) return c.close();
              c.enqueue(Buffer.alloc(chunkSize, state.n++ % 251));
            },
          });
          return new Response(source, {
            headers: {
              "Content-Length": String(size * 1048576),
              "set-cookie": "forbidden",
              location: "forbidden",
              "content-type": "application/zip",
            },
          });
        },
      };
    },
  },
);
let runtime, server;
try {
  await mkdir(catalogDir);
  await copyFile("catalog/apps/github.json", catalogDir + "/github.json");
  runtime = await createConnectorRuntime({
    publicOrigin: origin,
    dataDir: root + "/state",
    encryptionKey: randomUUID(),
    adminToken: admin,
    runtimeToken: randomUUID(),
    assets: { catalogDir, migrationDirectory: resolve("migrations") },
    customProviders: [
      {
        definition: {
          service,
          displayName: "Fixtures",
          categories: ["Productivity"],
          authTypes: ["api_key"],
          auth: [{ type: "api_key", label: "fixture" }],
          actions: [],
        },
        load: async () => ({
          credentialValidators: { apiKey: async () => undefined },
          executors: {},
          proxy,
        }),
      },
    ],
  });
  const post = async (path, data) => {
    const r = await runtime.fetch(
      new Request(origin + path, {
        method: "POST",
        headers: { authorization: "Bearer " + admin, "content-type": "application/json" },
        body: JSON.stringify(data),
      }),
    );
    assert.equal(r.status, 200);
    return r.json();
  };
  const scope = "owner";
  const id = (await post("/v1/connections/fixtures/connect/api-key", { scope, apiKey: secret }))
    .data.id;
  const grant = await post("/api/runtime-tokens", {
    name: "fixture",
    scope,
    allowedActions: [],
    blockedActions: ["*"],
    allowedConnections: [id],
    allowedProxies: ["download:" + service],
  });
  server = createAdaptorServer({ fetch: runtime.fetch });
  server.listen(socketPath);
  await once(server, "listening");
  const expected = createHash("sha256");
  const buf = Buffer.alloc(chunkSize);
  for (let i = 0; i < N; i++) expected.update(buf.fill(i % 251));
  const sum = expected.digest("hex");
  globalThis.gc();
  const base = rss();
  let peak = base,
    first = [],
    paused = 0;
  const start = performance.now();
  const signal = AbortSignal.timeout(30000);
  await Promise.all(
    Array.from({ length: width }, async () => {
      const req = http.get({
        socketPath,
        signal,
        path: "/v1/download/fixtures/" + id + "/example.bin",
        agent: false,
        headers: { authorization: "Bearer " + grant.token },
      });
      const [res] = await once(req, "response", { signal });
      assert.equal(res.statusCode, 200);
      assert(!res.headers["set-cookie"] && !res.headers.location);
      let len = 0;
      const hash = createHash("sha256");
      for await (const chunk of res) {
        if (!len) {
          first.push(Math.round(performance.now() - start));
          if (++seen === width) unlock();
          await pause(110);
          paused = Math.max(paused, ...states.map((s) => s.n));
        }
        len += chunk.length;
        hash.update(chunk);
        peak = Math.max(peak, rss());
      }
      assert.equal(len, 1048576 * size);
      assert.equal(hash.digest("hex"), sum);
    }),
  );
  assert(paused < N);
  console.log(
    JSON.stringify({
      size,
      width,
      base,
      peak,
      delta: peak - base,
      first,
      paused,
      N,
      ms: Math.round(performance.now() - start),
      verified: true,
    }),
  );
} finally {
  unlock();
  server?.closeAllConnections();
  server?.close();
  await runtime?.close();
  await rm(root, { recursive: true, force: true });
}
