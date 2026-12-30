import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [checkout, root] = process.argv.slice(2);
const fromOc = createRequire(join(checkout, "package.json"));
const { serve } = fromOc("@hono/node-server");
const load = (path) => import(pathToFileURL(join(checkout, path)));
const { createConnectorRuntime } = await load("src/server/connector-runtime.ts");
const { setDefaultGuardedFetchDnsLookup } = await load("src/core/guarded-fetch.ts");
setDefaultGuardedFetchDnsLookup(async () => [{ address: "93.184.216.34", family: 4 }]);

const artifacts = JSON.parse(readFileSync(join(root, "artifacts.json"), "utf8"));
const admin = randomBytes(24).toString("hex");
const account = { sub: "100000000000000000001", email: "owner@example.invalid" };
const stats = { upstream: 0, reads: 0, unexpected: 0, cancelled: 0, tokens: 0 };
let access = "";
let mode = "ok";
let release = () => undefined;
let released = Promise.resolve();

function artifact(url, request) {
  const entry = artifacts[url.host + url.pathname];
  if (
    !entry ||
    url.search ||
    (request.method !== "GET" && request.method !== "HEAD") ||
    request.headers.get("authorization") !== "Bearer " + access ||
    request.headers.has("cookie")
  )
    return;
  if (entry.location)
    return new Response(null, { status: 307, headers: { location: entry.location } });
  stats.upstream++;
  if (mode === "html")
    return new Response("<html>sign in</html>", { headers: { "content-type": "text/html" } });
  const bytes = readFileSync(join(root, "artifacts", entry.file));
  const declared = bytes.length + (mode === "truncate" ? 1 : 0);
  const headers = { "content-type": entry.type, "content-length": String(declared) };
  if (request.method === "HEAD") return new Response(null, { headers });
  const held = mode === "hold";
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(bytes.subarray(0, 65536));
      if (held) {
        process.send({ event: "held" });
        await released;
      }
      if (bytes.length > 65536) controller.enqueue(bytes.subarray(65536));
      controller.close();
    },
    cancel() {
      stats.cancelled++;
    },
  });
  return new Response(body, { headers });
}
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.href === "https://oauth2.googleapis.com/token") {
    access = randomUUID();
    stats.tokens++;
    return Response.json({
      access_token: access,
      refresh_token: randomUUID(),
      expires_in: 3600,
      scope: "openid email https://www.googleapis.com/auth/cloud-platform.read-only",
      token_type: "Bearer",
    });
  }
  if (url.href === "https://openidconnect.googleapis.com/v1/userinfo")
    return Response.json({ ...account, email_verified: true });
  if (url.href === "https://oauth2.googleapis.com/revoke") return new Response(null);
  if (
    url.origin === "https://artifactregistry.googleapis.com" &&
    /^\/v1\/projects\/acme-lab-1234\/locations\/us-central1\/repositories\/(internal|metadata)$/.test(
      url.pathname,
    ) &&
    !url.search &&
    request.method === "GET" &&
    request.headers.get("authorization") === "Bearer " + access &&
    !request.headers.has("cookie")
  ) {
    stats.reads++;
    return Response.json({
      name: url.pathname.slice("/v1/".length),
      format: "NPM",
      description: "Fixture metadata that should not reach the tool",
    });
  }
  const reply = artifact(url, request);
  if (reply) return reply;
  stats.unexpected++;
  throw Error("non-fixture upstream");
};

const runtime = await createConnectorRuntime({
  dataDir: join(root, "issuer"),
  publicOrigin: "https://oc.invalid",
  adminToken: admin,
  runtimeToken: randomBytes(32).toString("hex"),
  encryptionKey: randomBytes(32).toString("hex"),
  assets: { catalogDir: join(root, "catalog"), migrationDirectory: join(checkout, "migrations") },
});
const server = serve({
  fetch(request, { outgoing }) {
    if (
      /^\/v1\/(read|download)\/google_cloud\//.test(new URL(request.url).pathname) &&
      request.headers.get("X-OO-Connector-Expected-Account") !== account.sub
    )
      stats.unexpected++;
    return runtime.fetch(request, () => {
      outgoing.destroy();
    });
  },
  hostname: "127.0.0.1",
  port: 0,
});
await once(server, "listening");
process.on("message", (message) => {
  if (message.mode) {
    mode = message.mode;
    released = new Promise((resolve) => (release = resolve));
  }
  if (message.release) release();
  process.send({ stats: { ...stats } });
});
process.on("disconnect", async () => {
  release();
  server.closeAllConnections();
  server.close();
  await runtime.close();
});
process.send({ port: server.address().port, admin });
