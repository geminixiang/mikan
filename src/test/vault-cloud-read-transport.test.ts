import { expect, test } from "vitest";
import { isRecord } from "../unknown-values.js";
import {
  forwardGarDownload,
  forwardCloudRead,
  googleCloudService,
  prepareOpenConnector,
} from "../vault/connector-binding/transport.js";
import {
  adminToken,
  endpoint,
  fixtureJournalFiles,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";

const id = "account-a";
const principal = "subject-a";
const scope = "p2:" + "a".repeat(64);
const name = "projects/acme-project/locations/us-central1/repositories/npm";
const readPath = `/v1/read/google_cloud/account-a/${name}`;
const artifact = "us-npm.pkg.dev/acme-project/npm/example/-/example-1.tgz";
const downloadPath = `/v1/download/google_cloud/account-a/${artifact}`;
const expectedAccountHeader = "X-OO-Connector-Expected-Account";
const metadata = { name, format: "NPM" };

async function setup(schema: object | null = { type: "object" }, download = false) {
  const oc = openConnectorFixture();
  const policies: Record<string, unknown>[] = [];
  const expectedAccounts: (string | null)[] = [];
  const state = {
    mints: 0,
    reads: 0,
    revocations: 0,
    reply: () => Response.json(metadata),
    verify: async (owner: string, connection: string) => owner === scope && connection === id,
    changeMint: (_record: Record<string, unknown>) => {},
    rejectRevoke: false,
    tracked: 0,
  };
  const controller = new AbortController();
  let bearer = "";
  let retire: (() => Promise<void>) | undefined;
  const fetch: typeof globalThis.fetch = async (target, init) => {
    const url = new URL(String(target));
    if (url.pathname === "/openapi.json") {
      return Response.json({
        paths: {
          ...(schema && {
            "/v1/read/{service}/{connection}/{path}": {
              get: { responses: { 200: { content: { "application/json": { schema } } } } },
            },
          }),
          ...(download && {
            "/v1/download/{service}/{connection}/{path}": {
              get: {
                parameters: [{ in: "header", name: expectedAccountHeader }],
                responses: {
                  200: {
                    content: { "application/octet-stream": { schema: { format: "binary" } } },
                  },
                },
              },
            },
          }),
        },
      });
    }
    if (url.pathname === "/api/runtime-tokens" && init?.method === "POST") {
      state.mints++;
      const policy: unknown = JSON.parse(String(init.body));
      if (!isRecord(policy)) throw Error("bad fixture request");
      const { name: _name, ...rest } = policy;
      policies.push(rest);
      const response = await oc.fetch(target, init);
      const created: unknown = await response.json();
      if (!isRecord(created) || typeof created.token !== "string" || !isRecord(created.record))
        throw Error("bad fixture mint");
      bearer = created.token;
      state.changeMint(created.record);
      return Response.json(created, { status: response.status });
    }
    if (init?.method === "DELETE") {
      state.revocations++;
      if (state.rejectRevoke) return new Response(null, { status: 503 });
    }
    if (url.pathname === downloadPath) {
      expectedAccounts.push(new Headers(init?.headers).get(expectedAccountHeader));
      return new Response(Uint8Array.of(1), {
        headers: { "content-type": "application/octet-stream" },
      });
    }
    if (url.pathname.startsWith("/v1/read/")) {
      state.reads++;
      expectedAccounts.push(new Headers(init?.headers).get(expectedAccountHeader));
      if (
        url.pathname !== readPath ||
        url.search ||
        init?.method !== "GET" ||
        init.body !== undefined ||
        init.redirect !== "manual" ||
        new Headers(init.headers).get("authorization") !== `Bearer ${bearer}`
      )
        throw Error("bad fixture dispatch");
      return state.reply();
    }
    return oc.fetch(target, init);
  };
  const deployment = await prepareOpenConnector({
    endpoint,
    adminToken,
    fetch,
    issuerIdentity: "test",
    journalFiles: fixtureJournalFiles(),
  });
  const options: Parameters<typeof forwardCloudRead>[0] = {
    deployment,
    connection: { id, scope, service: googleCloudService, principal },
    name,
    signal: controller.signal,
    current: () => true,
    verify: (owner: string, connection: string) => state.verify(owner, connection),
    trackRevoke(revoke: () => Promise<void>) {
      retire = revoke;
      state.tracked++;
      return () => {
        retire = undefined;
        state.tracked--;
      };
    },
  };
  return {
    deployment,
    state,
    policies,
    expectedAccounts,
    options,
    controller,
    retire: () => retire?.(),
  };
}

test.each([false, true])(
  "reads GAR metadata with one isolated grant (download advertised: %s)",
  async (download) => {
    const { deployment, options, policies, state, expectedAccounts } = await setup(
      undefined,
      download,
    );
    expect(deployment.cloudReads).toBe(true);
    expect(deployment.cloudDownloads).toBe(download);
    await expect(forwardCloudRead(options)).resolves.toEqual(metadata);
    expect(expectedAccounts).toEqual([principal]);
    expect(policies).toEqual([
      {
        scope,
        allowConnect: false,
        allowedConnections: [id],
        allowedActions: [],
        blockedActions: ["*"],
        allowedProxies: ["read:google_cloud"],
        allowedTriggers: [],
      },
    ]);
    expect(state).toMatchObject({ mints: 1, reads: 1, revocations: 1, tracked: 0 });
  },
);

test("download always pins the account at dispatch", async () => {
  const { options, state, expectedAccounts } = await setup(undefined, true);
  await forwardGarDownload({
    ...options,
    segments: artifact.split("/"),
    method: "GET",
    start() {},
    async write() {},
  });
  expect(expectedAccounts).toEqual([principal]);
  expect(state).toMatchObject({ mints: 1, revocations: 1, tracked: 0 });
});

test.each([undefined, "", " subject-a", "subject-a\n", "a b", "é", "a".repeat(256)])(
  "rejects invalid expected read account before mint (case %#)",
  async (invalid) => {
    const { options, state } = await setup();
    const connection = { ...options.connection };
    if (invalid === undefined) Reflect.deleteProperty(connection, "principal");
    else connection.principal = invalid;
    await expect(forwardCloudRead({ ...options, connection })).rejects.toThrow(
      "Invalid expected Cloud account",
    );
    expect(state).toMatchObject({ mints: 0, reads: 0, revocations: 0, tracked: 0 });
  },
);

test.each([undefined, "subject-a\r"])(
  "rejects absent or invalid download subject before mint %#",
  async (invalid) => {
    const { options, state, expectedAccounts } = await setup(undefined, true);
    const connection = { ...options.connection };
    if (invalid === undefined) Reflect.deleteProperty(connection, "principal");
    else connection.principal = invalid;
    await expect(
      forwardGarDownload({
        ...options,
        connection,
        segments: artifact.split("/"),
        method: "GET",
        start() {},
        async write() {},
      }),
    ).rejects.toThrow("Invalid expected Cloud account");
    expect(state.mints).toBe(0);
    expect(expectedAccounts).toEqual([]);
  },
);

test.each([null, { type: "array" }, { format: "binary" }])(
  "requires the explicit JSON object read contract, not just a download contract (%j)",
  async (schema) => {
    const { deployment, options, state } = await setup(schema, true);
    expect(deployment.cloudReads).toBe(false);
    expect(deployment.cloudDownloads).toBe(true);
    await expect(forwardCloudRead(options)).rejects.toThrow("Unavailable read");
    expect(state.mints).toBe(0);
  },
);

test("invalid resource names and unverified owners do not mint", async () => {
  const { options, state } = await setup();
  for (const resource of [
    name + "?other=true",
    name + "/packages",
    name + "%2fother",
    name.replace("us-central1", ".."),
  ])
    await expect(forwardCloudRead({ ...options, name: resource })).rejects.toThrow("Invalid GAR");
  await expect(
    forwardCloudRead({ ...options, connection: { ...options.connection, id: "account-b" } }),
  ).rejects.toThrow("Unverified read");
  expect(state.mints).toBe(0);
});

test.each([
  { allowedProxies: ["read:google_cloud", "download:google_cloud"] },
  { allowedConnections: [id, "account-b"] },
  { allowedGit: [{ connectionId: id, repository: "acme/example", access: "read" }] },
])("revokes a broader echoed grant without reading (%j)", async (broader) => {
  const { options, state } = await setup();
  state.changeMint = (record) => Object.assign(record, broader);
  await expect(forwardCloudRead(options)).rejects.toThrow("requested scoped token");
  expect(state).toMatchObject({ mints: 1, reads: 0, revocations: 1, tracked: 0 });
});

test("binding retired during mint cannot dispatch", async () => {
  const { options, state } = await setup();
  state.changeMint = () => {
    state.verify = async () => false;
  };
  await expect(forwardCloudRead(options)).rejects.toThrow("Unverified read");
  expect(state).toMatchObject({ mints: 1, reads: 0, revocations: 1, tracked: 0 });
});

test("rechecks identity after revocation before returning metadata", async () => {
  const { options, state } = await setup();
  const lookups: number[] = [];
  state.verify = async () => {
    lookups.push(state.revocations);
    return state.revocations === 0;
  };
  await expect(forwardCloudRead(options)).rejects.toThrow("Unverified read");
  expect(lookups).toEqual([0, 0, 1]);
  expect(state).toMatchObject({ mints: 1, reads: 1, revocations: 1, tracked: 0 });
});

test("does not return valid metadata if issuer revocation is unconfirmed", async () => {
  const { options, state } = await setup();
  state.rejectRevoke = true;
  await expect(forwardCloudRead(options)).rejects.toThrow("token revocation failed");
  expect(state).toMatchObject({ mints: 1, reads: 1, revocations: 1, tracked: 0 });
});

test("accepts PYTHON metadata", async () => {
  const { options, state } = await setup();
  const python = { name, format: "PYTHON" };
  state.reply = () => Response.json(python);
  await expect(forwardCloudRead(options)).resolves.toEqual(python);
});

const providerCanary = "untrusted provider reply";
test.each([
  ["redirect", () => new Response(providerCanary, { status: 302 })],
  ["denial", () => Response.json({ error: providerCanary }, { status: 403 })],
  ["non-JSON MIME", () => new Response(JSON.stringify(metadata))],
  [
    "malformed JSON",
    () => new Response(providerCanary, { headers: { "Content-Type": "application/json" } }),
  ],
  ["extra field", () => Response.json({ ...metadata, description: providerCanary })],
  ["wrong resource", () => Response.json({ ...metadata, name: name + "-other" })],
  ["unsupported format", () => Response.json({ ...metadata, format: "DOCKER" })],
  [
    "oversized JSON",
    () =>
      new Response(" ".repeat(8192) + JSON.stringify(metadata), {
        headers: { "Content-Type": "application/json" },
      }),
  ],
  [
    "fetch error",
    () => {
      throw Error(providerCanary);
    },
  ],
] as const)("rejects %s without retry or provider error text", async (_, reply) => {
  const { options, state } = await setup();
  state.reply = reply;
  const error = await forwardCloudRead(options).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).not.toContain(providerCanary);
  expect(state).toMatchObject({ mints: 1, reads: 1, revocations: 1, tracked: 0 });
});

test.each(["abort", "retire"])("%s cancels a stalled body and revokes once", async (action) => {
  const { options, state, controller, retire } = await setup();
  let onRead = () => {};
  const reading = new Promise<void>((done) => {
    onRead = done;
  });
  let cancelled = false;
  state.reply = () =>
    new Response(
      new ReadableStream({
        pull() {
          onRead();
        },
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  const pending = expect(forwardCloudRead(options)).rejects.toThrow();
  await reading;
  if (action === "abort") controller.abort();
  else await retire();
  await pending;
  expect(cancelled).toBe(true);
  expect(state).toMatchObject({ mints: 1, reads: 1, revocations: 1, tracked: 0 });
});
