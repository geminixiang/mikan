import { once } from "node:events";
import { json } from "node:stream/consumers";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
const [checkout, root] = process.argv.slice(2);
const fromOc = createRequire(join(checkout, "package.json"));
const { serve } = fromOc("@hono/node-server");
const { createConnectorRuntime } = await import(
  pathToFileURL(join(checkout, "src/server/connector-runtime.ts"))
);
const { createCustomCaFetch } = await import(
  pathToFileURL(join(checkout, "src/core/custom-ca-fetch.ts"))
);
const cert = await readFile(join(root, "cert"), "utf8");
const tlsFetch = createCustomCaFetch(cert);
const effects = [];
let calls = 0;
const upstream = createServer(
  { cert, key: await readFile(join(root, "key")) },
  async (req, res) => {
    calls++;
    const parsed = new URL(req.url, "https://localhost");
    const bearer = req.headers.authorization;
    const who = ["alice", "bob"].find(
      (u) =>
        bearer === `Bearer fixture-${u}` ||
        bearer === "Basic " + Buffer.from(`x-access-token:fixture-${u}`).toString("base64"),
    );
    if (parsed.pathname.startsWith("/storage/")) {
      if (bearer) effects.push(["credential-sent-to-storage"]);
      res
        .writeHead(200, { "content-type": "application/octet-stream" })
        .end(parsed.pathname.endsWith("asset") ? Buffer.alloc(6_000_000, 0xf1) : "job log line");
      return;
    }
    if (parsed.pathname === "/limit-fixture") {
      res.writeHead(413).end("private-limit");
      return;
    }
    if (parsed.pathname === "/expired-fixture" || !who) {
      res.writeHead(401).end();
      return;
    }
    const respond = (status, body, headers = {}) =>
      res
        .writeHead(status, { "content-type": "application/json", ...headers })
        .end(typeof body === "string" ? body : JSON.stringify(body));
    if (parsed.pathname.startsWith("/acme/missing.git/")) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Repository not found.");
      return;
    }
    if (parsed.pathname.startsWith("/acme/down.git/") || parsed.pathname === "/fixture/down") {
      res.writeHead(503).end();
      return;
    }
    if (parsed.pathname.startsWith("/fixture/")) {
      const storage = "https://objects.githubusercontent.com/storage/";
      if (parsed.pathname === "/fixture/list") {
        const page = Number(parsed.searchParams.get("page") ?? 1);
        const next = `<https://api.github.com/fixture/list?page=${page + 1}>; rel="next"`;
        respond(200, [{ page }], page < 3 ? { link: next } : {});
      } else if (parsed.pathname === "/fixture/diff")
        respond(200, req.headers.accept?.includes("diff") ? "diff --git a b" : { id: 7 }, {
          "content-type": req.headers.accept?.includes("diff") ? "text/plain" : "application/json",
        });
      else if (parsed.pathname === "/fixture/log" || parsed.pathname === "/fixture/asset")
        res.writeHead(302, { location: storage + parsed.pathname.slice(9) + "?sig=private" }).end();
      else if (parsed.pathname === "/fixture/invalid")
        respond(422, { message: "Validation Failed" });
      else respond(404, { message: "Not Found" });
      return;
    }
    if (parsed.pathname === "/graphql") {
      const { query, variables } = await json(req);
      const id = `repo-${who}`;
      const repository = {
        id,
        name: who,
        nameWithOwner: `acme/${who}`,
        owner: { login: "acme" },
        defaultBranchRef: { name: "base" },
        pullRequests: { nodes: [] },
      };
      const data = { viewer: { login: who } };
      if (query.includes("createPullRequest")) {
        if (variables.input?.repositoryId !== id) {
          res.writeHead(403).end();
          return;
        }
        effects.push(["pr", who, "/graphql"]);
        data.createPullRequest = {
          pullRequest: { number: 7, url: `https://github.com/acme/${who}/pull/7` },
        };
      } else if (query.includes("repository(")) {
        if ((variables.name ?? variables.repo) !== who || variables.owner !== "acme") {
          res.writeHead(403).end();
          return;
        }
        data.repository = repository;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));
      return;
    }
    if (parsed.pathname === "/user" || parsed.pathname.endsWith("/pulls")) {
      const pr = parsed.pathname.endsWith("/pulls");
      if (pr) effects.push(["pr", who, parsed.pathname]);
      res
        .writeHead(pr ? 201 : 200, { "content-type": "application/json" })
        .end(
          JSON.stringify(
            pr
              ? { number: 7, user: { login: who } }
              : { login: who, id: who === "alice" ? 101 : 102 },
          ),
        );
      return;
    }
    if (parsed.pathname === `/acme/old-${who}.git/info/refs`) {
      res
        .writeHead(301, {
          location: `https://github.com/acme/${who}.git/info/refs${parsed.search}`,
        })
        .end();
      return;
    }
    if (!parsed.pathname.startsWith(`/acme/${who}.git/`)) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === "POST" && parsed.pathname.endsWith("/git-receive-pack"))
      effects.push(["push", who, parsed.pathname]);
    const child = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: req.method,
        PATH_INFO: parsed.pathname,
        QUERY_STRING: parsed.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        GIT_PROTOCOL: req.headers["git-protocol"] ?? "",
        REMOTE_USER: who,
      },
    });
    child.on("error", () => res.destroy());
    req.pipe(child.stdin);
    let header = Buffer.alloc(0);
    child.stdout.on("data", (chunk) => {
      if (res.headersSent) {
        if (!res.write(chunk)) {
          child.stdout.pause();
          res.once("drain", () => child.stdout.resume());
        }
        return;
      }
      header = Buffer.concat([header, chunk]);
      const end = header.indexOf("\r\n\r\n");
      if (end < 0) return;
      for (const line of header.subarray(0, end).toString().split("\r\n")) {
        const i = line.indexOf(":");
        if (line.startsWith("Status:")) res.statusCode = parseInt(line.slice(i + 1));
        else res.setHeader(line.slice(0, i), line.slice(i + 1).trim());
      }
      res.write(header.subarray(end + 4));
      header = Buffer.alloc(0);
    });
    child.on("close", () => res.end());
  },
);
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
globalThis.fetch = (target, init) => {
  const url = new URL(target instanceof Request ? target.url : String(target));
  if (
    ![
      "https://api.github.com",
      "https://github.com",
      "https://objects.githubusercontent.com",
    ].includes(url.origin)
  )
    throw Error("non-fixture upstream");
  return tlsFetch(`https://127.0.0.1:${upstream.address().port}${url.pathname}${url.search}`, init);
};
const runtime = await createConnectorRuntime({
  dataDir: join(root, "issuer"),
  publicOrigin: "https://oc.example",
  adminToken: "fixture-admin",
  runtimeToken: randomBytes(32).toString("hex"),
  encryptionKey: randomBytes(32).toString("hex"),
  assets: { catalogDir: join(root, "catalog"), migrationDirectory: join(checkout, "migrations") },
});
const server = serve({ fetch: (r) => runtime.fetch(r), hostname: "127.0.0.1", port: 0 });
await once(server, "listening");
process.send({ port: server.address().port });
process.on("message", () => process.send({ effects, calls }));
process.on("disconnect", async () => {
  server.closeAllConnections();
  server.close();
  upstream.closeAllConnections();
  upstream.close();
  await runtime.close();
});
