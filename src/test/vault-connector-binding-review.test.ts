import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, expect, test, vi } from "vitest";
import { bindOwnerMcp, prepareOpenConnector } from "../vault/connector-binding/transport.js";
import {
  fixtureJournalFiles,
  adminToken,
  endpoint,
  openConnectorFixture,
  ownerA,
  ownerB,
  rawAction,
} from "./fixtures/open-connector/dispatch.js";

function setup(independentAuth = true) {
  const oc = openConnectorFixture(independentAuth);
  const stateDir = mkdtempSync(join(tmpdir(), "mikan-oc-review-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const issued = new Map<string, string>();
  const switches = { loseMintResponse: false, failDelete: 0 };
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (String(url).endsWith("/openapi.json")) {
      const schema = { properties: { expectedAccounts: { type: "array" } } };
      const schemas = { RuntimeTokenCreateRequest: schema, RuntimeTokenSummary: schema };
      return Response.json({ components: { schemas } });
    }
    if (init?.method === "DELETE" && issued.size > 1 && switches.failDelete === 200)
      return Response.json({ id: new URL(String(url)).pathname.split("/").at(-1), revoked: true });
    if (init?.method === "DELETE" && issued.size > 1 && switches.failDelete)
      return new Response(null, { status: switches.failDelete });
    if (!String(url).endsWith("/api/runtime-tokens") || init?.method !== "POST")
      return oc.fetch(url, init);
    const { name } = JSON.parse(String(init.body)) as { name: string };
    const file = readdirSync(stateDir).find((entry) => entry.endsWith(".json"));
    expect(file && readFileSync(join(stateDir, file), "utf8")).toContain(name);
    const response = await oc.fetch(url, init);
    const { token } = (await response.clone().json()) as { token: string };
    issued.set(name, token);
    if (switches.loseMintResponse && issued.size > 1) throw new Error("response lost after commit");
    return response;
  });
  const config = {
    issuerIdentity: "test-issuer",
    endpoint,
    adminToken,
    fetch,
    journalFiles: fixtureJournalFiles(stateDir),
  };
  const bind = async (
    eligible: Parameters<typeof bindOwnerMcp>[4] = (apps) => apps.map((app) => app.id),
  ) => {
    const deployment = await prepareOpenConnector(config);
    oc.settings.apps = (scope) => [{ scope, id: ownerA.id, service: "example", status: "active" }];
    return () =>
      bindOwnerMcp(
        deployment,
        "p2:" + "a".repeat(64),
        () => true,
        new AbortController().signal,
        eligible,
      );
  };
  return { bind, config, oc, switches, issued, fetch };
}

test.each([
  { signed: true, ambiguous: false },
  { signed: false, ambiguous: false },
  { signed: true, ambiguous: true },
  { signed: false, ambiguous: true },
])("owner guides and actions use only a sole signed alias (%j)", async ({ signed, ambiguous }) => {
  const { bind, oc } = setup();
  const eligible = ambiguous ? [ownerA, ownerB] : [ownerA];
  const select = await bind(() =>
    eligible.map(({ id, alias, principal }) =>
      signed ? { connectionId: id, accountId: principal, alias } : id,
    ),
  );
  oc.settings.apps = (scope) =>
    [ownerA, ownerB].map(({ id, alias }) => ({
      scope,
      id,
      alias: signed ? undefined : alias,
      service: "sentry",
      authType: "oauth2",
      status: "active",
    }));
  const lease = await select();
  if (!lease) throw Error("Missing owner client");
  onTestFinished(lease.revoke);
  const call = async (name: string, connectionName?: unknown) => {
    const args = { actionId: "sentry.list_organization_integrations", connectionName, input: {} };
    const params = { name, arguments: args };
    const reply = await lease.post(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
    );
    return reply.json();
  };
  const expected =
    ambiguous || !signed ? { ok: false, error: { code: "connection_required" } } : { ok: true };
  for (const name of ["get_action_guide", "execute_action"]) {
    for (const invalid of [null, "", " ", false])
      expect(await call(name, invalid)).toMatchObject({
        result: { structuredContent: { ok: false, error: { code: "connection_required" } } },
      });
    expect(await call(name)).toMatchObject({ result: { structuredContent: expected } });
  }
  expect(oc.dispatches).toEqual(signed && !ambiguous ? ["alice"] : []);
  await call("execute_action", ownerB.alias);
  expect(oc.dispatches).toEqual(ambiguous ? ["bob"] : signed ? ["alice"] : []);
});

test.each(["throw", "deny"])(
  "discarded MCP replies leave no unread body on %s",
  async (failure) => {
    const { bind, oc } = setup();
    const upstream = Response.json({ jsonrpc: "2.0", id: 1, result: { content: [] } });
    const select = await bind((apps) => {
      if (!upstream.bodyUsed) return apps.map((app) => app.id);
      if (failure === "throw") throw Error("inspection failed");
      return [];
    });
    const lease = await select();
    if (!lease) throw Error("Missing owner client");
    oc.replies.push(upstream);
    try {
      await expect(
        lease.post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} })),
      ).rejects.toThrow(failure === "throw" ? "inspection failed" : "no longer verified");
      expect(upstream.bodyUsed).toBe(true);
      expect(upstream.body?.locked).toBe(false);
    } finally {
      await lease.revoke();
    }
  },
);

test("replacement issuer on the same URL cannot receive orphan reconciliation", async () => {
  const { bind, config, fetch, oc } = setup();
  const select = await bind();
  await select();
  fetch.mockClear();
  const replaced = { ...config, issuerIdentity: "replacement-issuer" };
  await expect(prepareOpenConnector(replaced)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  expect(oc.dispatches).toEqual([]);
});
const rawRead = { actionId: "example.read", connectionName: ownerA.alias };

for (const failure of [
  "crash",
  "lost mint response",
  "failed delete",
  "false delete 404",
  "false delete 200",
] as const) {
  test(`restart revokes the issued bearer after ${failure}`, async () => {
    const { bind, config, oc, switches, issued } = setup();
    const select = await bind();
    switches.loseMintResponse = failure === "lost mint response";
    switches.failDelete =
      failure === "crash"
        ? 0
        : failure === "false delete 404"
          ? 404
          : failure === "false delete 200"
            ? 200
            : 500;
    if (switches.loseMintResponse) await expect(select()).rejects.toThrow();
    else {
      const lease = await select();
      if (switches.failDelete) await expect(lease!.revoke()).rejects.toThrow();
    }
    const token = [...issued.values()].at(-1)!;
    expect(token).toBeDefined();
    expect(await rawAction(oc.fetch, token, rawRead)).toMatchObject({ ok: true });
    switches.failDelete = 0;
    await prepareOpenConnector(config);
    expect(await rawAction(oc.fetch, token, rawRead)).toBe(401);
    expect(oc.dispatches).toEqual(["alice"]);
  });
}

test("does not mint or delete unrelated tokens during startup", async () => {
  const { config, oc, fetch } = setup(false);
  await expect(prepareOpenConnector(config)).rejects.toThrow(/runtime authentication/i);
  const { record } = oc.mint({ name: "unrelated" });
  await expect(prepareOpenConnector(config)).resolves.toBeDefined();
  expect(
    fetch.mock.calls.some(
      ([url, init]) => String(url).endsWith("/api/runtime-tokens") && init?.method === "POST",
    ),
  ).toBe(false);
  const inventory = await oc.fetch(new URL("/api/runtime-tokens", endpoint), {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  expect(await inventory.json()).toContainEqual(record);
  expect(oc.dispatches).toEqual([]);
});

test("a 401 from an administrative path cannot prove that the actual MCP handler is protected", async () => {
  const { config, fetch, oc } = setup(false);
  await expect(
    prepareOpenConnector({ ...config, endpoint: new URL("/api/runtime-policy", endpoint).href }),
  ).rejects.toThrow(/must target \/mcp/);
  expect(fetch).not.toHaveBeenCalled();
  expect(oc.dispatches).toEqual([]);
});

test("startup requires rejection of an invalid bearer, not just a missing Authorization header", async () => {
  const { config, oc, fetch, issued } = setup(false);
  const probes: (string | null)[] = [];
  fetch.mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v1/actions" || path.startsWith("/v1/git/"))
      return new Response(null, { status: 401 });
    if (String(url) !== endpoint) return oc.fetch(url, init);
    const auth = new Headers(init?.headers).get("authorization");
    probes.push(auth);
    return auth ? oc.fetch(url, init) : new Response(null, { status: 401 });
  });
  await expect(prepareOpenConnector(config)).rejects.toThrow(/runtime authentication/i);
  expect(probes).toEqual([null, expect.stringMatching(/^Bearer oct_invalid-/)]);
  expect(issued.size).toBe(0);
});

test("a lost mint reply revokes the bearer before the bind rejects when the issuer is reachable", async () => {
  const { bind, oc, switches, issued } = setup();
  const select = await bind();
  switches.loseMintResponse = true;
  await expect(select()).rejects.toThrow(/token administration failed/);
  const token = [...issued.values()].at(-1)!;
  expect(token).toBeDefined();
  expect(await rawAction(oc.fetch, token, rawRead)).toBe(401);
});

test("restart rechecks independent auth after removing records that masked configuration drift", async () => {
  const { bind, config, oc, issued } = setup();
  const select = await bind();
  await select();
  oc.settings.independentAuth = false;
  await expect(prepareOpenConnector(config)).rejects.toThrow(/runtime authentication/i);
  expect(issued.size).toBe(2);
  expect(oc.dispatches).toEqual([]);
});

test("a missing inventory record does not erase an intent for a delayed commit", async () => {
  const { bind, config, fetch, oc } = setup();
  const select = await bind();
  let delayedRequest: Request | undefined;
  fetch.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/api/runtime-tokens") && init?.method === "POST") {
      delayedRequest = new Request(url, init);
      throw new Error("transport lost response");
    }
    return oc.fetch(url, init);
  });
  await expect(select()).rejects.toThrow();
  await expect(prepareOpenConnector(config)).rejects.toThrow(/unresolved mint intent/);
  const delayed = await oc.fetch(delayedRequest!);
  const { token } = (await delayed.json()) as { token: string };
  await prepareOpenConnector(config);
  expect(await rawAction(oc.fetch, token, rawRead)).toBe(401);
});
