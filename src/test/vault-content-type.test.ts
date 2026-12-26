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

async function issuer(route: string, response: Response) {
  const oc = openConnectorFixture();
  return prepareOpenConnector({
    endpoint,
    adminToken,
    issuerIdentity: "test-issuer",
    journalFiles: fixtureJournalFiles(),
    fetch: async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path === "/openapi.json") return Response.json({ paths: githubGitSpec });
      if (path === route) return response;
      return oc.fetch(req);
    },
  });
}
const sse = "text/event-stream";
test.each([
  [sse, "data: []"],
  [sse, "data: []\r"],
  [sse, "\uFEFFdata: []\n\n"],
  [sse, ": note\rdata: [\rdata: ]\r\r"],
  [sse, "event: message\r\ndata: [\r\ndata: ]\r\n\r\n"],
  ["Text/Event-Stream; charset=UTF-8", "data: []\n\n"],
  ["application/json", "[]"],
])("reads one bounded OC response: %s %j", async (type, body) => {
  const oc = await issuer(
    "/api/oauth/configs",
    new Response(body, { headers: { "content-type": type } }),
  );
  expect(await oc.localOAuthServices()).toEqual([]);
});

test.each([
  ["text/event-stream-preview", "data: []\n\n"],
  [sse, ": comment\n\n"],
  [sse, "data: []\n\ndata: []"],
  [sse, "data: []\r\rdata: []\r\r"],
  [sse, "data: []\n\ndata\n\n"],
])("rejects ambiguous or missing OC events: %s %j", async (type, body) => {
  const oc = await issuer(
    "/api/oauth/configs",
    new Response(body, { headers: { "content-type": type } }),
  );
  await expect(oc.localOAuthServices()).rejects.toThrow("OpenConnector OAuth services failed");
});

async function github(response: Response) {
  const deployment = await issuer("/v1/proxy/github", response);
  return forwardComputerGithub({
    deployment,
    route: "api",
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
      method: "GET",
      path: "/user",
      body: Buffer.alloc(0),
      signal: new AbortController().signal,
    },
  });
}
test.each([
  ["Application/JSON; charset=utf-8", '"value"'],
  ["application/vnd.github+json", '"value"'],
  ["application/json-seq", "value"],
  ['text/plain; hint="application/json"', "value"],
  ["bogus", "value"],
])("GitHub strings respect the media type, not substrings: %s", async (type, expected) => {
  const reply = await github(
    Response.json({
      success: true,
      data: { status: 200, data: "value", headers: { "content-type": type } },
    }),
  );
  expect(reply.body.toString()).toBe(expected);
});
test.each([
  ["Application/JSON; charset=utf-8", 403],
  ['text/html; hint="application/json"', 502],
  ["application/json-seq", 502],
] as const)("GitHub OC errors require application/json: %s", async (type, status) => {
  const reply = await github(
    Response.json(
      { success: false, data: { status: 403 } },
      { status: 502, headers: { "content-type": type } },
    ),
  );
  expect(reply.status).toBe(status);
});
