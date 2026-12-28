import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import {
  forwardComputerGithub,
  prepareOpenConnector,
} from "../vault/connector-binding/transport.js";
import {
  adminToken,
  endpoint,
  fixtureJournalFiles,
  githubGitSpec,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";

const root = "/v1/git/github/{connection}/{owner}/{repo}/";
const providerRoot = root.replace("/github/", "/{service}/");
const providerSpec = Object.fromEntries(
  Object.entries(githubGitSpec).map(([path, spec]) => [path.replace(root, providerRoot), spec]),
);
const officialRoot = "/v1/git/{service}/{connectionId}/{repository}/";
const officialSpec = Object.fromEntries(
  Object.entries(githubGitSpec).map(([path, spec]) => [path.replace(root, officialRoot), spec]),
);
const grantsSchema = { properties: { allowedGit: { type: "array" } } };
const components = {
  schemas: { RuntimeTokenCreateRequest: grantsSchema, RuntimeTokenSummary: grantsSchema },
};
test("computer proxy derives one scoped, proxy-only OC token and revokes it after the upstream call", async () => {
  const oc = openConnectorFixture();
  const scope = "p2:" + "a".repeat(64);
  const target = { service: "github", scope, id: "account-a", alias: "personal", principal: "123" };
  let current = true,
    verified = true;
  let mints = 0,
    calls = 0;
  const config = {
    endpoint,
    adminToken,
    issuerIdentity: "test-issuer",
    journalFiles: fixtureJournalFiles(),
    fetch: async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      const req = new Request(input, init),
        path = new URL(req.url).pathname;
      if (path === "/openapi.json") return Response.json({ paths: githubGitSpec });
      if (path === "/v1/connections") return new Response(null, { status: 403 });
      if (path === "/api/runtime-tokens" && req.method === "POST") {
        mints++;
        expect(await req.clone().json()).toMatchObject({
          scope,
          allowConnect: false,
          allowedConnections: [target.id],
          allowedActions: [],
          blockedActions: ["*"],
          allowedTriggers: [],
          allowedProxies: ["github"],
        });
      }
      if (path === "/v1/proxy/github") {
        calls++;
        expect(req.headers.get("authorization")).toMatch(/^Bearer oct_/);
        expect(req.headers.get("x-oo-connector-app-id")).toBe(target.id);
        expect(await req.json()).toEqual({ method: "GET", endpoint: "/user" });
        return Response.json({ success: true, data: { status: 200, data: { login: "alice" } } });
      }
      return oc.fetch(req);
    },
  };
  const deployment = await prepareOpenConnector(config);
  const dispatch = () =>
    forwardComputerGithub({
      deployment,
      connection: target,
      current: () => current,
      verify: async () => verified,
      route: "api",
      request: {
        method: "GET",
        path: "/user",
        body: Buffer.alloc(0),
        signal: new AbortController().signal,
      },
    });
  const reply = await dispatch();
  expect(reply.body.toString()).toBe('{"login":"alice"}');
  verified = false;
  expect(await dispatch()).toEqual({ status: 401, body: Buffer.alloc(0) });
  expect(calls).toBe(1);
  current = false;
  await expect(dispatch()).rejects.toThrow();
  expect(mints).toBe(2);
  expect(calls).toBe(1);
  await prepareOpenConnector(config);
});
test.each([
  ["patched", githubGitSpec, true],
  ["provider", providerSpec, true],
  [
    "split across contracts",
    {
      ...providerSpec,
      [providerRoot + "git-receive-pack"]: {},
      [root + "git-receive-pack"]: githubGitSpec[root + "git-receive-pack"],
    },
    false,
  ],
  ["official routes without token grants", officialSpec, false],
  ["stock", {}, false],
  ["incomplete", { ...githubGitSpec, [root + "git-receive-pack"]: {} }, false],
] as const)(
  "pinned issuer startup detects %s git support at the fixed same-issuer schema endpoint without following redirects",
  async (_name, paths, expected) => {
    const oc = openConnectorFixture();
    const observed: Request[] = [];
    const deployment = await prepareOpenConnector({
      endpoint,
      adminToken,
      issuerIdentity: "test-issuer",
      journalFiles: fixtureJournalFiles(),
      fetch: async (target, init) => {
        const req = new Request(target, init);
        if (new URL(req.url).pathname !== "/openapi.json") return oc.fetch(req);
        observed.push(req);
        return Response.json({ paths });
      },
    });
    expect(observed).toHaveLength(1);
    expect(observed[0]!.url).toBe(new URL("/openapi.json", endpoint).href);
    expect(observed[0]!.headers.get("authorization")).toBe(`Bearer ${adminToken}`);
    expect(observed[0]!.redirect).toBe("error");
    expect(deployment.githubSmartHttp).toBe(expected);
  },
);

test.each([
  ["official", officialSpec],
  ["mixed", { ...providerSpec, ...officialSpec }],
  ["legacy", githubGitSpec],
  ["provider", providerSpec],
  ["both", { ...githubGitSpec, ...providerSpec }],
] as const)(
  "%s grants push only for receive-pack and never retries a denied operation",
  async (contract, paths) => {
    const oc = openConnectorFixture();
    const official = contract === "official" || contract === "mixed";
    const grants: unknown[] = [];
    const calls: string[] = [];
    const scope = "p2:" + "a".repeat(64);
    const deployment = await prepareOpenConnector({
      endpoint,
      adminToken,
      issuerIdentity: "test-issuer",
      journalFiles: fixtureJournalFiles(),
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const { pathname, search } = new URL(req.url);
        if (pathname === "/openapi.json") return Response.json({ paths, components });
        if (pathname === "/api/runtime-tokens" && req.method === "POST")
          grants.push(await req.clone().json());
        if (
          pathname.startsWith("/v1/git/") &&
          req.headers.get("authorization")?.startsWith("Bearer oct_")
        ) {
          calls.push(`${req.method} ${pathname}${search}`);
          return new Response(null, { status: 403 });
        }
        return oc.fetch(req);
      },
    });
    for (const operation of ["git-upload-pack", "git-receive-pack"]) {
      for (const method of ["GET", "POST"]) {
        const path =
          "/owner/repo.git/" + (method === "GET" ? "info/refs?service=" : "") + operation;
        const reply = await forwardComputerGithub({
          deployment,
          route: "git",
          connection: {
            service: "github",
            scope,
            id: "account-a",
            alias: "personal",
            principal: "123",
          },
          current: () => true,
          verify: async () => true,
          request: { method, path, body: Buffer.alloc(0), signal: new AbortController().signal },
        });
        expect(reply.status).toBe(403);
        expect(calls.splice(0)).toEqual([`${method} /v1/git/github/account-a${path}`]);
        const expected = ["github", "github-git"];
        if (contract !== "legacy" && operation === "git-receive-pack")
          expected.push("github-git-push");
        expect(grants.splice(0)).toEqual([
          expect.objectContaining({
            allowedProxies: official ? [] : expected,
            ...(official && {
              allowedGit: [
                {
                  connectionId: "account-a",
                  repository: "owner/repo",
                  access: operation === "git-receive-pack" ? "write" : "read",
                },
              ],
            }),
            scope,
            allowedConnections: ["account-a"],
            blockedActions: ["*"],
            allowConnect: false,
          }),
        ]);
        expect(
          await (
            await oc.fetch(new URL("/api/runtime-tokens", endpoint), {
              headers: { authorization: `Bearer ${adminToken}` },
            })
          ).json(),
        ).toEqual([]);
      }
    }
  },
);

const discoveryPath = "/owner/repo.git/info/refs?service=git-upload-pack";
async function gitFixture(location?: string) {
  const oc = openConnectorFixture();
  const calls: string[] = [];
  const deployment = await prepareOpenConnector({
    endpoint,
    adminToken,
    issuerIdentity: "test-issuer",
    journalFiles: fixtureJournalFiles(),
    fetch: async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/openapi.json") return Response.json({ paths: providerSpec });
      if (url.pathname === "/api/runtime-tokens" && req.method === "POST") calls.push("mint");
      if (url.pathname.startsWith("/v1/git/")) {
        calls.push(url.pathname + url.search);
        return location
          ? new Response(null, { status: 301, headers: { location } })
          : new Response(null, { status: 403 });
      }
      return oc.fetch(req);
    },
  });
  const request = {
    method: "GET",
    path: discoveryPath,
    body: Buffer.alloc(0),
    signal: new AbortController().signal,
  };
  const dispatch = () =>
    forwardComputerGithub({
      deployment,
      route: "git",
      connection: {
        service: "github",
        scope: "p2:" + "a".repeat(64),
        id: "account-a",
        alias: "personal",
        principal: "123",
      },
      current: () => true,
      verify: async () => true,
      request,
    });
  return { request, dispatch, calls };
}
test.each(["..git", "...git", "r%2Fs.git", "repo.git/%2e%2e/repo.git"])(
  "refuses invalid repository %s before mint",
  async (repo) => {
    const { dispatch, request, calls } = await gitFixture();
    request.path = discoveryPath.replace("repo.git", repo);
    await expect(dispatch()).rejects.toThrow("Unsupported Git request");
    expect(calls).toEqual([]);
  },
);
const gitRoot = "/v1/git/github/account-a";
test.each([
  gitRoot + discoveryPath.replace("upload", "receive"),
  gitRoot + discoveryPath.replace("repo.git", "..git"),
  gitRoot + "/owner/repo.git/git-upload-pack",
  gitRoot + "-other" + discoveryPath,
])("refuses mismatched discovery redirect %s", async (location) => {
  const { dispatch } = await gitFixture(location);
  const r = await dispatch();
  expect(r.status).toBe(301);
  expect(r.headers?.location).toBeUndefined();
});
test("Git dispatch keeps the discovery operation used for the grant", async () => {
  const { dispatch, request, calls } = await gitFixture(gitRoot + discoveryPath);
  const result = dispatch();
  request.path = discoveryPath.replace("upload", "receive");
  expect((await result).headers?.location).toBe("https://github.com" + discoveryPath);
  expect(calls).toEqual(["mint", gitRoot + discoveryPath]);
});

const finalized = new FinalizationRegistry<() => void>((done) => done());
const watchCollection = (done: () => void) => finalized.register({}, done);
function collectGarbage() {
  setFlagsFromString("--expose-gc");
  const collect: () => void = runInNewContext("gc");
  return new Promise<void>((done) => {
    watchCollection(done);
    collect();
  });
}
const bodyWithoutResponse = async (url: string) => (await fetch(url)).body;
test("an upload-pack reply stays readable after the fetched response is garbage collected", async ({
  onTestFinished,
}) => {
  const [first, rest] = ["0008NAK\n", "pack".repeat(1024)];
  const type = "application/x-git-upload-pack-result";
  const open: ServerResponse[] = [];
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { "content-type": type }).write(first);
    open.push(res);
  });
  onTestFinished(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  await once(upstream.listen(0, "127.0.0.1"), "listening");
  const address = upstream.address();
  if (!address || typeof address === "string") throw Error("Expected a TCP fixture address");
  const origin = `http://127.0.0.1:${address.port}`;
  const oc = openConnectorFixture();
  const deployment = await prepareOpenConnector({
    endpoint,
    adminToken,
    issuerIdentity: "test-issuer",
    journalFiles: fixtureJournalFiles(),
    fetch: async (input, init) => {
      const req = new Request(input, init);
      const { pathname } = new URL(req.url);
      if (pathname === "/openapi.json") return Response.json({ paths: providerSpec });
      if (!pathname.startsWith("/v1/git/")) return oc.fetch(req);
      return fetch(origin + pathname, {
        method: req.method,
        body: await req.arrayBuffer(),
        signal: req.signal,
      });
    },
  });
  const reply = await forwardComputerGithub({
    deployment,
    route: "git",
    connection: {
      service: "github",
      scope: "p2:" + "a".repeat(64),
      id: "account-a",
      alias: "personal",
      principal: "123",
    },
    current: () => true,
    verify: async () => true,
    request: {
      method: "POST",
      path: "/owner/repo.git/git-upload-pack",
      body: Buffer.from("0000"),
      signal: new AbortController().signal,
    },
  });
  const unlocked = await bodyWithoutResponse(origin);
  const [upload, witness] = open;
  if (!upload || !witness || !reply.stream) throw Error("Expected two open replies and a stream");
  while (!witness.destroyed) await collectGarbage();
  expect(unlocked?.locked).toBe(false);
  upload.end(rest);
  expect(reply.status).toBe(200);
  expect((await buffer(reply.stream)).toString()).toBe(first + rest);
});
