import net from "node:net";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  EGRESS_PLACEHOLDER,
  containerFactsOf,
  githubCliProfile,
  processUidsOf,
  scopeEnforcementGap,
} from "../sandbox/egress/host.js";
import { approvedRedirect, classifyRequest, socketOwner } from "../sandbox/egress/proxy.js";
import {
  ALICE_TOKEN,
  BOB_TOKEN,
  TestWork,
  inProcessBroker,
  openTunnel,
  startFakeUpstream,
  type FakeUpstream,
  type InProcessBroker,
  type Lease,
  type Tunnel,
} from "./fixtures/egress/harness.js";

const HOSTS = ["github.com", "api.github.com", "evil.example.com"];
const EMPTY = Buffer.alloc(0);

let upstream: FakeUpstream;
let harness: InProcessBroker;
const leases: Lease[] = [];
const tunnels: Tunnel[] = [];

beforeEach(async () => {
  upstream = await startFakeUpstream(HOSTS);
  harness = inProcessBroker(upstream);
});

afterEach(async () => {
  for (const open of tunnels.splice(0)) open.close();
  for (const started of leases.splice(0)) await started.egress.close();
  await harness.host.stop();
  upstream.close();
});

async function startLease(work: TestWork, container = "dm-alice"): Promise<Lease> {
  const started = await harness.lease(work, container);
  leases.push(started);
  return started;
}

async function connect(
  granted: Lease,
  target: string,
  uid = granted.spec.runAsUid,
): Promise<Tunnel> {
  const opened = await openTunnel({
    harness,
    port: granted.spec.loopbackProxyPort,
    uid,
    target,
    ca: granted.spec.caCertificatePem,
  });
  tunnels.push(opened);
  return opened;
}

const FETCH = { method: "GET", path: "/acme/repo.git/info/refs?service=git-upload-pack" };
const PUSH = { method: "POST", path: "/acme/repo.git/git-receive-pack", body: "0000" };
const graphql = (query: string) => Buffer.from(JSON.stringify({ query }));

describe("egress request matching", () => {
  test.each([
    ["github.com", "GET", "/acme/repo.git/info/refs?service=git-upload-pack", "git", "read"],
    ["github.com", "POST", "/acme/repo.git/git-upload-pack", "git", "read"],
    ["github.com", "GET", "/acme/repo/info/refs?service=git-receive-pack", "git", "read"],
    ["github.com", "POST", "/acme/repo.git/git-receive-pack", "git", "mutation"],
    ["api.github.com", "GET", "/user", "rest", "read"],
    ["api.github.com", "GET", "/repos/acme/repo/pulls?state=open", "rest", "read"],
    ["api.github.com", "POST", "/repos/acme/repo/issues", "rest", "mutation"],
    ["api.github.com", "POST", "/user/repos", "rest", "mutation"],
  ])("%s %s %s is %s %s", (origin, method, path, kind, effectClass) => {
    expect(classifyRequest(origin, method, path, EMPTY)).toMatchObject({ kind, effectClass });
  });

  test.each([
    ["evil.example.com", "GET", "/"],
    ["github.com", "POST", "/login/oauth/access_token"],
    ["github.com", "POST", "/login/device/code"],
    ["github.com", "GET", "/acme/repo"],
    ["github.com", "GET", "/acme/repo.git/info/refs?service=git-upload-pack&x=1"],
    ["github.com", "GET", "/acme/../repo.git/info/refs?service=git-upload-pack"],
    ["github.com", "GET", "/acme/%2e%2e/info/refs?service=git-upload-pack"],
    ["api.github.com", "POST", "/authorizations"],
    ["api.github.com", "POST", "/applications/abc/token"],
    ["api.github.com", "POST", "/app/installations/1/access_tokens"],
    ["api.github.com", "GET", "/repos/acme/repo/actions/secrets"],
    ["api.github.com", "POST", "/repos/acme/repo/actions/runners/registration-token"],
    ["api.github.com", "POST", "/user/keys"],
    ["api.github.com", "POST", "/repos/acme/repo/keys"],
    ["api.github.com", "POST", "/repos/acme/repo/hooks"],
    ["api.github.com", "PUT", "/repos/acme/repo/collaborators/mallory"],
    ["api.github.com", "PATCH", "/user"],
    ["api.github.com", "GET", "/graphql"],
    ["api.github.com", "GET", "/enterprises/acme"],
  ])("denies %s %s %s", (origin, method, path) => {
    expect(classifyRequest(origin, method, path, EMPTY)).toHaveProperty("deny");
  });

  test("a read with a body is not a read", () => {
    expect(classifyRequest("api.github.com", "GET", "/user", Buffer.from("x"))).toHaveProperty(
      "deny",
    );
  });

  test("GraphQL admits one classified operation and supported mutations only", () => {
    const classify = (body: Buffer) => classifyRequest("api.github.com", "POST", "/graphql", body);
    expect(classify(graphql("{ viewer { login } }"))).toMatchObject({ effectClass: "read" });
    expect(classify(graphql('query Q { a(note: "mutation { x }") { b } }'))).toMatchObject({
      effectClass: "read",
    });
    expect(
      classify(
        graphql("mutation M($i: AddCommentInput!) { addComment(input: $i) { clientMutationId } }"),
      ),
    ).toMatchObject({ kind: "graphql", effectClass: "mutation" });
    expect(classify(graphql("mutation { a: addComment(input: {}) { id } }"))).toMatchObject({
      effectClass: "mutation",
    });
    for (const denied of [
      graphql("mutation { createDeployKey(input: {}) { id } }"),
      graphql("mutation { addComment(input: {}) { id } addSshKey(input: {}) { id } }"),
      graphql("mutation { ...F } fragment F on Mutation { addComment(input: {}) { id } }"),
      graphql("query A { viewer { login } } mutation B { addComment(input: {}) { id } }"),
      graphql("query A { viewer { login } } query B { viewer { id } }"),
      graphql("subscription { x }"),
      graphql("{ unbalanced "),
      Buffer.from(JSON.stringify([{ query: "{ viewer { login } }" }])),
      Buffer.from("not json"),
    ]) {
      expect(classify(denied)).toHaveProperty("deny");
    }
    expect(
      classifyRequest("api.github.com", "POST", "/graphql?x=1", graphql("{ a }")),
    ).toHaveProperty("deny");
  });

  test("a redirect is approved only to a brokered HTTPS origin", () => {
    expect(approvedRedirect("api.github.com", "/repositories/1")).toBe(true);
    expect(approvedRedirect("api.github.com", "https://api.github.com/repositories/1")).toBe(true);
    expect(approvedRedirect("api.github.com", "https://evil.example.com/x")).toBe(false);
    expect(approvedRedirect("api.github.com", "http://api.github.com/x")).toBe(false);
    expect(approvedRedirect("api.github.com", "https://api.github.com:8443/x")).toBe(false);
    expect(approvedRedirect("api.github.com", "https://user:pw@api.github.com/x")).toBe(false);
    expect(approvedRedirect("github.com", "//evil.example.com/x")).toBe(false);
  });

  test("the socket owner is the one established kernel row of the client end", () => {
    const header =
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
    const listen = "   0: 0100007F:9C40 00000000:0000 0A 0:0 00:0 0 65534 0 1";
    const client = "   1: 0100007F:D431 0100007F:9C40 01 0:0 00:0 0 123456 0 2";
    const server = "   2: 0100007F:9C40 0100007F:D431 01 0:0 00:0 0 65534 0 3";
    const closing = "   3: 0100007F:D431 0100007F:9C40 06 0:0 00:0 0 654321 0 4";
    const accepted = {
      remoteAddress: "127.0.0.1",
      remotePort: 0xd431,
      localAddress: "127.0.0.1",
      localPort: 0x9c40,
    };
    expect(socketOwner([header, listen, client, server].join("\n"), accepted)).toBe(123456);
    expect(socketOwner([header, listen, client, server, closing].join("\n"), accepted)).toBe(
      123456,
    );
    expect(socketOwner([header, client, client].join("\n"), accepted)).toBeUndefined();
    expect(socketOwner([header, closing].join("\n"), accepted)).toBeUndefined();
    expect(
      socketOwner([header, client].join("\n"), { ...accepted, remotePort: 0xd432 }),
    ).toBeUndefined();
  });

  test("the live process list must be readable to pick a uid", () => {
    expect(processUidsOf("UID PID\n0 1\n123456 9\n")).toEqual([0, 123456]);
    expect(() => processUidsOf("UID PID\nroot 1\n")).toThrow(/uid/);
  });
});

describe("egress engine scope", () => {
  test("fails closed unless the engine can hold a per-work uid", () => {
    const facts = (hostConfig: Record<string, unknown>) =>
      containerFactsOf("id", {
        CapDrop: ["ALL"],
        CapAdd: null,
        SecurityOpt: ["no-new-privileges"],
        NetworkMode: "mikan-sandbox-net-a",
        ...hostConfig,
      });
    expect(scopeEnforcementGap(facts({}))).toBeUndefined();
    expect(scopeEnforcementGap(facts({ CapDrop: [] }))).toMatch(/capabilities/);
    expect(scopeEnforcementGap(facts({ CapAdd: ["SETUID"] }))).toMatch(/adds/);
    expect(scopeEnforcementGap(facts({ SecurityOpt: [] }))).toMatch(/escalation/);
    expect(scopeEnforcementGap(facts({ Privileged: true }))).toMatch(/privileged/);
    expect(scopeEnforcementGap(facts({ NetworkMode: "host" }))).toMatch(/network/);
    expect(scopeEnforcementGap(facts({ PidMode: "host" }))).toMatch(/process/);
    expect(scopeEnforcementGap(containerFactsOf("id", undefined))).toBeDefined();
  });

  test("a sandbox that keeps capabilities gets no route and no sidecar", async () => {
    harness = inProcessBroker(upstream, []);
    await expect(harness.lease(new TestWork(ALICE_TOKEN))).rejects.toThrow(/capabilities/);
    expect(harness.launches).toBe(0);
  });

  test("ended work gets no route; a closed work egress cannot attach again", async () => {
    const work = new TestWork(ALICE_TOKEN);
    work.current = false;
    await expect(harness.lease(work)).rejects.toThrow(/ended/);
    work.current = true;
    const granted = await startLease(work);
    await granted.egress.close();
    await expect(granted.egress.attach()).rejects.toThrow(/closed/);
  });

  test("a uid still held by a live process is never issued", async () => {
    const first = await startLease(new TestWork(ALICE_TOKEN));
    harness.liveUids.push(first.spec.runAsUid);
    await first.egress.close();
    for (let index = 0; index < 20; index += 1) {
      const next = await startLease(new TestWork(ALICE_TOKEN));
      expect(next.spec.runAsUid).not.toBe(first.spec.runAsUid);
    }
  });

  test("the guest profile carries a placeholder and public CA only", async () => {
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const profile = githubCliProfile(granted.spec, "/usr/bin/gh");
    const text = JSON.stringify({ profile, spec: granted.spec });
    expect(text).not.toContain(ALICE_TOKEN);
    expect(text).not.toMatch(/PRIVATE KEY/);
    expect(profile.env.GH_TOKEN).toBe(EGRESS_PLACEHOLDER);
    expect(Object.keys(profile.env)).not.toContain("HTTPS_PROXY");
    expect(Object.keys(granted.spec).toSorted()).toEqual([
      "caCertificatePem",
      "loopbackProxyPort",
      "profile",
      "runAsUid",
    ]);
  });
});

describe("egress broker", () => {
  test("git fetch gets the owner's Basic credential and never the guest's", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    const opened = await connect(granted, "github.com:443");
    const placeholder = Buffer.from(`x:${EGRESS_PLACEHOLDER}`).toString("base64");
    const response = await opened.send({
      ...FETCH,
      headers: { authorization: `Basic ${placeholder}`, cookie: "a=b" },
    });
    expect(response.status).toBe(200);
    expect(upstream.calls).toEqual([
      expect.objectContaining({ host: "github.com", principal: "alice", sawPlaceholder: false }),
    ]);
    expect(upstream.calls[0]?.headers).not.toContain("cookie");
    expect(work.claims).toEqual([]);
  });

  test("gh API gets a bearer credential", async () => {
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const opened = await connect(granted, "api.github.com:443");
    const response = await opened.send({
      method: "GET",
      path: "/user",
      headers: { authorization: `token ${EGRESS_PLACEHOLDER}` },
    });
    expect(JSON.parse(response.body)).toEqual({ principal: "alice" });
  });

  test("a foreign host, port or plain HTTP request never reaches upstream", async () => {
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    expect((await connect(granted, "evil.example.com:443")).status).toBe(403);
    expect((await connect(granted, "github.com:22")).status).toBe(403);
    expect((await connect(granted, "127.0.0.1:443")).status).toBe(403);
    const plain = net.connect(granted.spec.loopbackProxyPort, "127.0.0.1");
    await new Promise<void>((resolve) => plain.once("connect", () => resolve()));
    harness.attribute(plain.localPort ?? 0, granted.spec.runAsUid);
    plain.write("GET http://github.com/ HTTP/1.1\r\nHost: github.com\r\n\r\n");
    const reply = await new Promise<string>((resolve) =>
      plain.once("data", (chunk: Buffer) => resolve(chunk.toString())),
    );
    plain.destroy();
    expect(reply).toMatch(/^HTTP\/1\.1 403/);
    expect(upstream.calls).toEqual([]);
  });

  test("a denied route on an approved host never reaches upstream", async () => {
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const git = await connect(granted, "github.com:443");
    expect((await git.send({ method: "POST", path: "/login/oauth/access_token" })).status).toBe(
      403,
    );
    const api = await connect(granted, "api.github.com:443");
    expect((await api.send({ method: "POST", path: "/authorizations" })).status).toBe(403);
    expect(
      (await api.send({ method: "GET", path: "/user", host: "evil.example.com" })).status,
    ).toBe(421);
    expect(upstream.calls).toEqual([]);
  });

  test("a TLS name that does not match the tunnel is refused", async () => {
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const opened = await openTunnel({
      harness,
      port: granted.spec.loopbackProxyPort,
      uid: granted.spec.runAsUid,
      target: "github.com:443",
      ca: granted.spec.caCertificatePem,
      servername: "api.github.com",
    });
    tunnels.push(opened);
    const response = await opened.send({ method: "GET", path: "/user", host: "api.github.com" });
    expect(response.status).toBe(421);
    expect(upstream.calls).toEqual([]);
  });

  test("a redirect to a foreign host is blocked; a brokered one passes", async () => {
    upstream.handlers.set("GET api.github.com/repos/acme/moved", (_request, response) => {
      response.writeHead(302, { location: "https://evil.example.com/steal" });
      response.end();
    });
    upstream.handlers.set("GET api.github.com/repos/acme/renamed", (_request, response) => {
      response.writeHead(301, { location: "https://api.github.com/repositories/42" });
      response.end();
    });
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const blocked = await (
      await connect(granted, "api.github.com:443")
    ).send({
      method: "GET",
      path: "/repos/acme/moved",
    });
    expect(blocked.status).toBe(502);
    expect(blocked.headers.location).toBeUndefined();
    const passed = await (
      await connect(granted, "api.github.com:443")
    ).send({
      method: "GET",
      path: "/repos/acme/renamed",
    });
    expect(passed.status).toBe(301);
    expect(upstream.calls.filter((call) => call.host === "evil.example.com")).toEqual([]);
  });

  test("a grant revoked mid-lease stops the next request on the same keep-alive tunnel", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    const opened = await connect(granted, "github.com:443");
    expect((await opened.send(FETCH)).status).toBe(200);
    work.revoke();
    const denied = await opened.send(FETCH);
    expect(denied.status).toBe(403);
    expect(denied.body).not.toContain(ALICE_TOKEN);
    expect(upstream.calls).toHaveLength(1);
    expect(work.dispatches).toBe(2);
  });

  test("a grant version that changed before dispatch is not used", async () => {
    const work = new TestWork(ALICE_TOKEN);
    work.liveVersion = "v2";
    const granted = await startLease(work);
    expect((await (await connect(granted, "github.com:443")).send(FETCH)).status).toBe(403);
    expect(upstream.calls).toEqual([]);
  });

  test("ended work, a closed route and a stale keep-alive make no further calls", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    const opened = await connect(granted, "github.com:443");
    work.current = false;
    expect((await opened.send(FETCH)).status).toBe(403);
    work.current = true;
    const stale = await connect(granted, "github.com:443");
    await granted.egress.close();
    const after = await stale.send(FETCH).catch(() => undefined);
    expect(after === undefined || after.status === 0).toBe(true);
    expect((await connect(granted, "github.com:443")).status).toBe(0);
    expect(() => harness.host.launchSpec(Object.freeze(Object.create(null)))).toThrow(/not live/);
    expect(upstream.calls).toEqual([]);
  });

  test("a sibling uid or root in the same computer cannot use the route", async () => {
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    expect((await connect(granted, "github.com:443", granted.spec.runAsUid + 1)).status).toBe(0);
    expect((await connect(granted, "github.com:443", 0)).status).toBe(0);
    expect(upstream.calls).toEqual([]);
  });

  test("another DM's route cannot be borrowed and acts only as its owner", async () => {
    const alice = await startLease(new TestWork(ALICE_TOKEN), "dm-alice");
    const bob = await startLease(new TestWork(BOB_TOKEN), "dm-bob");
    expect(harness.launches).toBe(2);
    expect((await connect(alice, "api.github.com:443", bob.spec.runAsUid)).status).toBe(0);
    const own = await connect(bob, "api.github.com:443");
    expect(JSON.parse((await own.send({ method: "GET", path: "/user" })).body)).toEqual({
      principal: "bob",
    });
    expect(upstream.calls.map((call) => call.principal)).toEqual(["bob"]);
  });

  test("a registered job keeps its own route after the foreground route closes", async () => {
    const foreground = await startLease(new TestWork(ALICE_TOKEN));
    const job = await startLease(new TestWork(ALICE_TOKEN));
    expect(job.spec.runAsUid).not.toBe(foreground.spec.runAsUid);
    await foreground.egress.close();
    expect((await connect(foreground, "github.com:443", foreground.spec.runAsUid)).status).toBe(0);
    expect((await (await connect(job, "github.com:443")).send(FETCH)).status).toBe(200);
    expect(harness.launches).toBe(1);
  });

  test("a push claims its receipt before upstream contact and is never retried", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    const opened = await connect(granted, "github.com:443");
    expect((await opened.send(PUSH)).status).toBe(200);
    expect(work.claims).toEqual([
      expect.objectContaining({ kind: "git", effectClass: "mutation", bodySize: 4 }),
    ]);
    expect(work.outcomes).toEqual(["acknowledged"]);
    upstream.handlers.set("POST github.com/acme/repo.git/git-receive-pack", (request) =>
      request.socket.destroy(),
    );
    expect((await opened.send(PUSH)).status).toBe(502);
    expect(work.outcomes).toEqual(["acknowledged", "unknown"]);
    expect(upstream.calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });

  test("the receipt binds the exact body digest", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    const opened = await connect(granted, "github.com:443");
    await opened.send({ ...PUSH, body: "0000" });
    await opened.send({ ...PUSH, body: "0001" });
    const [first, second] = work.claims;
    expect(first?.bodyDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first?.bodyDigest).not.toBe(second?.bodyDigest);
  });

  test("a mutation without a receipt is not dispatched", async () => {
    const work = new TestWork(ALICE_TOKEN);
    work.allowMutations = false;
    const granted = await startLease(work);
    const api = await connect(granted, "api.github.com:443");
    const response = await api.send({
      method: "POST",
      path: "/repos/acme/repo/issues",
      body: "{}",
    });
    expect(response.status).toBe(403);
    expect(upstream.calls).toEqual([]);
  });

  test("a matched request dispatches once; a replay or foreign handle is refused", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    expect((await (await connect(granted, "github.com:443")).send(FETCH)).status).toBe(200);
    const host = harness.host;
    const used = work.lastRequest;
    expect(used).toBeDefined();
    if (!used) return;
    await expect(host.transport(used, "Bearer abcdefgh12345678")).rejects.toThrow(/already/);
    await expect(host.forwarder.forward(used, { kind: "read" })).rejects.toThrow(/already/);
    const forged = Object.freeze(Object.create(null));
    await expect(host.transport(forged, "Bearer abcdefgh12345678")).rejects.toThrow(
      /not a matched/,
    );
    expect(() => host.describe(forged)).toThrow(/not a matched/);
    expect(upstream.calls).toHaveLength(1);
  });

  test("a push over the spool limit or beyond capacity never reaches upstream", async () => {
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const big = "x".repeat(64 * 1024 + 1);
    const declared = await (await connect(granted, "github.com:443")).send({ ...PUSH, body: big });
    expect(declared.status).toBe(413);
    const chunked = await (
      await connect(granted, "github.com:443")
    ).send({
      ...PUSH,
      body: `${big.length.toString(16)}\r\n${big}\r\n0\r\n\r\n`,
      headers: { "transfer-encoding": "chunked", "content-length": "" },
    });
    expect(chunked.status).toBe(413);
    expect(upstream.calls).toEqual([]);
  });

  test("a second concurrent push waits for no spool and is refused", async () => {
    let release: () => void = () => undefined;
    upstream.handlers.set(
      "POST github.com/acme/repo.git/git-receive-pack",
      (_request, response) => {
        release = () => response.end("ok");
      },
    );
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const first = (await connect(granted, "github.com:443")).send(PUSH);
    await expect.poll(() => upstream.calls.length).toBe(1);
    const second = await (await connect(granted, "github.com:443")).send(PUSH);
    expect(second.status).toBe(503);
    release();
    expect((await first).status).toBe(200);
    expect(upstream.calls).toHaveLength(1);
  });

  test("an upstream that echoes the credential does not deliver it to the guest", async () => {
    upstream.handlers.set("GET api.github.com/repos/acme/echo", (request, response) => {
      const echoed = `${"x".repeat(70_000)}${request.headers.authorization ?? ""}${"y".repeat(10)}`;
      response.writeHead(200, { "content-length": Buffer.byteLength(echoed) });
      response.end(echoed);
    });
    upstream.handlers.set("GET api.github.com/repos/acme/header", (request, response) => {
      response.writeHead(200, { "x-echo": request.headers.authorization ?? "" });
      response.end("{}");
    });
    upstream.handlers.set("GET github.com/acme/repo.git/info/refs", (request, response) => {
      response.end(`basic=${(request.headers.authorization ?? "").split(" ")[1] ?? ""}`);
    });
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const body = await (
      await connect(granted, "api.github.com:443")
    ).send({
      method: "GET",
      path: "/repos/acme/echo",
    });
    expect(body.complete).toBe(false);
    expect(body.body).not.toContain(ALICE_TOKEN);
    const header = await (
      await connect(granted, "api.github.com:443")
    ).send({
      method: "GET",
      path: "/repos/acme/header",
    });
    expect(header.status).toBe(502);
    expect(JSON.stringify(header)).not.toContain(ALICE_TOKEN);
    const git = await (await connect(granted, "github.com:443")).send(FETCH);
    expect(git.body).not.toContain(Buffer.from(`x-access-token:${ALICE_TOKEN}`).toString("base64"));
  });

  test("the token is absent from diagnostics and denial bodies", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    const opened = await connect(granted, "github.com:443");
    await opened.send(FETCH);
    work.revoke();
    const denied = await opened.send(FETCH);
    expect(harness.diagnostics.join("\n")).not.toContain(ALICE_TOKEN);
    expect(JSON.stringify(denied)).not.toContain(ALICE_TOKEN);
  });

  test("an unreachable upstream fails closed and is not retried", async () => {
    upstream.close();
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    const push = await (await connect(granted, "github.com:443")).send(PUSH);
    expect(push.status).toBe(502);
    expect(work.outcomes).toEqual(["refused"]);
  });
});
