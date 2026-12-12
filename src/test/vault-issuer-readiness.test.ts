import { expect, test } from "vitest";
import { prepareOpenConnector } from "../vault/connector-binding/transport.js";
import {
  adminToken,
  fixtureJournalFiles,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";
const endpoint = "http://127.0.0.1:48701/mcp";
const virtuals = Array.from({ length: 32 }, (_, i) => ({
  id: `public${i}:default`,
  service: `public${i}`,
  connectionName: "default",
  authType: "no_auth",
  configured: true,
  virtual: true,
  default: true,
}));
test.each(["/v1/actions", "/v1/git/"])(
  "one route returning a non-401 fences startup: %s",
  async (prefix) => {
    for (const status of [200, 302, 403, 404, 500]) {
      const oc = openConnectorFixture();
      let hits = 0;
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const req = new Request(input, init);
        if (new URL(req.url).pathname.startsWith(prefix) && !req.headers.has("authorization")) {
          hits++;
          expect(req.redirect).toBe("error");
          return new Response(null, { status });
        }
        return oc.fetch(req);
      };
      await expect(
        prepareOpenConnector({
          issuerIdentity: "fixture",
          endpoint,
          adminToken,
          fetch,
          journalFiles: fixtureJournalFiles(),
        }),
      ).rejects.toThrow(/authentication/);
      expect(hits).toBe(1);
      expect(oc.dispatches).toEqual([]);
    }
  },
);
test("a departed provider invisible in the catalog still blocks startup", async () => {
  const f = issuer(0, () => virtuals, [{ id: "leftover", service: "removed" }]);
  await expect(f.start()).rejects.toThrow();
  expect(f.posts()).toBe(0);
});
function issuer(tokens: number, inventory: () => unknown, managed?: unknown[]) {
  const oc = openConnectorFixture();
  for (let i = 0; i < tokens; i++) oc.mint({ name: `legacy-${i}` });
  let posts = 0;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/runtime-tokens" && init?.method === "POST") posts++;
    if (path === "/v1/connections")
      return Response.json({
        success: true,
        data:
          managed ??
          (inventory() as unknown[]).filter(
            (row) => !virtuals.includes(row as (typeof virtuals)[number]),
          ),
      });
    if (path === "/api/connections") return Response.json(inventory());
    return oc.fetch(url, init);
  };
  return {
    start: () =>
      prepareOpenConnector({
        issuerIdentity: "test-issuer",
        endpoint,
        adminToken,
        fetch,
        journalFiles: fixtureJournalFiles(),
      }),
    posts: () => posts,
    dispatches: oc.dispatches,
  };
}
test.each([
  [52, 15],
  [1, 0],
  [0, 1],
])(
  "startup denies %i unscoped tokens and %i stored connections alongside virtual defaults",
  async (tokens, connections) => {
    const f = issuer(tokens, () => [
      ...virtuals,
      ...Array.from({ length: connections }, (_, i) => ({
        id: `legacy-${i}`,
        connectionName: `legacy-${i}`,
        service: "sentry",
        authType: "oauth2",
        configured: true,
        virtual: false,
        default: true,
      })),
    ]);
    await expect(f.start()).rejects.toThrow();
    expect(f.posts()).toBe(0);
    expect(f.dispatches).toEqual([]);
  },
);
test("virtual no-auth defaults are not stored connections and are re-inventoried after probing", async () => {
  let reads = 0;
  const f = issuer(0, () => {
    reads++;
    return virtuals;
  });
  await f.start();
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(f.posts()).toBe(0);
  expect(f.dispatches).toEqual([]);
});
test.each([
  { virtual: false },
  { authType: "api_key" },
  { default: false },
  { scope: "p2:unexpected" },
  { id: "other" },
])("no-auth inventory exception does not hide a noncanonical row: %j", async (change) => {
  const f = issuer(0, () => [{ ...virtuals[0], ...change }]);
  await expect(f.start()).rejects.toThrow();
  expect(f.posts()).toBe(0);
  expect(f.dispatches).toEqual([]);
});
