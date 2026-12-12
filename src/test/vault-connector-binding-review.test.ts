import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, expect, test, vi } from "vitest";
import { createOpenConnectorSelection } from "../vault/connector-binding.js";
import { prepareOpenConnector } from "../vault/connector-binding/transport.js";
import {
  fixtureJournalFiles,
  adminToken,
  endpoint,
  openConnectorFixture,
  ownerA,
  ownerB,
  rawAction,
} from "./fixtures/open-connector/dispatch.js";

const grant = {
  ownerScope: "p2:" + "a".repeat(64),
  version: "1",
  connectionIds: [ownerA.id, ownerB.id],
  actions: [
    {
      id: "example.read",
      connectionId: ownerA.id,
      connectionName: ownerA.alias,
      output: { principal: ["alice"] },
    },
    { id: "example.write", connectionId: ownerB.id, connectionName: ownerB.alias },
  ],
} as const;

function setup(independentAuth = true) {
  const oc = openConnectorFixture(independentAuth);
  const stateDir = mkdtempSync(join(tmpdir(), "mikan-oc-review-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const issued = new Map<string, string>();
  const switches = { loseMintResponse: false, failDelete: 0 };
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    if (init?.method === "DELETE" && switches.failDelete === 200)
      return Response.json({ id: new URL(String(url)).pathname.split("/").at(-1), revoked: true });
    if (init?.method === "DELETE" && switches.failDelete)
      return new Response(null, { status: switches.failDelete });
    if (!String(url).endsWith("/api/runtime-tokens") || init?.method !== "POST")
      return oc.fetch(url, init);
    const { name } = JSON.parse(String(init.body)) as { name: string };
    const file = readdirSync(stateDir).find((entry) => entry.endsWith(".json"));
    expect(file && readFileSync(join(stateDir, file), "utf8")).toContain(name);
    const response = await oc.fetch(url, init);
    const { token } = (await response.clone().json()) as { token: string };
    issued.set(name, token);
    if (switches.loseMintResponse) throw new Error("response lost after commit");
    return response;
  });
  const config = {
    issuerIdentity: "test-issuer",
    endpoint,
    adminToken,
    fetch,
    journalFiles: fixtureJournalFiles(stateDir),
  };
  const bind = async () => {
    const deployment = await prepareOpenConnector(config);
    const work = Object.freeze({});
    const effect = Object.freeze({});
    const selection = createOpenConnectorSelection({
      deployment,
      work,
      currentGrant: () => grant,
      claimEffect: (candidate) => (candidate === effect ? { input: {} } : undefined),
    });
    return { ...selection, work, effect };
  };
  return { bind, config, oc, switches, issued, fetch };
}

test("replacement issuer on the same URL cannot receive orphan reconciliation", async () => {
  const { bind, config, fetch, oc } = setup();
  const { work, port } = await bind();
  await port.select(work);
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
    const { work, port, revoke } = await bind();
    switches.loseMintResponse = failure === "lost mint response";
    switches.failDelete =
      failure === "crash"
        ? 0
        : failure === "false delete 404"
          ? 404
          : failure === "false delete 200"
            ? 200
            : 500;
    if (switches.loseMintResponse) await expect(port.select(work)).rejects.toThrow();
    else {
      await port.select(work);
      if (switches.failDelete) await expect(revoke()).rejects.toThrow();
    }
    const token = [...issued.values()][0]!;
    expect(token).toBeDefined();
    expect(await rawAction(oc.fetch, token, rawRead)).toMatchObject({ ok: true });
    switches.failDelete = 0;
    await prepareOpenConnector(config);
    expect(await rawAction(oc.fetch, token, rawRead)).toBe(401);
    expect(oc.dispatches).toEqual(["alice"]);
  });
}

test("refuses open MCP and an unproven deployment with pre-existing runtime records", async () => {
  const { config, oc, fetch } = setup(false);
  await expect(prepareOpenConnector(config)).rejects.toThrow(/runtime authentication/i);
  oc.mint({ name: "unrelated" });
  await expect(prepareOpenConnector(config)).rejects.toThrow(/zero stored runtime tokens/i);
  expect(
    fetch.mock.calls.some(
      ([url, init]) => String(url).endsWith("/api/runtime-tokens") && init?.method === "POST",
    ),
  ).toBe(false);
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
  const { work, port } = await bind();
  switches.loseMintResponse = true;
  await expect(port.select(work)).rejects.toThrow(/token administration failed/);
  const token = [...issued.values()][0]!;
  expect(token).toBeDefined();
  expect(await rawAction(oc.fetch, token, rawRead)).toBe(401);
});

test("bind refuses MCP that becomes open after the zero-token startup check", async () => {
  const { bind, oc, issued } = setup();
  const { work, port } = await bind();
  oc.settings.independentAuth = false;
  await expect(port.select(work)).rejects.toThrow(/runtime authentication/i);
  expect(issued.size).toBe(0);
});

test("restart rechecks independent auth after removing records that masked configuration drift", async () => {
  const { bind, config, oc, issued } = setup();
  const { work, port } = await bind();
  await port.select(work);
  oc.settings.independentAuth = false;
  await expect(prepareOpenConnector(config)).rejects.toThrow(/runtime authentication/i);
  expect(issued.size).toBe(2);
  expect(oc.dispatches).toEqual([]);
});

test("a missing inventory record does not erase an intent for a delayed commit", async () => {
  const { bind, config, fetch, oc } = setup();
  const { work, port } = await bind();
  let delayedRequest: Request | undefined;
  fetch.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/api/runtime-tokens") && init?.method === "POST") {
      delayedRequest = new Request(url, init);
      throw new Error("transport lost response");
    }
    return oc.fetch(url, init);
  });
  await expect(port.select(work)).rejects.toThrow();
  await expect(prepareOpenConnector(config)).rejects.toThrow(/unresolved mint intent/);
  const delayed = await oc.fetch(delayedRequest!);
  const { token } = (await delayed.json()) as { token: string };
  await prepareOpenConnector(config);
  expect(await rawAction(oc.fetch, token, rawRead)).toBe(401);
});

test("provider-only header and diagnostic shapes never appear in the selected action's model output", async () => {
  const { bind, oc } = setup();
  const { work, port, effect } = await bind();
  const { boundActions } = await port.select(work);
  const secret = "provider-only-canary";
  oc.settings.output = {
    principal: "alice",
    debug: `Auth: ${secret}`,
    pairs: [{ name: "x-custom", value: secret }],
    "X-Custom": secret,
  };
  const modelAndTranscript = [await boundActions[0]!.invoke(effect)];
  expect(modelAndTranscript).toEqual([{ outcome: "ok", text: '{"principal":"alice"}' }]);
  oc.settings.output = { principal: secret };
  modelAndTranscript.push(await boundActions[0]!.invoke(effect));
  expect(modelAndTranscript[1]?.outcome).toBe("unknown");
  expect(JSON.stringify(modelAndTranscript)).not.toContain(secret);
});

test("an alias remap to another enrolled account cannot reach provider dispatch", async () => {
  const { bind, oc } = setup();
  const { work, port, effect } = await bind();
  const { boundActions } = await port.select(work);
  oc.accounts.splice(0, 2, { ...ownerB, alias: ownerA.alias });
  expect(await boundActions[0]!.invoke(effect)).toMatchObject({ outcome: "denied" });
  expect(oc.dispatches).toEqual([]);
});
