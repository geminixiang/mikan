import { isRecord } from "../unknown-values.js";
import { test, expect, vi } from "vitest";
import {
  forwardCloudDownload,
  prepareOpenConnector,
  googleCloudService,
} from "../vault/connector-binding/transport.js";
import {
  adminToken,
  endpoint,
  fixtureJournalFiles,
  openConnectorFixture,
} from "./fixtures/open-connector/dispatch.js";
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
const scope = "p2:" + "a".repeat(64),
  id = "account-a";
const policy = {
  scope,
  allowConnect: false,
  allowedConnections: [id],
  allowedActions: [],
  blockedActions: ["*"],
  allowedProxies: ["download:google_cloud"],
  allowedTriggers: [],
};
async function setup(format = "binary") {
  const oc = openConnectorFixture();
  const state = {
    mint: 0,
    get: 0,
    del: 0,
    status: 200,
    expectedPath: "files/a.tgz",
    headers: new Headers({ "content-type": "application/octet-stream" }),
    live: true,
    lost: false,
    failDelete: false,
    change: {},
    observed: {},
    hold: false,
    verified: true,
  };
  const controller = new AbortController();
  let revoke: () => Promise<void> = async () => {
    throw Error("not tracked");
  };
  const release = barrier(),
    issued = barrier(),
    first = barrier();
  let cancelled = false;
  let expectedAuth = "";
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/openapi.json")
      return Response.json({
        paths:
          format === "old"
            ? {}
            : {
                "/v1/download/{service}/{connection}/{path}": {
                  get: {
                    responses: {
                      200: { content: { "application/octet-stream": { schema: { format } } } },
                    },
                  },
                },
              },
      });
    if (path === "/api/runtime-tokens" && init?.method === "POST") {
      state.mint++;
      const { name: _name, ...requested } = JSON.parse(String(init.body));
      state.observed = requested;
      const response = await oc.fetch(url, init);
      issued.resolve();
      if (state.hold) await release.promise;
      if (state.lost) throw Error("lost reply");
      const data = await response.json();
      if (!isRecord(data) || !isRecord(data.record) || typeof data.token !== "string")
        throw Error("bad fixture");
      expectedAuth = `Bearer ${data.token}`;
      Object.assign(data.record, state.change);
      return Response.json(data);
    }
    if (init?.method === "DELETE") {
      state.del++;
      if (state.failDelete) return new Response(null, { status: 503 });
    }
    if (path.startsWith("/v1/download/")) {
      state.get++;
      if (
        path !== "/v1/download/google_cloud/account-a/" + state.expectedPath ||
        init?.method !== "GET" ||
        init.redirect !== "manual" ||
        new Headers(init.headers).get("authorization") !== expectedAuth
      )
        throw Error("bad request");
      if (state.status !== 200)
        return new Response("forbidden", {
          status: state.status,
          headers: { location: "https://invalid.example" },
        });
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(Uint8Array.of(1));
            if (!state.hold) {
              c.enqueue(Uint8Array.of(2));
              c.close();
            }
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: state.headers },
      );
    }
    return oc.fetch(url, init);
  };
  const config = {
    endpoint,
    adminToken,
    fetch,
    issuerIdentity: "test",
    journalFiles: fixtureJournalFiles(),
  };
  const deployment = await prepareOpenConnector(config);
  const chunks: number[] = [];
  const options: Parameters<typeof forwardCloudDownload>[0] = {
    deployment,
    connection: { scope, id, service: googleCloudService },
    segments: ["files", "a.tgz"],
    maxBytes: 128,
    signal: controller.signal,
    current: () => state.live,
    verify: async (s, i) => state.verified && s === scope && i === id,
    trackRevoke(fn) {
      revoke = fn;
      return () => {};
    },
    async write(chunk) {
      chunks.push(...chunk);
      first.resolve();
    },
  };
  return {
    state,
    options,
    chunks,
    config,
    deployment,
    run: () => forwardCloudDownload(options),
    controller,
    revoke: () => revoke(),
    cancelled: () => cancelled,
    release,
    issued,
    first,
  };
}
test("exact isolated grant and normal cleanup", async () => {
  const f = await setup();
  await f.run();
  expect(f.state.observed).toEqual(policy);
  expect(f.chunks).toEqual([1, 2]);
  expect(f.state).toMatchObject({ mint: 1, get: 1, del: 1 });
});
test.each(["old", "text"])("unsupported spec %s never mints", async (kind) => {
  const f = await setup(kind);
  expect(f.deployment.cloudDownloads).toBe(false);
  expect((await setup()).deployment.cloudDownloads).toBe(true);
  await expect(f.run()).rejects.toThrow();
  expect(f.state.mint).toBe(0);
});
test("unverified, malformed, retired and traversal never mint", async () => {
  const f = await setup();
  f.state.verified = false;
  await expect(f.run()).rejects.toThrow();
  f.state.verified = true;
  for (const connection of [
    { scope: "bad", id },
    { scope, id: ".." },
    { scope, id: "other" },
  ])
    await expect(
      forwardCloudDownload({
        ...f.options,
        connection: { ...connection, service: googleCloudService },
      }),
    ).rejects.toThrow();
  for (const p of ["..", "%2f", "//host", "file?q", ""])
    await expect(forwardCloudDownload({ ...f.options, segments: [p] })).rejects.toThrow();
  f.state.live = false;
  await expect(f.run()).rejects.toThrow();
  expect(f.state.mint).toBe(0);
});
test.each([
  { allowConnect: null },
  { allowConnect: true },
  { scope: "p2:" + "b".repeat(64) },
  { allowedConnections: [id, "other"] },
  { blockedActions: [] },
  { allowedActions: ["example.write"] },
  { allowedProxies: ["google_cloud", "download:google_cloud"] },
  { allowedTriggers: ["*"] },
  { allowedGit: [{ connectionId: id, repository: "owner/repo", access: "read" }] },
])("issuer drift #%# revoked before dispatch", async (change) => {
  const f = await setup();
  f.state.change = change;
  await expect(f.run()).rejects.toThrow();
  expect(f.state).toMatchObject({ mint: 1, del: 1, get: 0 });
});
test.each([302, 401, 403, 404, 429, 503])("reject %i once without delivery", async (status) => {
  const f = await setup();
  f.state.status = status;
  await expect(f.run()).rejects.toThrow();
  expect(f.chunks.length).toBe(0);
  expect(f.state).toMatchObject({ mint: 1, del: 1, get: 1 });
});
test.each(["abort", "retire", "reverify"])("during mint %s", async (action) => {
  const f = await setup();
  f.state.hold = true;
  const done = expect(f.run()).rejects.toThrow();
  await f.issued.promise;
  if (action === "abort") f.controller.abort();
  else if (action === "retire") f.state.live = false;
  else f.state.verified = false;
  f.release.resolve();
  await done;
  expect(f.state).toMatchObject({ mint: 1, get: 0, del: 1 });
});
test.each(["cancel", "revoke"])("pending read %s stops and cleans once", async (action) => {
  const f = await setup();
  f.state.hold = true;
  f.release.resolve();
  const done = expect(f.run()).rejects.toThrow();
  await f.first.promise;
  await new Promise((resolve) => setImmediate(resolve));
  if (action === "cancel") f.controller.abort();
  else await f.revoke();
  await done;
  expect(f.cancelled()).toBe(true);
  expect(f.chunks).toEqual([1]);
  expect(f.state.del).toBe(1);
});
test("retire with buffered second chunk", async () => {
  const f = await setup();
  const write = f.options.write;
  f.options.write = async (c, s) => {
    await write(c, s);
    f.state.live = false;
  };
  await expect(f.run()).rejects.toThrow();
  expect(f.chunks).toEqual([1]);
  expect(f.state.del).toBe(1);
});
test("lost mint response reconciled without retry", async () => {
  const f = await setup();
  f.state.lost = true;
  await expect(f.run()).rejects.toThrow();
  expect(f.state).toMatchObject({ mint: 1, get: 0, del: 1 });
});
test("failed deletion is recovered on restart", async () => {
  const f = await setup();
  f.state.failDelete = true;
  await expect(f.run()).rejects.toThrow();
  expect(f.state.del).toBe(1);
  f.state.failDelete = false;
  await prepareOpenConnector(f.config);
  expect(f.state).toMatchObject({ mint: 1, get: 1, del: 2 });
});
test("OC serializes false as absent, request still explicitly denies connect", async () => {
  const f = await setup();
  f.state.change = { allowConnect: undefined };
  await f.run();
  expect(f.state.observed).toEqual(policy);
  expect(f.chunks).toEqual([1, 2]);
});
test("revoke stops a backpressured sink before it commits a chunk", async () => {
  const f = await setup();
  const entered = barrier();
  let committed = false;
  f.options.write = async (_, signal) => {
    entered.resolve();
    await new Promise<void>((done) =>
      signal.addEventListener("abort", () => done(), { once: true }),
    );
    signal.throwIfAborted();
    committed = true;
  };
  const done = expect(f.run()).rejects.toThrow();
  await entered.promise;
  await f.revoke();
  await done;
  expect(committed).toBe(false);
  expect(f.state.del).toBe(1);
});

test.each([
  ["content-type", "text/html", 0],
  ["content-encoding", "gzip", 0],
  ["content-length", "99", 2],
  ["content-length", "1", 1],
  ["content-length", "0", 0],
  ["content-length", "1e2", 0],
  ["content-length", "99999999999999999", 0],
] as const)("reject %s %s before publishing a successful response", async (name, value, limit) => {
  const f = await setup();
  f.state.headers.set(name, value);
  await expect(f.run()).rejects.toThrow();
  expect(f.chunks.length).toBeLessThanOrEqual(limit);
  expect(f.state).toMatchObject({ mint: 1, get: 1, del: 1 });
});
test("accept an exact declared length", async () => {
  const f = await setup();
  f.state.headers.set("content-length", "2");
  await f.run();
  expect(f.chunks).toEqual([1, 2]);
});
test.each([
  ["files/a.tgz", "application/gzip", true],
  ["files/a.tgz", "application/x-gzip", true],
  ["files/a.tgz", "application/zip", false],
  ["files/a.tgz", "application/gzip; charset=binary", false],
  ["files/a-1.0.0-py3-none-any.whl", "application/zip", true],
  ["files/a-1.0.0-py3-none-any.whl", "application/gzip", false],
  ["project/repo/simple/my-lib/", "text/html", false],
  ["project/repo/@bound%2fname", "application/json", false],
] as const)(
  "%s as %s is delivered only for its own artifact type",
  async (path, type, delivered) => {
    const f = await setup();
    f.state.expectedPath = path;
    f.state.headers.set("content-type", type);
    const transfer = forwardCloudDownload({ ...f.options, segments: path.split("/") });
    if (delivered) await transfer;
    else await expect(transfer).rejects.toThrow("Download rejected");
    expect(f.chunks).toEqual(delivered ? [1, 2] : []);
    expect(f.state).toMatchObject({ mint: 1, get: 1, del: 1 });
  },
);

test.each([0, -1, 1.5, Infinity, NaN])(
  "invalid byte budget %s fails before mint",
  async (maxBytes) => {
    const f = await setup();
    await expect(forwardCloudDownload({ ...f.options, maxBytes })).rejects.toThrow();
    expect(f.state.mint).toBe(0);
  },
);
test.each([true, false])("limits bytes with declared length: %s", async (declared) => {
  const f = await setup();
  if (declared) f.state.headers.set("content-length", "2");
  await expect(forwardCloudDownload({ ...f.options, maxBytes: 1 })).rejects.toThrow();
  expect(f.chunks).toEqual(declared ? [] : [1]);
  expect(f.state.del).toBe(1);
});
test("stall while waiting for the next chunk cancels the stream and retires the grant", async () => {
  const f = await setup();
  f.state.hold = true;
  f.release.resolve();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const outcome = f.run().then(
      () => "done",
      () => "failed",
    );
    await f.first.promise;
    await vi.advanceTimersByTimeAsync(120001);
    const before = f.state.del;
    f.controller.abort();
    expect(await outcome).toBe("failed");
    expect(before).toBe(1);
    expect(f.cancelled()).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
test("active transfers can take more than two minutes without expiring", async () => {
  const f = await setup();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const write = f.options.write;
    f.options.write = async (chunk, signal) => {
      await vi.advanceTimersByTimeAsync(70000);
      await write(chunk, signal);
    };
    await f.run();
    expect(f.chunks).toEqual([1, 2]);
    expect(f.state.del).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  "project/repo/@bound%2fname",
  "project/repo/@bound%2Fname",
  "project/repo/simple/my-lib/",
])("preserves the original package request %s", async (path) => {
  const f = await setup();
  f.state.expectedPath = path;
  await forwardCloudDownload({ ...f.options, segments: path.split("/") });
  expect(f.chunks).toEqual([1, 2]);
  expect(f.state.del).toBe(1);
});
test.each([
  "project/repo/@bound%252fname",
  "project/repo/@bound%2f..",
  "project/repo/@bound%2fname/extra",
  "project/repo//files",
  "project/repo/simple/../",
  "project/repo/simple/pkg//",
  "project/repo/simple/@name/",
  "project/repo/simple/name?x/",
  "project/repo/simple/",
  "project/repo/name/",
  "./repo/files",
  "project/./files",
  "project/repo/.",
  "project/../files",
  "project/repo/..",
  "project/%2e%2e/files",
  "project/repo/%2E%2E",
  "/project/repo/files",
  "@bound%2fname/repo/files",
  "project/repo/bound%2fname",
  "project/repo/@bound%2f.",
  "project/repo/@..%2fname",
  "project/repo/@bound%2fname%2fextra",
  "project/repo/simple/./",
  "project/repo/simple/@bound%2fname/",
  "project/simple/repo/name/",
])("denies ambiguous package request %s before mint", async (path) => {
  const f = await setup();
  await expect(forwardCloudDownload({ ...f.options, segments: path.split("/") })).rejects.toThrow();
  expect(f.state.mint).toBe(0);
});

test("retirement before submission does not report a failed revocation for an unissued grant", async () => {
  const f = await setup();
  let retired: Promise<void> | undefined;
  f.options.trackRevoke = (revoke) => {
    retired = revoke();
    return () => {};
  };
  await expect(f.run()).rejects.toThrow();
  await expect(retired).resolves.toBeUndefined();
  expect(f.state).toMatchObject({ mint: 0, get: 0, del: 0 });
});
