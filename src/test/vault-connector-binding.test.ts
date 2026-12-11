import { expect, test, vi } from "vitest";
import {
  bindOpenConnector,
  retireLegacyOpenConnectorTokens,
  type ConnectorGrant,
} from "../vault/connector-binding/transport.js";
import {
  adminToken,
  endpoint,
  openConnectorFixture,
  ownerA,
  ownerB,
  rawAction,
} from "./fixtures/open-connector/dispatch.js";

const alice: ConnectorGrant = {
  version: "alice-1",
  connectionIds: [ownerA.id],
  actions: [{ id: "example.read", connectionName: ownerA.alias }],
};
const bob: ConnectorGrant = {
  version: "bob-1",
  connectionIds: [ownerB.id],
  actions: [{ id: "example.read", connectionName: ownerB.alias }],
};

function setup() {
  const oc = openConnectorFixture();
  let lastBearer = "";
  const fetch = vi.fn<typeof globalThis.fetch>(async (target, init) => {
    const request = new Request(target, init);
    if (request.url === endpoint) lastBearer = request.headers.get("authorization")!.slice(7);
    return oc.fetch(request);
  });
  return { oc, options: { endpoint, adminToken, fetch }, fetch, bearer: () => lastBearer };
}

test("channel, no enrolled connections, and no exact approved actions mint nothing", async () => {
  const { options, fetch } = setup();
  for (const currentGrant of [
    undefined,
    () => undefined,
    () => ({ ...alice, connectionIds: [] }),
    () => ({ ...alice, actions: [] }),
    () => ({ ...alice, actions: [{ id: "example.*", connectionName: ownerA.alias }] }),
  ]) {
    expect(await bindOpenConnector({ ...options, currentGrant })).toBeUndefined();
  }
  expect(fetch).not.toHaveBeenCalled();
});

test("only the owning account and the named action reach provider dispatch", async () => {
  const { options, oc, bearer } = setup();
  const a = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  const b = (await bindOpenConnector({ ...options, currentGrant: () => bob }))!;
  expect(a.actionIds).toEqual(["example.read"]);
  await expect(a.execute("example.read", { connectionName: ownerB.alias })).resolves.toMatchObject({
    ok: true,
    data: "alice",
  });
  const tokenA = bearer();
  const read = { actionId: "example.read" };
  for (const connectionName of [undefined, ownerB.alias, "missing"]) {
    await expect(rawAction(oc.fetch, tokenA, { ...read, connectionName })).resolves.toMatchObject({
      error: { code: "connection_not_allowed" },
    });
  }
  await expect(
    rawAction(oc.fetch, tokenA, { actionId: "example.write", connectionName: ownerA.alias }),
  ).resolves.toMatchObject({ error: { code: "action_not_allowed" } });
  await expect(b.execute("example.read", {})).resolves.toMatchObject({ data: "bob" });
  await expect(
    rawAction(oc.fetch, bearer(), { ...read, connectionName: ownerA.alias }),
  ).resolves.toMatchObject({ error: { code: "connection_not_allowed" } });
  expect(oc.dispatches).toEqual(["alice", "bob"]);
});

test("forget and grant replacement invalidate surviving handles before another dispatch", async () => {
  const { options, oc, bearer } = setup();
  for (const next of [undefined, { ...alice, version: "alice-2" }]) {
    let current: ConnectorGrant | undefined = alice;
    const handle = (await bindOpenConnector({ ...options, currentGrant: () => current }))!;
    await handle.execute("example.read", {});
    const token = bearer();
    current = next;
    await expect(handle.execute("example.read", {})).rejects.toThrow(
      "OpenConnector work is no longer authorized",
    );
    current = alice;
    await expect(handle.execute("example.read", {})).rejects.toThrow(
      "OpenConnector work is no longer authorized",
    );
    expect(
      await rawAction(oc.fetch, token, { actionId: "example.read", connectionName: ownerA.alias }),
    ).toBe(401);
  }
  expect(oc.dispatches).toEqual(["alice", "alice"]);
});

test("revocation during mint yields no usable handle", async () => {
  const { options, oc } = setup();
  let current: ConnectorGrant | undefined = alice;
  let token: string | undefined;
  const fetch: typeof globalThis.fetch = async (target, init) => {
    const response = await oc.fetch(target, init);
    if (init?.method === "POST") {
      const created = (await response.clone().json()) as { token: string };
      token = created.token;
      current = undefined;
    }
    return response;
  };
  expect(
    await bindOpenConnector({ ...options, fetch, currentGrant: () => current }),
  ).toBeUndefined();
  expect(
    await rawAction(oc.fetch, token!, { actionId: "example.read", connectionName: ownerA.alias }),
  ).toBe(401);
  expect(oc.dispatches).toEqual([]);
});

test("runtime/admin authorization never appears in the handle, MCP output or errors", async () => {
  const { options, oc, bearer, fetch } = setup();
  const handle = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  const result = await handle.execute("example.read", { echoSecrets: true });
  const canaries = [adminToken, bearer()];
  for (const canary of canaries) expect(JSON.stringify({ handle, result })).not.toContain(canary);
  await expect(handle.execute("example.write", {})).rejects.toThrow(
    "OpenConnector action is not approved",
  );
  fetch.mockResolvedValueOnce(new Response(canaries.join(" "), { status: 500 }));
  await expect(handle.execute("example.read", {})).rejects.toThrow(
    /^OpenConnector MCP request failed \(HTTP 500\)$/,
  );
  fetch.mockResolvedValueOnce(new Response(canaries.join(" "), { status: 200 }));
  await expect(handle.execute("example.read", {})).rejects.toThrow(
    /^OpenConnector MCP request failed$/,
  );
  await handle.revoke();
  expect(
    await rawAction(oc.fetch, bearer(), { actionId: "example.read", connectionName: ownerA.alias }),
  ).toBe(401);
});

test("offline cutover revokes historical broad Mikan tokens without touching other deployments' tokens", async () => {
  const { options, oc } = setup();
  const old = oc.mint({ name: "mikan:slack:T1:C2" }).token;
  const oldGithub = oc.mint({
    name: "mikan:github:GH_acme_widgets_42",
    allowedConnections: [],
  }).token;
  const other = oc.mint({ name: "unrelated:agent" }).token;
  const request = { actionId: "example.read", connectionName: ownerB.alias };
  await expect(rawAction(oc.fetch, old, request)).resolves.toMatchObject({ data: "bob" });
  await expect(retireLegacyOpenConnectorTokens(options)).resolves.toBe(2);
  await expect(rawAction(oc.fetch, old, request)).resolves.toBe(401);
  await expect(rawAction(oc.fetch, oldGithub, request)).resolves.toBe(401);
  await expect(rawAction(oc.fetch, other, request)).resolves.toMatchObject({ data: "bob" });
});

test("a split SSE credential canary is filtered before any model result is available", async () => {
  const { options, bearer, fetch } = setup();
  const handle = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  await handle.execute("example.read", {});
  const token = bearer();
  const frame = `event: message\r\ndata: ${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: {
      structuredContent: {
        ok: true,
        data: {
          headers: { "Some-custom-key": "provider-header-secret" },
          echo: token,
          value: "safe-result",
        },
      },
    },
  })}\r\n\r\n`;
  const split = frame.indexOf(token) + 7;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode(frame.slice(0, split)));
      controller.enqueue(encoder.encode(frame.slice(split)));
      controller.close();
    },
  });
  fetch.mockResolvedValueOnce(
    new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
  );
  await expect(handle.execute("example.read", {})).resolves.toEqual({
    ok: true,
    data: { echo: "[redacted]", value: "safe-result" },
  });
});

test("an upstream token missing its requested scope is revoked instead of loaded", async () => {
  const { options, oc } = setup();
  let broadToken = "";
  options.fetch.mockImplementationOnce(async (_url, init) => {
    const { name } = JSON.parse(String(init?.body)) as { name: string };
    const broad = oc.mint({ name, allowedActions: ["example.read"] });
    broadToken = broad.token;
    return Response.json(broad);
  });
  await expect(bindOpenConnector({ ...options, currentGrant: () => alice })).rejects.toThrow(
    "did not issue the requested scoped token",
  );
  expect(broadToken).not.toBe("");
  expect(await rawAction(oc.fetch, broadToken, { actionId: "example.read" })).toBe(401);
  expect(oc.dispatches).toEqual([]);
});

test("oversize requests do not dispatch and oversize replies are cancelled before release", async () => {
  const { options, oc, fetch } = setup();
  const handle = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  await expect(handle.execute("example.read", { text: "a".repeat(300_000) })).rejects.toThrow(
    "effect is too large",
  );
  expect(oc.dispatches).toEqual([]);
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel,
  });
  fetch.mockResolvedValueOnce(new Response(body));
  await expect(handle.execute("example.read", {})).rejects.toThrow("MCP request failed");
  expect(cancel).toHaveBeenCalledOnce();
});

test("credential-bearing requests refuse redirects", async () => {
  const { options, fetch } = setup();
  const handle = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  fetch.mockResolvedValueOnce(Response.redirect("https://example.com/mcp", 307));
  await expect(handle.execute("example.read", {})).rejects.toThrow("HTTP 307");
  await handle.revoke();
  expect(fetch.mock.calls.map(([, init]) => init?.redirect)).toEqual(["error", "error", "error"]);
});
