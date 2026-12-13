import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
const implementation = await import("../vault/connection-intents.js").catch(() => undefined);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "mikan-enroll-"));
  roots.push(root);
  const calls: string[] = [];
  let now = 100_000;
  let request = "request-one";
  let unknown = false;
  let resultId = request;
  let status = "connected";
  let retry = false;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push(`${init?.method ?? "GET"} ${path}`);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer host-only");
    expect(init?.redirect).toBe("error");
    const data = (body: object) => Response.json({ success: true, data: body });
    const expiresAt = new Date(700_000).toISOString();
    if (path === "/v1/connections/sentry/connect") {
      if (unknown) throw new Error("lost response");
      return data({
        connectionRequestId: request,
        authorizationUrl: "https://example.com/authorize",
        expiresAt,
        status: "initiated",
      });
    }
    if (path.startsWith("/v1/connection-requests/")) {
      if (retry) return new Response(null, { status: 429, headers: { "Retry-After": "5" } });
      return data({
        connectionRequestId: resultId,
        service: "sentry",
        status,
        appId: status === "connected" ? "app-one" : null,
        expiresAt,
      });
    }
    throw new Error("unexpected endpoint");
  };
  const open = () => {
    if (!implementation) throw new Error("Host-bound connection request journal unavailable");
    return implementation.openConnectionIntents({
      signingKey: Buffer.alloc(32, 7),
      stateDir: root,
      endpoint: "https://issuer.example.com/mcp",
      adminToken: "host-only",
      fetch,
      clock: () => now,
    });
  };
  const original = {
    ownerScope: "p2:" + "a".repeat(64),
    nonce: "intent-one",
    platform: "slack",
    installation: "acme",
    user: "one",
    office: "dm-one",
    family: "sentry",
    service: "sentry",
    expiresAt: 700_000,
  };
  return {
    open,
    original,
    calls,
    advance: (ms: number) => {
      now += ms;
    },
    lost: () => {
      unknown = true;
    },
    next: (id: string) => {
      request = id;
    },
    result: (id: string) => {
      resultId = id;
    },
    status: (value: string) => {
      status = value;
    },
    retry: (value: boolean) => {
      retry = value;
    },
  };
}

describe("OC ownership proof, downstream of verified DM enrollment", () => {
  it("refuses enrollment in the reserved public scope before contacting the issuer", () => {
    const f = fixture();
    const journal = f.open();
    try {
      expect(() => journal.bind({ ...f.original, ownerScope: "pub2:" + "a".repeat(64) })).toThrow();
      expect(f.calls).toEqual([]);
    } finally {
      journal.close();
    }
  });
  it("uses only the server request bound to this intent, never a connection ID from a callback", async () => {
    const f = fixture();
    const journal = f.open();
    const intent = journal.bind(f.original);
    expect(await intent.start()).toBe("https://example.com/authorize");
    f.advance(2000);
    expect(await Reflect.apply(intent.poll, intent, [{ appId: "app-injected" }])).toBeUndefined();
    expect(f.calls).toHaveLength(1);
    expect(await intent.poll()).toEqual({ id: "app-one", expiresAt: 700_000 });
    expect(await intent.poll()).toBeUndefined();
    expect(f.calls).toEqual([
      "POST /v1/connections/sentry/connect",
      "GET /v1/connection-requests/request-one",
    ]);
  });
  it("refuses the issuer's genuine result for a different intent", async () => {
    const f = fixture();
    const journal = f.open();
    const first = journal.bind(f.original);
    await first.start();
    f.next("request-two");
    await journal
      .bind({ ...f.original, nonce: "intent-two", user: "two", office: "dm-two" })
      .start();
    f.advance(2000);
    f.result("request-two");
    expect(await first.poll()).toEqual({ status: "unverified" });
    expect(f.calls.at(-1)).toBe("GET /v1/connection-requests/request-one");
  });
  it("never re-POSTs an uncertain creation, including after reopening the host journal", async () => {
    const f = fixture();
    f.lost();
    const intent = f.open().bind(f.original);
    expect(await intent.start()).toBeUndefined();
    expect(await f.open().bind(f.original).start()).toBeUndefined();
    expect(f.calls).toEqual(["POST /v1/connections/sentry/connect"]);
  });
  it("cannot adopt an existing connection without its own initiated request", async () => {
    const f = fixture();
    const intent = f.open().bind(f.original);
    expect(
      await Reflect.apply(intent.poll, intent, [
        { appId: "app-existing", connectionRequestId: "request-one" },
      ]),
    ).toBeUndefined();
    expect(await intent.poll()).toBeUndefined();
    expect(f.calls).toEqual([]);
  });
  it.each(["failed", "expired"])("does not resurrect a %s intent", async (status) => {
    const f = fixture();
    const intent = f.open().bind(f.original);
    await intent.start();
    f.advance(2000);
    f.status(status);
    expect(await intent.poll()).toEqual({ status: status === "failed" ? "denied" : "expired" });
    f.status("connected");
    f.advance(2000);
    expect(await intent.poll()).toBeUndefined();
    expect(f.calls).toHaveLength(2);
  });
  it("honors the minimum polling interval and Retry-After across restarts", async () => {
    const f = fixture();
    const intent = f.open().bind(f.original);
    await intent.start();
    await intent.poll();
    f.advance(2000);
    f.retry(true);
    await intent.poll();
    f.advance(4999);
    f.retry(false);
    const restored = f.open().bind(f.original);
    expect(await restored.poll()).toBeUndefined();
    expect(f.calls).toHaveLength(2);
    f.advance(1);
    expect(await restored.poll()).toEqual({ id: "app-one", expiresAt: 700_000 });
  });
  it("does not redeem the same nonce from a different DM or installation", async () => {
    const f = fixture();
    const journal = f.open();
    await journal.bind(f.original).start();
    f.advance(2000);
    for (const changed of [
      { office: "dm-two" },
      { installation: "other" },
      { family: "other" },
      { user: "two" },
    ])
      expect(await journal.bind({ ...f.original, ...changed }).poll()).toBeUndefined();
    expect(f.calls).toHaveLength(1);
  });
});
