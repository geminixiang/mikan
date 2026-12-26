import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, copyFile, mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createConnectorRuntime } from "./oc/src/server/connector-runtime.ts";
import { setDefaultGuardedFetchDnsLookup } from "./oc/src/core/guarded-fetch.ts";
import type { ProviderProxyExecutor } from "./oc/src/core/types.ts";
import { createProviderFetch } from "./oc/src/providers/provider-runtime.ts";

import fs from "node:fs";
import http from "node:http";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { once } from "node:events";
import { createAdaptorServer } from "./oc/node_modules/@hono/node-server/dist/index.mjs";
import { start as relayStart } from "./lab.mjs";

const origin = "https://oc.invalid";
const service = "fixtures";
const permissions = ["download:" + service];
const repo = "/cloud-lab-1234/private/",
  file = repo + "@bound/mikan-lab-demo/-/mikan-lab-demo-1.0.0.tgz";
const base = import.meta.dirname,
  sock = base + "/o",
  guest = fs.readFileSync("guest.py", "utf8");
const npm = "us-central1-npm.pkg.dev",
  py = "us-central1-python.pkg.dev",
  packageName = "@bound/mikan-lab-demo",
  wheel = "mikan_lab_demo-1.0.0-py3-none-any.whl";
const tgz = base + "/private.tgz",
  whl = base + "/private.whl";
async function digest(path, alg, encoding) {
  const hash = createHash(alg);
  for await (const b of fs.createReadStream(path)) hash.update(b);
  return hash.digest(encoding);
}
const sha = await digest(tgz, "sha512", "base64"),
  wsha = await digest(whl, "sha256", "hex");
const table = new Map();
function add(host, path, type, src, binary = false) {
  const size = binary ? fs.statSync(src).size : Buffer.byteLength(src);
  table.set(path, { host, type, src, size, binary, path });
}
add(npm, file, "application/octet-stream", tgz, true);
add(py, repo + "files/" + wheel, "application/octet-stream", whl, true);
const meta = JSON.stringify({
  name: packageName,
  "dist-tags": { latest: "1.0.0" },
  versions: {
    "1.0.0": {
      name: packageName,
      version: "1.0.0",
      dependencies: { "@synthetic/transitonly": "1.0.0" },
      dist: { tarball: "https://" + npm + file, integrity: "sha512-" + sha },
    },
  },
});
for (const enc of ["%2f", "%2F"])
  add(npm, repo + "@bound" + enc + "mikan-lab-demo", "application/json", meta);
add(
  py,
  repo + "simple/mikan-lab-demo/",
  "text/html",
  `<html><body><a href="https://${py}${repo}files/${wheel}#sha256=${wsha}">${wheel}</a></body></html>`,
);
const size = table.get(file).size;
assert(size > 41 * 1024 * 1024);
let h,
  server,
  liveId,
  jsonCalls = 0,
  unexpected = 0,
  step = "init";
const blank = () => ({
  head405: 0,
  prepare: 0,
  send: 0,
  upstream: 0,
  oc200: 0,
  denied: 0,
  offered: 0,
  chunks: 0,
  first: 0,
  delivered: 0,
  complete: 0,
  abort: 0,
  closed: 0,
  auth: 0,
  connect: 0,
  unknown: 0,
  miss: 0,
  hash: false,
});
let m = blank();
function stream(row, request) {
  const t = m;
  t.upstream++;
  if (!row.binary)
    return new Response(row.src, {
      headers: { "content-type": row.type, "content-length": String(row.size) },
    });
  const signal = request.signal;
  const input = fs.createReadStream(row.src, { highWaterMark: 65536, signal });
  signal.addEventListener(
    "abort",
    () => {
      t.abort++;
    },
    { once: true },
  );
  input.on("close", () => t.closed++);
  const body = Readable.toWeb(input, { strategy: { highWaterMark: 1, size: () => 1 } }).pipeThrough(
    new TransformStream({
      transform(b, c) {
        t.offered += b.length;
        c.enqueue(b);
      },
    }),
  );
  return new Response(body, {
    headers: { "content-type": row.type, "content-length": String(row.size) },
  });
}
const tokenUrl = "https://oauth2.googleapis.com/token";
const scope = "https://www.googleapis.com/auth/cloud-platform.read-only";
const admin = randomUUID();
const secret = randomUUID();
const root = await mkdtemp(resolve(import.meta.dirname, "db-"));
const catalogDir = root + "/catalog";
const actors = new Map<string, string>();
const refresh = new Map<string, string>();
const fresh = new Set<string>();
let refreshCount = 0;
let attempts = 0;
let actor = "";
setDefaultGuardedFetchDnsLookup(null);
globalThis.fetch = async (input, init) => {
  const req = new Request(input, init);
  if (req.url === tokenUrl && req.method === "POST") {
    const form = new URLSearchParams(await req.text());
    assert(form.get("client_secret") === secret);
    const access = randomUUID();
    if (form.get("grant_type") === "authorization_code") {
      const key = randomUUID();
      refresh.set(key, actor);
      actors.set(access, actor);
      return Response.json({
        access_token: access,
        refresh_token: key,
        token_type: "Bearer",
        expires_in: 1,
        scope,
      });
    }
    assert(form.get("grant_type") === "refresh_token");
    const principal = refresh.get(form.get("refresh_token") ?? "");
    assert(principal);
    refreshCount++;
    actors.set(access, principal);
    fresh.add(access);
    return Response.json({ access_token: access, token_type: "Bearer", expires_in: 3600, scope });
  }
  const dest = new URL(req.url);
  const row = table.get(dest.pathname);
  if (row && dest.origin === "https://" + row.host && req.method === "GET") {
    const bearer = req.headers.get("authorization") ?? "";
    assert(
      bearer.startsWith("Bearer ") &&
        fresh.has(bearer.slice(7)) &&
        actors.get(bearer.slice(7)) === "owner",
    );
    return stream(row, req);
  }
  unexpected++;
  throw Error("Unexpected transport");
};
const transport = createProviderFetch();
const prepareDownload: NonNullable<ProviderProxyExecutor["prepareDownload"]> = (request) => {
  m.prepare++;
  const row = table.get(request.path);
  if (!row || request.method !== "GET" || request.body) return 400;
  const target = "https://" + row.host + row.path;
  return {
    access: "read",
    async send(context) {
      m.send++;
      const credential = await context.getCredential(service);
      assert(credential?.authType === "oauth2");
      return transport(target, {
        method: "GET",
        redirect: "manual",
        signal: context.signal,
        headers: {
          authorization: "Bearer " + credential.accessToken,
          "accept-encoding": "identity",
        },
      });
    },
  };
};
const proxy: ProviderProxyExecutor = Object.assign(
  async (): Promise<never> => {
    jsonCalls++;
    throw Error("No JSON proxy");
  },
  { prepareDownload },
);

async function start() {
  await mkdir(catalogDir);
  await copyFile(
    resolve(import.meta.dirname, "./oc/catalog/apps/github.json"),
    catalogDir + "/github.json",
  );
  return createConnectorRuntime({
    publicOrigin: origin,
    dataDir: root + "/state",
    encryptionKey: randomUUID(),
    adminToken: admin,
    runtimeToken: randomUUID(),
    assets: {
      catalogDir,
      migrationDirectory: resolve(import.meta.dirname, "./oc/migrations"),
    },
    providerHttpDispatch: {
      beforeAttempt() {
        attempts++;
        return { allow: true };
      },
    },
    customProviders: [
      {
        definition: {
          service,
          displayName: "Synthetic GAR",
          categories: ["Developer Tools"],
          actions: [],
          authTypes: ["oauth2"],
          auth: [
            {
              type: "oauth2",
              requiredScopes: [scope],
              scopes: [scope],
              tokenUrl,
              authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
              tokenEndpointAuthMethod: "client_secret_post",
              authorizationParams: { access_type: "offline" },
            },
          ],
        },
        load: async () => ({
          proxy,
          executors: {},
          credentialValidators: {
            oauth2: async (input) => {
              const name = actors.get(input.accessToken);
              assert(name);
              return { profile: { accountId: name + "@example.invalid", displayName: name } };
            },
          },
        }),
      },
    ],
  });
}

let runtime: Awaited<ReturnType<typeof start>> | undefined;
try {
  const app = (runtime = await start());
  function call(path: string, token: string, method = "GET", body?: object) {
    const headers = new Headers({ "content-type": "application/json" });
    if (token) headers.set("authorization", "Bearer " + token);
    return app.fetch(new Request(origin + path, { method, headers, body: JSON.stringify(body) }));
  }
  async function json<T>(path: string, body?: object, method = body ? "POST" : "GET"): Promise<T> {
    const result = await call(path, admin, method, body);
    assert(result.ok, "Management status " + result.status);
    return result.json();
  }
  await json("/api/oauth/configs/" + service, { clientId: "fixture", clientSecret: secret }, "PUT");
  async function connect(name: string) {
    actor = name;
    const request = await json<{ data: { authorizationUrl: string } }>(
      "/v1/connections/fixtures/connect",
      { scope: name },
    );
    const state = new URL(request.data.authorizationUrl).searchParams.get("state");
    assert(state);
    const result = await call(
      "/oauth/callback?" + new URLSearchParams({ state, code: randomUUID() }),
      admin,
    );
    assert(result.ok || result.status === 302);
    const list = await json<{
      data: { service: string; scope: string; id: string; providerAccountId: string }[];
    }>("/v1/connections");
    const match = list.data.find(
      (item) =>
        item.service === service &&
        item.scope === name &&
        item.providerAccountId === name + "@example.invalid",
    );
    assert(match);
    return match.id;
  }
  const owner = await connect("owner");
  const other = await connect("other");
  function grant(id: string, ownerScope: string) {
    return json<{ token: string; record: { id: string } }>("/api/runtime-tokens", {
      name: "fixture",
      allowConnect: false,
      scope: ownerScope,
      allowedConnections: [id],
      allowedProxies: permissions,
      allowedActions: [],
      blockedActions: ["*"],
    });
  }
  const valid = await grant(owner, "owner");
  liveId = valid.record.id;
  await pause(1200);
  step = "control";
  const control = await app.fetch(
    new Request(origin + "/v1/proxy/" + service, {
      method: "POST",
      headers: {
        authorization: "Bearer " + valid.token,
        "content-type": "application/json",
        "x-oo-connector-app-id": owner,
      },
      body: JSON.stringify({ method: "GET", endpoint: file }),
    }),
  );
  const cross = await call("/v1/download/" + service + "/" + other + file, valid.token);
  say({
    jsonStatus: control.status,
    crossStatus: cross.status,
    jsonCalls,
    upstream: m.upstream,
    bytes: size,
  });
  assert.equal(control.status, 403);
  assert.equal(cross.status, 403);
  assert.equal(jsonCalls, 0);
  assert.equal(m.upstream, 0);
  step = "listen";
  server = createAdaptorServer({ fetch: app.fetch });
  server.listen(sock);
  await once(server, "listening");
  async function handle(req, res) {
    const t = m;
    const row = table.get(req.url);
    const deny = (status) => res.writeHead(status, { "content-length": 0 }).end();
    if (req.headers.authorization || req.headers.cookie || req.headers["proxy-authorization"]) {
      t.auth++;
      return deny(403);
    }
    if (!row || row.host !== req.socket.servername) {
      t.miss++;
      return deny(404);
    }
    if (req.method !== "GET") {
      if (req.method === "HEAD") t.head405++;
      return deny(405);
    }
    const ac = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) ac.abort();
    });
    try {
      const request = http.get({
        socketPath: sock,
        path: "/v1/download/" + service + "/" + owner + req.url,
        headers: { authorization: "Bearer " + valid.token },
        agent: false,
        signal: ac.signal,
      });
      request.on("error", () => {});
      const [r] = await once(request, "response");
      if (r.statusCode !== 200) {
        if ([401, 403].includes(r.statusCode)) t.denied++;
        else t.miss++;
        r.resume();
        return deny(r.statusCode);
      }
      t.oc200++;
      assert.equal(Number(r.headers["content-length"]), row.size);
      res.writeHead(200, {
        "content-type": row.type,
        "content-length": row.size,
        "cache-control": "no-store",
      });
      const hash = createHash(row.host === npm ? "sha512" : "sha256");
      const tap = new Transform({
        transform(b, _, cb) {
          if (row.binary) {
            if (!t.chunks) t.first = t.offered;
            t.chunks++;
            t.delivered += b.length;
            hash.update(b);
          }
          cb(null, b);
        },
      });
      await pipeline(r, tap, res, { signal: ac.signal });
      if (row.binary) {
        t.hash = row.host === npm ? hash.digest("base64") === sha : hash.digest("hex") === wsha;
        t.complete++;
      }
    } catch {
      if (!ac.signal.aborted) t.miss++;
      res.destroy();
    }
  }
  h = await relayStart(handle, () => m);
  async function test(tool, phase) {
    step = tool + "-" + phase;
    m = blank();
    const prior = await h.stats();
    const r = await h.cmd([
      "python3",
      "-c",
      guest,
      tool,
      phase,
      tool === "uv" ? wsha : "sha512-" + sha,
    ]);
    const x = JSON.parse(r);
    const end = await h.stats();
    const pub = end.publicBinary - prior.publicBinary;
    say({
      tool,
      phase,
      ...x,
      ...m,
      pub,
      publicIndex: end.publicIndex,
      publicTls: end.publicTls,
      publicAuth: end.publicAuth,
      jsonCalls,
      unexpected,
    });
    assert(
      x.same &&
        !m.miss &&
        !m.auth &&
        !end.publicDenied &&
        !end.publicAuth &&
        !m.unknown &&
        !jsonCalls &&
        !unexpected,
    );
    if (phase === "revoked") {
      assert(x.rc !== 0 && x.integrity && m.denied === 1 && !m.upstream && !m.prepare && !m.oc200);
      return;
    }
    assert(x.rc === 0 && x.lock && x.hosts);
    assert(x.integrity);
    if (phase === "cold") {
      assert(x.private && x.public && pub === 1 && m.complete === 1 && m.hash);
      if (tool === "npm") assert(m.first < size && m.delivered === size && m.chunks > 1);
    }
  }
  await test("npm", "lock");
  await test("npm", "cold");
  step = "cancel";
  m = blank();
  await h.cmd([
    "python3",
    "-c",
    `import socket,ssl,http.client
c=http.client.HTTPSConnection('127.0.0.1',18444,context=ssl.create_default_context(cafile='/tmp/bundle'),timeout=8);c.set_tunnel('${npm}',443);c.request('GET','${file}');r=c.getresponse();assert r.status==200;assert len(r.read(65536))==65536;r.close();c.close()`,
  ]);
  for (let n = 0; n < 100 && !(m.closed && m.abort); n++) await pause(10);
  const at = m.offered;
  await pause(120);
  say({ phase: "cancel", read: 65536, ...m, stable: at === m.offered });
  assert(m.abort && m.closed && at < size && at === m.offered && !m.complete);
  await test("uv", "lock");
  await test("uv", "cold");
  step = "revoke";
  await json("/api/runtime-tokens/" + liveId, undefined, "DELETE");
  liveId = null;
  await test("npm", "revoked");
  await test("uv", "revoked");
  const remaining = (await json("/api/runtime-tokens")).length;
  assert.equal(remaining, 0);
  assert.equal(refreshCount, 1);
  say({ refresh: refreshCount, remaining, attempts });
} finally {
  say({ last: step });
  h?.stop();
  server?.closeAllConnections();
  server?.close();
  if (runtime && liveId)
    await runtime.fetch(
      new Request(origin + "/api/runtime-tokens/" + liveId, {
        method: "DELETE",
        headers: { authorization: "Bearer " + admin },
      }),
    );
  await runtime?.close();
  await rm(root, { recursive: true, force: true });
}
