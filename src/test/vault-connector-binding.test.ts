import { isRecord } from "../unknown-values.js";
import { expect, test, vi } from "vitest";
import {
  bindOpenConnector,
  bindPublicTopStories,
  prepareOpenConnector,
  retireLegacyOpenConnectorTokens,
  type ConnectorGrant,
} from "../vault/connector-binding/transport.js";
import {
  adminToken,
  endpoint,
  fixtureJournalFiles,
  openConnectorFixture,
  ownerA,
  ownerB,
  rawAction,
} from "./fixtures/open-connector/dispatch.js";

import { issuerRefusal, issuerReadinessRecorder } from "../cli/doctor.js";
const publicProof = { current: () => true, verify: async () => true };
const alice: ConnectorGrant = {
  ownerScope: "p2:" + "a".repeat(64),
  version: "alice-1",
  connectionIds: [ownerA.id],
  actions: [
    {
      id: "example.read",
      connectionId: ownerA.id,
      connectionName: ownerA.alias,
      output: { principal: ["alice"] },
    },
  ],
};
const bob: ConnectorGrant = {
  ownerScope: "p2:" + "b".repeat(64),
  version: "bob-1",
  connectionIds: [ownerB.id],
  actions: [
    {
      id: "example.read",
      connectionId: ownerB.id,
      connectionName: ownerB.alias,
      output: { principal: ["bob"] },
    },
  ],
};

test.each([
  "gmail.fetch_emails",
  "googlecalendar.get_event",
  "googledrive.files.export",
  "github.search_code",
  "github.list_pull_request_files",
  "sentry.get_issue",
  "google_bigquery.start_query_job",
  "metabase.call_tool",
  "sentry.surprise",
])("an exact ID alone cannot mint a personal capability for %s", async (id) => {
  const { options, fetch } = await setup();
  fetch.mockClear();
  const grant = { ...alice, actions: [{ ...alice.actions[0]!, id }] };
  expect(await bindOpenConnector({ ...options, currentGrant: () => grant })).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

test("HTTP inventory refusal never claims the issuer is dirty", async () => {
  const oc = openConnectorFixture();
  const config = {
    issuerIdentity: "fixture",
    endpoint,
    adminToken,
    journalFiles: fixtureJournalFiles(),
    fetch: async (u: Parameters<typeof fetch>[0], i?: RequestInit) =>
      String(u).includes("/api/runtime-tokens")
        ? new Response("private provider detail", { status: 503 })
        : oc.fetch(u, i),
  };
  try {
    await prepareOpenConnector(config);
    throw Error("unexpected successful preparation");
  } catch (error) {
    expect(issuerRefusal(error)).toBe("inventoryUnavailable");
  }
});
test("a throwing stopped diagnostic cannot strand an outstanding scoped lease", async () => {
  const { options, oc } = await setup();
  const handle = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  const inventory = async () =>
    (
      await oc.fetch(endpoint.replace("/mcp", "/api/runtime-tokens"), {
        headers: { authorization: "Bearer " + adminToken },
      })
    ).json();
  expect(await inventory()).toHaveLength(1);
  const record = issuerReadinessRecorder(() => {
    throw Error("private filesystem detail");
  });
  const { message: result } = record("stopped");
  await handle.revoke();
  expect(await inventory()).toEqual([]);
  expect(result).toMatch(/could not persist/i);
  expect(result).not.toContain("private filesystem detail");
});
test("do not publish a selection or leave a mint when pinned metadata is unavailable", async () => {
  const { options, fetch, oc } = await setup();
  const id = "sentry.list_organization_integrations";
  fetch.mockImplementation((u, i) =>
    String(u).endsWith("/v1/actions/" + id)
      ? Promise.resolve(new Response(null, { status: 404 }))
      : oc.fetch(u, i),
  );
  const grant = { ...alice, actions: [{ ...alice.actions[0]!, id }] };
  await expect(bindOpenConnector({ ...options, currentGrant: () => grant })).rejects.toThrow(
    "metadata changed",
  );
  expect(oc.dispatches).toEqual([]);
  const inventory = await oc.fetch(endpoint.replace("/mcp", "/api/runtime-tokens"), {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  expect(await inventory.json()).toEqual([]);
});

test("Vault rejects an expanded Sentry configuration request even in a claimed input", async () => {
  const { options, oc } = await setup();
  const id = "sentry.list_organization_integrations";
  const grant = { ...alice, actions: [{ ...alice.actions[0]!, id, output: {} }] };
  const handle = (await bindOpenConnector({ ...options, currentGrant: () => grant }))!;
  await expect(
    handle.execute(id, { organizationIdOrSlug: "acme", includeConfig: true }),
  ).rejects.toThrow();
  expect(oc.dispatches).toEqual([]);
  await handle.revoke();
});

test.each(["inputSchema", "outputSchema", "requiredScopes", "operationType", "service"])(
  "metadata %s drift after selection denies before claiming work",
  async (field) => {
    const { options, fetch, oc } = await setup();
    const id = "sentry.list_organization_integrations";
    const grant = { ...alice, actions: [{ ...alice.actions[0]!, id, output: {} }] };
    const handle = (await bindOpenConnector({ ...options, currentGrant: () => grant }))!;
    await expect(handle.execute(id, { organizationIdOrSlug: "acme" })).resolves.toMatchObject({
      ok: true,
    });
    fetch.mockImplementation(async (url, init) => {
      const response = await oc.fetch(url, init);
      if (!String(url).endsWith("/v1/actions/" + id)) return response;
      const detail = await response.json();
      if (!isRecord(detail) || !isRecord(detail.data)) throw Error("Missing fixture metadata");
      const previous = detail.data[field];
      detail.data[field] =
        isRecord(previous) && field.endsWith("Schema")
          ? { ...previous, description: "changed" }
          : "changed";
      return Response.json(detail);
    });
    const claim = vi.fn(() => ({ input: { organizationIdOrSlug: "acme" } }));
    await expect(handle.executeClaimed(id, claim)).rejects.toThrow("read metadata changed");
    expect(claim).not.toHaveBeenCalled();
    expect(oc.dispatches).toEqual(["alice"]);
    await handle.revoke();
  },
);

test("cancelling a late mint invalidates its bearer but not a sibling owner", async () => {
  const { options, fetch, oc } = await setup();
  const sibling = (await bindOpenConnector({ ...options, currentGrant: () => bob }))!;
  let startMint!: () => void,
    release!: () => void,
    bearer = "";
  const entered = new Promise<void>((resolve) => {
    startMint = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  fetch.mockImplementation(async (url, init) => {
    if (!String(url).endsWith("/api/runtime-tokens") || init?.method !== "POST")
      return oc.fetch(url, init);
    startMint();
    await held;
    const reply = await oc.fetch(url, init);
    const body = await reply.clone().json();
    if (!isRecord(body) || typeof body.token !== "string") throw Error("Missing fixture mint");
    bearer = body.token;
    return reply;
  });
  const caller = new AbortController();
  const binding = bindOpenConnector({
    ...options,
    currentGrant: () => alice,
    signal: caller.signal,
  });
  try {
    await entered;
    caller.abort();
    const other = sibling.execute("example.read", {});
    release();
    await expect(binding).rejects.toThrow();
    expect(Boolean(bearer)).toBe(true);
    expect(await rawAction(oc.fetch, bearer, { actionId: "example.read", input: {} })).toBe(401);
    await expect(other).resolves.toEqual({ ok: true, data: { principal: "bob" } });
    expect(oc.dispatches).toEqual(["bob"]);
    expect(options.deployment.fence.aborted).toBe(false);
  } finally {
    release();
    await sibling.revoke();
  }
});
test.each(["unknown token", "unknown connection", "unconfirmed revoke"])(
  "an existing sibling cannot dispatch after %s",
  async (change) => {
    const { oc, fetch, options } = await setup();
    const a = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!,
      b = (await bindOpenConnector({ ...options, currentGrant: () => bob }))!;
    if (change === "unknown token") oc.mint({ name: "unexpected" });
    else if (change === "unknown connection")
      fetch.mockImplementation((url, init) =>
        String(url).endsWith("/v1/connections")
          ? Promise.resolve(Response.json({ success: true, data: [{ id: "foreign" }] }))
          : oc.fetch(url, init),
      );
    else {
      fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
      await expect(a.revoke()).rejects.toThrow();
    }
    await expect(b.execute("example.read", {})).rejects.toThrow();
    expect(oc.dispatches).toEqual([]);
    await expect(bindOpenConnector({ ...options, currentGrant: () => alice })).rejects.toThrow();
  },
);
test.each(["/mcp", "/v1/actions", "/v1/git/"])(
  "post-mint drift on %s denies first bind and revokes the bearer",
  async (route) => {
    for (const invalid of [false, true]) {
      const { options, fetch, oc } = await setup();
      let live = false,
        revoked = false;
      fetch.mockImplementation(async (u, init) => {
        const req = new Request(u, init),
          p = new URL(req.url).pathname,
          auth = req.headers.get("authorization");
        if (
          live &&
          p.startsWith(route) &&
          (invalid ? auth?.startsWith("Bearer oct_invalid-") : !auth)
        )
          return new Response(null, { status: 200 });
        const r = await oc.fetch(req);
        if (p === "/api/runtime-tokens" && req.method === "POST") live = true;
        if (req.method === "DELETE" && p.startsWith("/api/runtime-tokens/")) {
          live = false;
          revoked = true;
        }
        return r;
      });
      await expect(bindOpenConnector({ ...options, currentGrant: () => alice })).rejects.toThrow();
      expect(revoked).toBe(true);
      expect(oc.dispatches).toEqual([]);
    }
  },
);
async function setup() {
  const oc = openConnectorFixture();
  let lastBearer = "";
  const fetch = vi.fn<typeof globalThis.fetch>(async (target, init) => {
    const request = new Request(target, init);
    if (request.url === endpoint && request.headers.has("authorization")) {
      lastBearer = request.headers.get("authorization")!.slice(7);
    }
    return oc.fetch(request);
  });
  const config = {
    issuerIdentity: "test-issuer",
    endpoint,
    adminToken,
    fetch,
    journalFiles: fixtureJournalFiles(),
    publicJournalFiles: fixtureJournalFiles(),
  };
  const deployment = await prepareOpenConnector(config);
  fetch.mockClear();
  return { oc, config, options: { deployment }, fetch, bearer: () => lastBearer };
}

test.each(["policy mismatch", "provider changed", "public scope populated"])(
  "public mint fails closed: %s",
  async (reason) => {
    const { oc, fetch, options } = await setup();
    const discarded: string[] = [];
    fetch.mockImplementation(async (url, init) => {
      const req = new Request(url, init),
        path = new URL(req.url).pathname;
      if (reason === "provider changed" && path === "/api/providers/hackernews")
        return Response.json({
          service: "hackernews",
          authTypes: ["no_auth", "api_key"],
          actions: [],
        });
      if (reason === "public scope populated" && path === "/v1/connections")
        return Response.json({
          success: true,
          data: [
            {
              scope: "pub2:" + "a".repeat(64),
              id: "unexpected",
              alias: "default",
              service: "hackernews",
              providerAccountId: "other",
            },
          ],
        });
      if (req.method === "DELETE") discarded.push(path);
      const res = await oc.fetch(req);
      if (reason === "policy mismatch" && req.method === "POST" && path === "/api/runtime-tokens") {
        const created = await res.json();
        if (!isRecord(created) || !isRecord(created.record)) throw Error("invalid fixture mint");
        return Response.json({ ...created, record: { ...created.record, allowedActions: [] } });
      }
      return res;
    });
    await expect(bindPublicTopStories(options.deployment, publicProof)).rejects.toThrow();
    expect(discarded.length).toBe(reason === "policy mismatch" ? 1 : 0);
    expect(oc.dispatches).toEqual([]);
  },
);
test("review public: registration replacement during final discovery prevents the HN call", async () => {
  const { publicReadTools } = await import("../runtime/public-read.js");
  const { runTestTool } = await import("./tool-api.js");
  const { bindPublicWork } = await import("../vault/public-work.js");
  const { options, fetch, oc } = await setup();
  let registered = "A",
    checks = 0,
    calls = 0;
  const occurrence = {};
  const reads = publicReadTools({
    wrap: (t) => t,
    currentOccurrence: () => occurrence,
    currentTask: () => 1,
    onInvocationEnd: () => {},
    proof: async () => ({ occurrence, workId: "w", instance: "A", conversation: 1 }),
  });
  reads.connect((lookup) => (work) => {
    const proof = lookup(work);
    return (
      proof && bindPublicWork(proof.current, () => bindPublicTopStories(options.deployment, proof))
    );
  });
  const tool = reads.tool({
    workId: "w",
    current: () => true,
    matches: (instance) => instance === registered,
  });
  fetch.mockImplementation(async (url, init) => {
    const req = new Request(url, init);
    if (new URL(req.url).pathname === "/api/providers/hackernews" && ++checks === 2)
      registered = "B";
    if (
      typeof init?.body === "string" &&
      init.body.includes("execute_action") &&
      init.body.includes("hackernews.get_top_stories")
    )
      calls++;
    return oc.fetch(req);
  });
  await expect(runTestTool(tool, {})).rejects.toThrow();
  expect(checks).toBe(2);
  expect(calls).toBe(0);
});
test.each([
  ["public", { accountId: "hackernews:public", grantedScopes: [] }, true],
  ["personal", { accountId: "fixture-personal-account", grantedScopes: [] }, false],
  ["nonempty scopes", { accountId: "hackernews:public", grantedScopes: ["read"] }, false],
  ["missing scopes", { accountId: "hackernews:public" }, false],
  ["missing profile", undefined, false],
] as const)("review HN response profile actor: %s", async (_name, profile, allowed) => {
  const { options, oc } = await setup();
  const h = await bindPublicTopStories(options.deployment, publicProof);
  try {
    oc.replies.push(
      Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          structuredContent: {
            ok: true,
            connection: {
              service: "hackernews",
              id: "hackernews:default",
              connectionName: "default",
              default: true,
              authType: "no_auth",
              profile,
            },
            data: { story_ids: [123], count: 1 },
          },
        },
      }),
    );
    if (allowed) await expect(h.read()).resolves.toEqual([123]);
    else await expect(h.read()).rejects.toThrow();
  } finally {
    await h.revoke();
  }
});
test.each(["foreign OAuth", "missing summary", "too many IDs", "oversize wire"])(
  "rejects public response with %s",
  async (mode) => {
    const { options, oc } = await setup();
    const h = await bindPublicTopStories(options.deployment, publicProof);
    const connection = {
      service: "hackernews",
      id: "hackernews:default",
      connectionName: "default",
      default: true,
      authType: "no_auth",
      profile: { accountId: "hackernews:public", grantedScopes: [] },
    };
    const ids = Array.from({ length: mode === "too many IDs" ? 20000 : 2 }, (_, i) => i + 1);
    oc.replies.push(
      Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          structuredContent: {
            ok: true,
            connection:
              mode === "missing summary"
                ? undefined
                : mode === "foreign OAuth"
                  ? { ...connection, authType: "oauth2", id: "other" }
                  : connection,
            data: { story_ids: ids, count: ids.length },
            executionId: mode === "oversize wire" ? "x".repeat(65536) : "one",
          },
        },
      }),
    );
    try {
      await expect(h.read()).rejects.toThrow();
    } finally {
      await h.revoke();
    }
  },
);
test("review public: restart reconciles own abandoned public mint", async () => {
  const { options, config, oc } = await setup();
  await bindPublicTopStories(options.deployment, publicProof);
  await bindOpenConnector({ ...options, currentGrant: () => alice });
  const fresh = await prepareOpenConnector(config);
  const inventory = await (
    await oc.fetch(endpoint.replace("/mcp", "/api/runtime-tokens"), {
      headers: { authorization: "Bearer " + adminToken },
    })
  ).json();
  expect(inventory).toEqual([]);
  const next = await bindPublicTopStories(fresh, publicProof);
  await expect(next.read()).resolves.toEqual([123, 456]);
  await next.revoke();
});
test("public and personal grants share inventory but never selection or revocation", async () => {
  const { options, oc } = await setup();
  const personal = async () =>
    (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  const read = () => bindPublicTopStories(options.deployment, publicProof);
  const a = await personal();
  const first = await read();
  await first.revoke();
  await expect(a.execute("example.read", {})).resolves.toMatchObject({ ok: true });
  const second = await read();
  await a.revoke();
  await expect(second.read()).resolves.toEqual([123, 456]);
  const b = await personal();
  oc.mint({ name: "untracked" });
  await expect(second.read()).rejects.toThrow();
  await expect(b.execute("example.read", {})).rejects.toThrow();
  await second.revoke();
  await b.revoke();
});
test("personal selection of the public-only HN read never falls back to public", async () => {
  const { options, fetch } = await setup();
  const publicHandle = await bindPublicTopStories(options.deployment, publicProof);
  fetch.mockClear();
  expect(
    await bindOpenConnector({
      ...options,
      currentGrant: () => ({
        ...alice,
        actions: [{ ...alice.actions[0]!, id: "hackernews.get_top_stories" }],
      }),
    }),
  ).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
  await publicHandle.revoke();
});

test("the execution mint carries only its signed scope, one action and connection, and cannot connect", async () => {
  const { options, fetch, oc } = await setup();
  const grant = { ...alice, ownerScope: "p2:" + "a".repeat(64) };
  const lease = await bindOpenConnector({ ...options, currentGrant: () => grant });
  try {
    const mint = fetch.mock.calls.find(
      ([u, init]) => String(u).endsWith("/api/runtime-tokens") && init?.method === "POST",
    );
    expect(JSON.parse(String(mint?.[1]?.body))).toMatchObject({
      scope: grant.ownerScope,
      allowConnect: false,
      allowedConnections: [ownerA.id],
      allowedActions: ["example.read"],
      allowedProxies: [],
      allowedTriggers: [],
    });
    expect(oc.dispatches).toEqual([]);
  } finally {
    await lease?.revoke();
  }
});
test.each(["scope", "alias", "connection", "action"] as const)(
  "a same-generation %s substitution after selection cannot dispatch",
  async (change) => {
    const { options, oc } = await setup();
    let current = structuredClone(alice);
    const lease = await bindOpenConnector({ ...options, currentGrant: () => current });
    expect(lease).toBeDefined();
    try {
      const a = current.actions[0]!;
      current = {
        ...current,
        ownerScope: change === "scope" ? bob.ownerScope : current.ownerScope,
        actions: [
          {
            ...a,
            id: change === "action" ? "example.write" : a.id,
            connectionId: change === "connection" ? ownerB.id : a.connectionId,
            connectionName: change === "alias" ? ownerB.alias : a.connectionName,
          },
        ],
      };
      await expect(lease!.execute("example.read", {})).rejects.toThrow();
      expect(oc.dispatches).toEqual([]);
    } finally {
      await lease?.revoke();
    }
  },
);
test("channel, no enrolled connections, and no exact approved actions mint nothing", async () => {
  const { options, fetch } = await setup();
  for (const currentGrant of [
    undefined,
    () => undefined,
    () => ({ ...alice, connectionIds: [] }),
    () => ({ ...alice, actions: [] }),
    () => ({
      ...alice,
      actions: [{ id: "example.*", connectionId: ownerA.id, connectionName: ownerA.alias }],
    }),
  ]) {
    expect(await bindOpenConnector({ ...options, currentGrant })).toBeUndefined();
  }
  expect(fetch).not.toHaveBeenCalled();
});

test("only the owning account and the named action reach provider dispatch", async () => {
  const { options, oc, bearer } = await setup();
  const a = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  const b = (await bindOpenConnector({ ...options, currentGrant: () => bob }))!;
  expect(a.actionIds).toEqual(["example.read"]);
  await expect(a.execute("example.read", { connectionName: ownerB.alias })).resolves.toMatchObject({
    ok: true,
    data: { principal: "alice" },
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
  await expect(b.execute("example.read", {})).resolves.toMatchObject({
    data: { principal: "bob" },
  });
  await expect(
    rawAction(oc.fetch, bearer(), { ...read, connectionName: ownerA.alias }),
  ).resolves.toMatchObject({ error: { code: "connection_not_allowed" } });
  expect(oc.dispatches).toEqual(["alice", "bob"]);
});

test("forget and grant replacement invalidate surviving handles before another dispatch", async () => {
  const { options, oc, bearer } = await setup();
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
  const { config, oc } = await setup();
  let current: ConnectorGrant | undefined = alice;
  let token: string | undefined;
  const fetch: typeof globalThis.fetch = async (target, init) => {
    const response = await oc.fetch(target, init);
    if (init?.method === "POST" && String(target).endsWith("/api/runtime-tokens")) {
      const created = (await response.clone().json()) as { token: string };
      token = created.token;
      current = undefined;
    }
    return response;
  };
  expect(
    await bindOpenConnector({
      deployment: await prepareOpenConnector({ ...config, fetch }),
      currentGrant: () => current,
    }),
  ).toBeUndefined();
  expect(
    await rawAction(oc.fetch, token!, { actionId: "example.read", connectionName: ownerA.alias }),
  ).toBe(401);
  expect(oc.dispatches).toEqual([]);
});

test("runtime/admin authorization never appears in the handle, MCP output or errors", async () => {
  const { options, oc, bearer } = await setup();
  const handle = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  await expect(handle.execute("example.read", { echoSecrets: true })).rejects.toThrow(
    "approved output",
  );
  const result = await handle.execute("example.read", {});
  const canaries = [adminToken, bearer()];
  for (const canary of canaries) expect(JSON.stringify({ handle, result })).not.toContain(canary);
  await expect(handle.execute("example.write", {})).rejects.toThrow(
    "OpenConnector action is not approved",
  );
  oc.replies.push(new Response(canaries.join(" "), { status: 500 }));
  await expect(handle.execute("example.read", {})).rejects.toThrow(
    /^OpenConnector MCP request failed \(HTTP 500\)$/,
  );
  oc.replies.push(new Response(canaries.join(" "), { status: 200 }));
  await expect(handle.execute("example.read", {})).rejects.toThrow(
    /^OpenConnector MCP request failed$/,
  );
  await handle.revoke();
  expect(
    await rawAction(oc.fetch, bearer(), { actionId: "example.read", connectionName: ownerA.alias }),
  ).toBe(401);
});

test("offline cutover revokes historical broad Mikan tokens without touching other deployments' tokens", async () => {
  const { config, oc } = await setup();
  const old = oc.mint({ name: "mikan:slack:T1:C2" }).token;
  const oldGithub = oc.mint({
    name: "mikan:github:GH_acme_widgets_42",
    allowedConnections: [],
  }).token;
  const other = oc.mint({ name: "unrelated:agent" }).token;
  const request = { actionId: "example.read", connectionName: ownerB.alias };
  await expect(rawAction(oc.fetch, old, request)).resolves.toMatchObject({
    data: { principal: "bob" },
  });
  await expect(retireLegacyOpenConnectorTokens(config)).resolves.toBe(2);
  await expect(rawAction(oc.fetch, old, request)).resolves.toBe(401);
  await expect(rawAction(oc.fetch, oldGithub, request)).resolves.toBe(401);
  await expect(rawAction(oc.fetch, other, request)).resolves.toMatchObject({
    data: { principal: "bob" },
  });
});

test("contradictory MCP status never acknowledges success", async () => {
  const { options, oc } = await setup();
  const handle = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  const structuredContent = { ok: true, data: { principal: "alice" } };
  const result = {
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
  };
  for (const envelope of [
    { result: { ...result, isError: true } },
    { result: { ...result, isError: "false" } },
    { result: { structuredContent: { ...structuredContent, error: { code: "invalid_input" } } } },
    {
      result: {
        isError: true,
        structuredContent: { ok: false, error: { code: "private provider detail" } },
      },
    },
    { result, error: { message: "private provider detail" } },
    { result: { ...result, content: [{ type: "text", text: JSON.stringify({ ok: false }) }] } },
  ]) {
    oc.replies.push(Response.json({ jsonrpc: "2.0", id: 1, ...envelope }));
    await expect(handle.execute("example.read", {})).rejects.toThrow(
      /^OpenConnector MCP request failed$/,
    );
  }
  oc.replies.push(Response.json({ jsonrpc: "2.0", id: 1, result }));
  await expect(handle.execute("example.read", {})).resolves.toEqual(structuredContent);
  await handle.revoke();
});

test("a split SSE credential canary is filtered before any model result is available", async () => {
  const { options, bearer, oc } = await setup();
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
          principal: "alice",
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
  oc.replies.push(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
  await expect(handle.execute("example.read", {})).resolves.toEqual({
    ok: true,
    data: { principal: "alice" },
  });
});

test("an upstream token missing its requested scope is revoked instead of loaded", async () => {
  const { options, oc, fetch } = await setup();
  let broadToken = "";
  fetch.mockImplementation(async (url, init) => {
    if (init?.method !== "POST" || !String(url).endsWith("/api/runtime-tokens"))
      return oc.fetch(url, init);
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
  const { options, oc } = await setup();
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
  oc.replies.push(new Response(body));
  await expect(handle.execute("example.read", {})).rejects.toThrow("MCP request failed");
  expect(cancel).toHaveBeenCalledOnce();
});

test("a valid JSON envelope over the pilot byte ceiling is not parsed and projected", async () => {
  const { options, oc } = await setup();
  const handle = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  oc.replies.push(
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: {
        structuredContent: {
          ok: true,
          data: { principal: "alice", debug: "界".repeat(11_000) },
        },
      },
    }),
  );
  await expect(handle.execute("example.read", {})).rejects.toThrow("MCP request failed");
  await handle.revoke();
});

test.each(["deadline", "caller"])(
  "held inventory returns at %s without claiming or dispatching after release",
  async (mode) => {
    const { options, fetch, oc } = await setup();
    const handle = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
    const clock = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const timer = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) =>
        ms === 30_000 && mode === "deadline" ? clock.signal : timeout(ms),
      );
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inventorySignal: AbortSignal | null | undefined;
    fetch.mockImplementationOnce(async (url, init) => {
      expect(String(url)).toMatch(/\/api\/runtime-tokens$/);
      inventorySignal = init?.signal;
      started();
      await hold;
      return oc.fetch(url, init);
    });
    const claim = vi.fn(() => ({ input: {} }));
    const pending = handle
      .executeClaimed("example.read", claim, mode === "caller" ? clock.signal : undefined)
      .then(
        () => "success",
        () => "refused",
      );
    try {
      await entered;
      clock.abort();
      expect(
        await Promise.race([
          pending,
          new Promise((resolve) => setImmediate(() => resolve("still waiting"))),
        ]),
      ).toBe("refused");
      expect(inventorySignal?.aborted).toBe(true);
      expect(claim).not.toHaveBeenCalled();
      expect(oc.dispatches).toEqual([]);
    } finally {
      timer.mockRestore();
      release();
      await pending;
      await handle.revoke();
    }
    expect(claim).not.toHaveBeenCalled();
    expect(oc.dispatches).toEqual([]);
    expect(options.deployment.fence.aborted).toBe(false);
  },
);

test("an aborted receipt cancels a pending body read even after HTTP headers", async () => {
  const { options, oc } = await setup();
  const handle = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  const abort = new AbortController();
  const cancel = vi.fn();
  oc.replies.push(
    new Response(
      new ReadableStream(
        {
          pull() {
            abort.abort();
          },
          cancel,
        },
        { highWaterMark: 0 },
      ),
    ),
  );
  await expect(handle.execute("example.read", {}, abort.signal)).rejects.toThrow(
    "MCP request failed",
  );
  expect(cancel).toHaveBeenCalledOnce();
  await handle.revoke();
}, 1000);

test("credential-bearing requests refuse redirects", async () => {
  const { options, fetch, oc } = await setup();
  const handle = (await bindOpenConnector({ ...options, currentGrant: () => alice }))!;
  fetch.mockClear();
  oc.replies.push(Response.redirect("https://example.com/mcp", 307));
  await expect(handle.execute("example.read", {})).rejects.toThrow("HTTP 307");
  await handle.revoke();
  expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(new Set(fetch.mock.calls.map(([, init]) => init?.redirect))).toEqual(new Set(["error"]));
});
