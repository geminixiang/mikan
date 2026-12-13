import { expect, test } from "vitest";
import {
  forwardComputerGithub,
  prepareOpenConnector,
} from "../vault/connector-binding/transport.js";
import {
  adminToken,
  endpoint,
  fixtureJournalFiles,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";

const root = "/v1/git/github/{connection}/{owner}/{repo}/";
const binary = { schema: { type: "string", format: "binary" } };
const spec = Object.fromEntries(
  ["info/refs", "git-upload-pack", "git-receive-pack"].map((op) => {
    const discovery = op === "info/refs";
    const content = Object.fromEntries(
      (discovery ? ["git-upload-pack", "git-receive-pack"] : [op]).map((service) => [
        `application/x-${service}-${discovery ? "advertisement" : "result"}`,
        binary,
      ]),
    );
    return [root + op, { [discovery ? "get" : "post"]: { responses: { 200: { content } } } }];
  }),
);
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
    ownsStoredConnection: () => true,
    fetch: async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      const req = new Request(input, init),
        path = new URL(req.url).pathname;
      if (path === "/openapi.json") return Response.json({ paths: spec });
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
          allowedProxies: ["github", "github-git"],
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
  await expect(dispatch()).rejects.toThrow();
  current = false;
  await expect(dispatch()).rejects.toThrow();
  expect(mints).toBe(2);
  expect(calls).toBe(1);
  await prepareOpenConnector(config);
});
test.each([
  ["patched", spec, true],
  ["stock", {}, false],
  ["incomplete", { ...spec, [root + "git-receive-pack"]: {} }, false],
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
