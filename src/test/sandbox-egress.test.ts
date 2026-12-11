import net from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  EGRESS_PLACEHOLDER,
  containerFactsOf,
  createEgressHost,
  githubCliProfile,
  processUidsOf,
  scopeEnforcementGap,
  sidecarRunArgs,
} from "../sandbox/egress/host.js";
import {
  approvedRedirect,
  classifyRequest,
  receivePackOutcome,
  socketOwner,
  withholdsJson,
} from "../sandbox/egress/proxy.js";
import {
  ALICE_TOKEN,
  BOB_TOKEN,
  TestWork,
  inProcessBroker,
  openTunnel,
  pkt,
  startFakeUpstream,
  type FakeUpstream,
  type InProcessBroker,
  type Lease,
  type Tunnel,
} from "./fixtures/egress/harness.js";

const HOSTS = ["github.com", "api.github.com", "evil.example.com"];
const EMPTY = Buffer.alloc(0);
const SEPARATE_TOKEN = "ghs_installationTokenIssuedElsewhere0123456789";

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

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return (_request: unknown, response: import("node:http").ServerResponse) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  };
}

const FETCH = { method: "GET", path: "/acme/repo.git/info/refs?service=git-upload-pack" };
const PUSH = { method: "POST", path: "/acme/repo.git/git-receive-pack", body: "0000" };
const graphql = (query: string) => JSON.stringify({ query });

describe("egress request matching", () => {
  test.each([
    [
      "github.com",
      "GET",
      "/acme/repo.git/info/refs?service=git-upload-pack",
      "read",
      "repo:acme/repo",
    ],
    ["github.com", "POST", "/acme/repo.git/git-upload-pack", "read", "repo:acme/repo"],
    [
      "github.com",
      "GET",
      "/acme/repo/info/refs?service=git-receive-pack",
      "read",
      "repo:acme/repo",
    ],
    ["github.com", "POST", "/acme/repo.git/git-receive-pack", "mutation", "repo:acme/repo"],
    ["api.github.com", "GET", "/user", "read", "viewer"],
    ["api.github.com", "GET", "/repos/acme/repo/pulls?state=open", "read", "repo:acme/repo"],
    ["api.github.com", "GET", "/repos/acme/repo/contents/src/main.ts", "read", "repo:acme/repo"],
    ["api.github.com", "POST", "/repos/acme/repo/issues", "mutation", "repo:acme/repo"],
    ["api.github.com", "PUT", "/repos/Acme/Repo/pulls/7/merge", "mutation", "repo:acme/repo"],
    ["api.github.com", "POST", "/user/repos", "mutation", "viewer"],
  ])("%s %s %s is a %s on %s", (origin, method, path, effectClass, resource) => {
    expect(classifyRequest(origin, method, path, EMPTY)).toMatchObject({ effectClass, resource });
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
    ["api.github.com", "POST", "/installation/token"],
    ["api.github.com", "GET", "/app"],
    ["api.github.com", "GET", "/repos/acme/repo/actions/secrets"],
    ["api.github.com", "GET", "/repos/acme/repo/actions/artifacts/1/zip"],
    ["api.github.com", "GET", "/repos/acme/repo/some-new-route"],
    ["api.github.com", "GET", "/repos/acme/repo/issues/7/unknown"],
    ["api.github.com", "POST", "/repos/acme/repo/transfer"],
    ["api.github.com", "POST", "/repos/acme/repo/actions/runners/registration-token"],
    ["api.github.com", "POST", "/repos/acme/repo/keys"],
    ["api.github.com", "POST", "/repos/acme/repo/hooks"],
    ["api.github.com", "PUT", "/repos/acme/repo/collaborators/mallory"],
    ["api.github.com", "DELETE", "/repos/acme/repo"],
    ["api.github.com", "POST", "/user/keys"],
    ["api.github.com", "PATCH", "/user"],
    ["api.github.com", "GET", "/repos/acme/repo/pulls?access_token=x"],
    ["api.github.com", "POST", "/repos/acme/repo/issues?x=1"],
    ["api.github.com", "GET", "/graphql"],
    ["api.github.com", "POST", "/graphql?x=1"],
  ])("denies %s %s %s", (origin, method, path) => {
    expect(classifyRequest(origin, method, path, EMPTY)).toHaveProperty("deny");
  });

  test("GraphQL fails closed for every document", () => {
    for (const body of [
      graphql("{ viewer { login } }"),
      graphql("mutation { addComment(input: {}) { id } }"),
      JSON.stringify([{ query: "{ a }" }]),
      "not json",
      "",
    ]) {
      expect(
        classifyRequest("api.github.com", "POST", "/graphql", Buffer.from(body)),
      ).toHaveProperty("deny");
    }
  });

  test("a redirect is approved only to a brokered HTTPS origin without signed parameters", () => {
    expect(approvedRedirect("api.github.com", "/repositories/1")).toBe(true);
    expect(approvedRedirect("api.github.com", "https://api.github.com/repositories/1")).toBe(true);
    expect(approvedRedirect("api.github.com", "https://evil.example.com/x")).toBe(false);
    expect(approvedRedirect("api.github.com", "http://api.github.com/x")).toBe(false);
    expect(approvedRedirect("api.github.com", "https://api.github.com:8443/x")).toBe(false);
    expect(approvedRedirect("api.github.com", "https://user:pw@api.github.com/x")).toBe(false);
    expect(approvedRedirect("api.github.com", "https://api.github.com/x?token=abc")).toBe(false);
    expect(approvedRedirect("github.com", "//evil.example.com/x")).toBe(false);
  });

  test("the socket peer is the one established kernel row, with its inode", () => {
    const header =
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
    const row = (
      sl: number,
      local: string,
      remote: string,
      state: string,
      uid: number,
      inode: number,
    ) => `   ${sl}: ${local} ${remote} ${state} 0:0 00:0 0 ${uid} 0 ${inode}`;
    const client = row(1, "0100007F:D431", "0100007F:9C40", "01", 123456, 777);
    const closing = row(3, "0100007F:D431", "0100007F:9C40", "06", 654321, 778);
    const accepted = {
      remoteAddress: "127.0.0.1",
      remotePort: 0xd431,
      localAddress: "127.0.0.1",
      localPort: 0x9c40,
    };
    expect(socketOwner([header, client, closing].join("\n"), accepted)).toEqual({
      uid: 123456,
      inode: "777",
    });
    expect(socketOwner([header, client, client].join("\n"), accepted)).toBeUndefined();
    expect(socketOwner([header, closing].join("\n"), accepted)).toBeUndefined();
  });

  test("the live process list must be readable to pick a uid", () => {
    expect(processUidsOf("UID PID\n0 1\n123456 9\n")).toEqual([0, 123456]);
    expect(() => processUidsOf("UID PID\nroot 1\n")).toThrow(/uid/);
  });

  test("a JSON body with any credential-shaped value is withheld whole", () => {
    const needles = ["sekret-token-value"];
    expect(withholdsJson({ name: "a", items: [1, "b", null] }, needles)).toBe(false);
    expect(withholdsJson({ download_url: "https://raw.example.com/a?token=abc" }, needles)).toBe(
      true,
    );
    expect(withholdsJson({ token: "x" }, needles)).toBe(true);
    expect(withholdsJson({ nested: [{ a: SEPARATE_TOKEN }] }, needles)).toBe(true);
    expect(withholdsJson({ a: "prefix sekret-token-value" }, needles)).toBe(true);
    expect(withholdsJson({ [SEPARATE_TOKEN]: 1 }, needles)).toBe(true);
    expect(withholdsJson({ url: "https://user:pw@example.com/" }, needles)).toBe(true);
  });

  test("a push outcome comes from the receive-pack report status", () => {
    const ok = Buffer.from(pkt("unpack ok\n") + pkt("ok refs/heads/main\n") + "0000");
    const ng = Buffer.from(
      pkt("unpack ok\n") + pkt("ng refs/heads/main non-fast-forward\n") + "0000",
    );
    const mixed = Buffer.from(
      pkt("unpack ok\n") + pkt("ok refs/heads/a\n") + pkt("ng refs/heads/b x\n") + "0000",
    );
    const banded = Buffer.from(
      pkt(`\u0001${pkt("unpack ok\n")}${pkt("ok refs/heads/main\n")}0000`) + "0000",
    );
    expect(receivePackOutcome(ok)).toBe("acknowledged");
    expect(receivePackOutcome(ng)).toBe("refused");
    expect(receivePackOutcome(mixed)).toBe("unknown");
    expect(receivePackOutcome(banded)).toBe("acknowledged");
    expect(receivePackOutcome(Buffer.from(pkt("unpack index-pack failed\n") + "0000"))).toBe(
      "refused",
    );
    expect(receivePackOutcome(Buffer.from("garbage"))).toBe("unknown");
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
    expect(scopeEnforcementGap(facts({ CapAdd: ["SYS_PTRACE"] }))).toMatch(/adds/);
    expect(scopeEnforcementGap(facts({ SecurityOpt: [] }))).toMatch(/escalation/);
    expect(scopeEnforcementGap(facts({ Privileged: true }))).toMatch(/privileged/);
    expect(scopeEnforcementGap(facts({ NetworkMode: "host" }))).toMatch(/network/);
    expect(scopeEnforcementGap(facts({ PidMode: "host" }))).toMatch(/process/);
    expect(scopeEnforcementGap(containerFactsOf("id", undefined))).toBeDefined();
  });

  test("a sandbox that keeps capabilities gets no route and no sidecar", async () => {
    harness = inProcessBroker(upstream, []);
    await expect(harness.lease(new TestWork(ALICE_TOKEN))).rejects.toThrow(/capabilities/);
    expect(harness.launches).toEqual([]);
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

  test("a uid held by a live process or issued before is never reissued, even when forced", async () => {
    const first = await startLease(new TestWork(ALICE_TOKEN));
    await first.egress.close();
    harness.candidates.push(...Array.from({ length: 64 }, () => first.spec.runAsUid));
    await expect(harness.lease(new TestWork(ALICE_TOKEN))).rejects.toThrow(/no unused work uid/);
    harness.liveUids.push(200_001);
    harness.candidates.push(...Array.from({ length: 64 }, () => 200_001));
    await expect(harness.lease(new TestWork(ALICE_TOKEN))).rejects.toThrow(/no unused work uid/);
    harness.candidates.push(0, 99, 200_002);
    expect((await startLease(new TestWork(ALICE_TOKEN))).spec.runAsUid).toBe(200_002);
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
  test("git fetch gets the owner's Basic credential, no guest auth and no unreviewed headers", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    const opened = await connect(granted, "github.com:443");
    const placeholder = Buffer.from(`x:${EGRESS_PLACEHOLDER}`).toString("base64");
    const response = await opened.send({
      ...FETCH,
      headers: {
        authorization: `Basic ${placeholder}`,
        cookie: "a=b",
        "x-github-otp": "1",
        forwarded: "x",
      },
    });
    expect(response.status).toBe(200);
    expect(upstream.calls).toEqual([
      expect.objectContaining({ host: "github.com", principal: "alice", sawPlaceholder: false }),
    ]);
    expect(
      upstream.calls[0]?.headers.filter((name) =>
        ["cookie", "x-github-otp", "forwarded"].includes(name),
      ),
    ).toEqual([]);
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

  test("token-issuing, unknown and cross-host routes never reach upstream", async () => {
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const git = await connect(granted, "github.com:443");
    expect((await git.send({ method: "POST", path: "/login/oauth/access_token" })).status).toBe(
      403,
    );
    const api = await connect(granted, "api.github.com:443");
    for (const [method, path] of [
      ["POST", "/authorizations"],
      ["POST", "/app/installations/1/access_tokens"],
      ["POST", "/installation/token"],
      ["GET", "/repos/acme/repo/some-new-route"],
      ["POST", "/repos/acme/repo/transfer"],
    ]) {
      expect((await api.send({ method: method ?? "", path: path ?? "" })).status).toBe(403);
    }
    expect(
      (await api.send({ method: "GET", path: "/user", host: "evil.example.com" })).status,
    ).toBe(421);
    expect(upstream.calls).toEqual([]);
  });

  test("a resource outside the enrolled set makes no upstream call", async () => {
    const work = new TestWork(ALICE_TOKEN);
    work.resources = ["repo:acme/repo"];
    const granted = await startLease(work);
    const api = await connect(granted, "api.github.com:443");
    expect((await api.send({ method: "GET", path: "/repos/other/secret" })).status).toBe(403);
    expect((await api.send({ method: "GET", path: "/repos/acme/repo" })).status).toBe(200);
    expect(upstream.calls.map((call) => call.path)).toEqual(["/repos/acme/repo"]);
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
    expect(
      (await opened.send({ method: "GET", path: "/user", host: "api.github.com" })).status,
    ).toBe(421);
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
    ).send({ method: "GET", path: "/repos/acme/moved" });
    expect(blocked.status).toBe(502);
    expect(blocked.headers.location).toBeUndefined();
    const passed = await (
      await connect(granted, "api.github.com:443")
    ).send({ method: "GET", path: "/repos/acme/renamed" });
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

  test("a sibling uid or root in the same computer cannot open the route", async () => {
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    expect((await connect(granted, "github.com:443", granted.spec.runAsUid + 1)).status).toBe(0);
    expect((await connect(granted, "github.com:443", 0)).status).toBe(0);
    expect(upstream.calls).toEqual([]);
  });

  test("another DM's route cannot be borrowed and acts only as its owner", async () => {
    const alice = await startLease(new TestWork(ALICE_TOKEN), "dm-alice");
    const bob = await startLease(new TestWork(BOB_TOKEN), "dm-bob");
    expect(harness.launches.map((launch) => launch.containerId)).toEqual([
      "id-dm-alice",
      "id-dm-bob",
    ]);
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
    expect((await connect(foreground, "github.com:443")).status).toBe(0);
    expect((await (await connect(job, "github.com:443")).send(FETCH)).status).toBe(200);
    expect(harness.launches).toHaveLength(2);
  });

  test("a request handle from one work is refused by another work's transport", async () => {
    const aliceWork = new TestWork(ALICE_TOKEN);
    const bobWork = new TestWork(BOB_TOKEN);
    const alice = await startLease(aliceWork);
    const bob = await startLease(bobWork);
    expect((await (await connect(alice, "github.com:443")).send(FETCH)).status).toBe(200);
    const foreign = aliceWork.lastRequest;
    expect(foreign).toBeDefined();
    if (!foreign) return;
    await expect(bob.channel.transport(foreign, "Bearer abcdefgh12345678")).rejects.toThrow(
      /another work/,
    );
    await expect(
      bob.channel.forwarder.forward(foreign, { kind: "read", request: foreign }),
    ).rejects.toThrow(/another work/);
    expect(() => bob.channel.describe(foreign)).toThrow(/another work/);
    await expect(alice.channel.transport(foreign, "Bearer abcdefgh12345678")).rejects.toThrow(
      /already/,
    );
    const forged = Object.freeze(Object.create(null));
    await expect(alice.channel.transport(forged, "Bearer abcdefgh12345678")).rejects.toThrow(
      /not a matched/,
    );
    expect(upstream.calls).toHaveLength(1);
  });

  test("a dispatcher wired to the wrong work's transport makes no upstream call", async () => {
    const victim = await startLease(new TestWork(BOB_TOKEN), "dm-alice");
    const crossed = harness.host.workChannel("dm-alice", () => "active");
    const egress = crossed.open({
      issueReadEffect: (request) => ({ kind: "read", request }),
      authorizeMutation: () => Promise.reject(new Error("no")),
      dispatch: (request) => victim.channel.transport(request, `Bearer ${BOB_TOKEN}`),
    });
    const spec = harness.host.launchSpec(await egress.attach());
    leases.push({ channel: crossed, egress, spec });
    const tunnel = await openTunnel({
      harness,
      port: spec.loopbackProxyPort,
      uid: spec.runAsUid,
      target: "api.github.com:443",
      ca: spec.caCertificatePem,
    });
    tunnels.push(tunnel);
    expect((await tunnel.send({ method: "GET", path: "/user" })).status).toBe(403);
    expect(upstream.calls).toEqual([]);
  });

  test("a push claims its receipt before upstream contact and its outcome is the report status", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    const opened = await connect(granted, "github.com:443");
    expect((await opened.send(PUSH)).status).toBe(200);
    expect(work.claims).toEqual([
      expect.objectContaining({ kind: "git", effectClass: "mutation", bodySize: 4 }),
    ]);
    upstream.handlers.set(
      "POST github.com/acme/repo.git/git-receive-pack",
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/x-git-receive-pack-result" });
        response.end(pkt("unpack ok\n") + pkt("ng refs/heads/main non-fast-forward\n") + "0000");
      },
    );
    expect((await opened.send(PUSH)).status).toBe(200);
    upstream.handlers.set("POST github.com/acme/repo.git/git-receive-pack", (request) =>
      request.socket.destroy(),
    );
    expect((await opened.send(PUSH)).status).toBe(502);
    expect(work.outcomes).toEqual(["acknowledged", "refused", "unknown"]);
    expect(upstream.calls.filter((call) => call.method === "POST")).toHaveLength(3);
  });

  test("GraphQL makes no upstream call, with or without a receipt", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    const api = await connect(granted, "api.github.com:443");
    for (const body of [
      graphql("{ viewer { login } }"),
      graphql("mutation { addComment(input: {}) { id } }"),
    ]) {
      expect((await api.send({ method: "POST", path: "/graphql", body })).status).toBe(403);
    }
    expect(work.claims).toEqual([]);
    expect(upstream.calls).toEqual([]);
  });

  test("a redirected or refused REST mutation is not reported as success", async () => {
    upstream.handlers.set("POST api.github.com/repos/acme/repo/issues", (_request, response) => {
      response.writeHead(307, { location: "https://api.github.com/repos/acme/other/issues" });
      response.end();
    });
    upstream.handlers.set(
      "PATCH api.github.com/repos/acme/repo/issues/1",
      json(422, { message: "Validation Failed" }),
    );
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    const api = await connect(granted, "api.github.com:443");
    await api.send({ method: "POST", path: "/repos/acme/repo/issues", body: "{}" });
    await api.send({ method: "PATCH", path: "/repos/acme/repo/issues/1", body: "{}" });
    expect(work.outcomes).toEqual(["unknown", "refused"]);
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

  test("a push over the spool limit never reaches upstream", async () => {
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const big = "x".repeat(64 * 1024 + 1);
    expect(
      (await (await connect(granted, "github.com:443")).send({ ...PUSH, body: big })).status,
    ).toBe(413);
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

  test("a second concurrent push is refused without upstream contact", async () => {
    let release: () => void = () => undefined;
    upstream.handlers.set(
      "POST github.com/acme/repo.git/git-receive-pack",
      (_request, response) => {
        release = () => {
          response.writeHead(200, { "content-type": "application/x-git-receive-pack-result" });
          response.end(pkt("unpack ok\n") + pkt("ok refs/heads/main\n") + "0000");
        };
      },
    );
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const first = (await connect(granted, "github.com:443")).send(PUSH);
    await expect.poll(() => upstream.calls.length).toBe(1);
    expect((await (await connect(granted, "github.com:443")).send(PUSH)).status).toBe(503);
    release();
    expect((await first).status).toBe(200);
    expect(upstream.calls).toHaveLength(1);
  });

  test.each([
    [
      "a compressed echo",
      "GET api.github.com/repos/acme/a",
      (auth: string) => [
        200,
        { "content-type": "application/json", "content-encoding": "gzip" },
        gzipSync(JSON.stringify({ a: auth })),
      ],
    ],
    [
      "a separately issued token in JSON",
      "GET api.github.com/repos/acme/b",
      () => [
        200,
        { "content-type": "application/json" },
        JSON.stringify({ token: { value: SEPARATE_TOKEN } }),
      ],
    ],
    [
      "a base64 echo in JSON",
      "GET api.github.com/repos/acme/c",
      (auth: string) => [
        200,
        { "content-type": "application/json" },
        JSON.stringify({ a: Buffer.from(auth.split(" ")[1] ?? "").toString("base64") }),
      ],
    ],
    [
      "a credential in a header value",
      "GET api.github.com/repos/acme/d",
      (auth: string) => [200, { "content-type": "application/json", link: auth }, "{}"],
    ],
    [
      "an HTML diagnostic body",
      "GET api.github.com/repos/acme/e",
      () => [500, { "content-type": "text/html" }, "<html>trace</html>"],
    ],
    [
      "a Git response with the wrong media type",
      "GET github.com/acme/repo.git/info/refs",
      () => [200, { "content-type": "text/plain" }, "plain"],
    ],
  ])("%s is withheld from the guest", async (_name, key, reply) => {
    upstream.handlers.set(key, (request, response) => {
      const [status, headers, body] = reply(request.headers.authorization ?? "") as [
        number,
        Record<string, string>,
        string | Buffer,
      ];
      response.writeHead(status, headers);
      response.end(body);
    });
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const [, hostAndPath = ""] = key.split(" ");
    const origin = hostAndPath.startsWith("github.com") ? "github.com" : "api.github.com";
    const path =
      hostAndPath.slice(origin.length) +
      (origin === "github.com" ? "?service=git-upload-pack" : "");
    const response = await (await connect(granted, `${origin}:443`)).send({ method: "GET", path });
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.body).toMatch(/withheld/);
    expect(JSON.stringify(response)).not.toContain(ALICE_TOKEN);
    expect(JSON.stringify(response)).not.toContain(SEPARATE_TOKEN);
    expect(JSON.stringify(response)).not.toContain("trace");
  });

  test("a signed URL withholds the whole body; unlisted headers are dropped", async () => {
    upstream.handlers.set(
      "GET api.github.com/repos/acme/repo/contents/a.txt",
      json(200, { name: "a.txt", download_url: "https://raw.example.com/a.txt?token=SIGNED" }),
    );
    upstream.handlers.set(
      "GET api.github.com/repos/acme/repo",
      json(
        200,
        { name: "repo" },
        {
          "x-oauth-scopes": "repo",
          "github-authentication-token-expiration": "soon",
          "x-ratelimit-remaining": "10",
        },
      ),
    );
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const api = await connect(granted, "api.github.com:443");
    const signed = await api.send({ method: "GET", path: "/repos/acme/repo/contents/a.txt" });
    expect(signed.status).toBe(502);
    expect(signed.body).not.toContain("SIGNED");
    expect(signed.body).not.toContain("a.txt");
    const plain = await api.send({ method: "GET", path: "/repos/acme/repo" });
    expect(JSON.parse(plain.body)).toEqual({ name: "repo" });
    expect(plain.headers["x-oauth-scopes"]).toBeUndefined();
    expect(plain.headers["github-authentication-token-expiration"]).toBeUndefined();
    expect(plain.headers["x-ratelimit-remaining"]).toBe("10");
  });

  test("a credential in an unlisted header withholds the whole response", async () => {
    upstream.handlers.set("GET api.github.com/repos/acme/repo", (request, response) => {
      response.writeHead(200, {
        "content-type": "application/json",
        "x-debug": request.headers.authorization ?? "",
      });
      response.end(JSON.stringify({ name: "repo" }));
    });
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const response = await (
      await connect(granted, "api.github.com:443")
    ).send({ method: "GET", path: "/repos/acme/repo" });
    expect(response.status).toBe(502);
    expect(JSON.stringify(response)).not.toContain(ALICE_TOKEN);
    expect(response.body).not.toContain('repo"');
  });

  test("an allowed Git pack response streams through unchanged", async () => {
    const pack = pkt("NAK\n") + "PACK" + "x".repeat(100_000);
    upstream.handlers.set("POST github.com/acme/repo.git/git-upload-pack", (_request, response) => {
      response.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
      response.end(pack);
    });
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const response = await (
      await connect(granted, "github.com:443")
    ).send({
      method: "POST",
      path: "/acme/repo.git/git-upload-pack",
      body: "0000",
    });
    expect(response).toMatchObject({ status: 200, body: pack, complete: true });
  });

  test("an upstream that echoes the credential in a Git stream is cut", async () => {
    upstream.handlers.set("GET github.com/acme/repo.git/info/refs", (request, response) => {
      response.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
      response.end(`${"x".repeat(70_000)}${request.headers.authorization ?? ""}`);
    });
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const response = await (await connect(granted, "github.com:443")).send(FETCH);
    expect(response.complete).toBe(false);
    expect(response.body).not.toContain(
      Buffer.from(`x-access-token:${ALICE_TOKEN}`).toString("base64"),
    );
  });

  test("diagnostics are fixed codes even when dispatch fails with a secret", async () => {
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    work.liveVersion = `leak-${ALICE_TOKEN}`;
    await (await connect(granted, "github.com:443")).send(FETCH);
    upstream.close();
    work.liveVersion = "v1";
    await (await connect(granted, "github.com:443")).send(FETCH);
    expect(harness.diagnostics.length).toBeGreaterThan(0);
    expect(harness.diagnostics.every((code) => /^[a-z][a-z-]*$/.test(code))).toBe(true);
    expect(harness.diagnostics.join("\n")).not.toContain(ALICE_TOKEN);
  });

  test("an unreachable upstream fails closed and is not retried", async () => {
    upstream.close();
    const work = new TestWork(ALICE_TOKEN);
    const granted = await startLease(work);
    expect((await (await connect(granted, "github.com:443")).send(PUSH)).status).toBe(502);
    expect(work.outcomes).toEqual(["refused"]);
  });
});

describe("egress sidecar lifecycle", () => {
  test("each work gets its own sidecar bound to the instance and a fresh generation", async () => {
    const first = await startLease(new TestWork(ALICE_TOKEN));
    const second = await startLease(new TestWork(ALICE_TOKEN));
    expect(harness.launches).toHaveLength(2);
    const [a, b] = harness.launches;
    expect(a?.containerId).toBe("id-dm-alice");
    expect(b?.containerId).toBe("id-dm-alice");
    expect(a?.generation).toMatch(/^[0-9a-f]{32}$/);
    expect(a?.generation).not.toBe(b?.generation);
    expect(first.spec.loopbackProxyPort).not.toBe(second.spec.loopbackProxyPort);
  });

  test("close resolves only after the sidecar has exited and its connections are gone", async () => {
    const granted = await startLease(new TestWork(ALICE_TOKEN));
    const opened = await connect(granted, "github.com:443");
    expect((await opened.send(FETCH)).status).toBe(200);
    await granted.egress.close();
    expect(harness.exited).toBe(1);
    const after = await opened.send(FETCH).catch(() => undefined);
    expect(after === undefined || after.status === 0).toBe(true);
    expect((await connect(granted, "github.com:443")).status).toBe(0);
    expect(upstream.calls).toHaveLength(1);
  });

  test("recovery removes every egress sidecar left by a previous process", async () => {
    const commands: string[][] = [];
    const host = createEgressHost({
      engine: "test-engine",
      image: "test-image",
      upstreamCa: undefined,
      engineCommand: async (args) => {
        commands.push(args);
        return args[0] === "ps" ? "aaa111\nbbb222\n" : "";
      },
    });
    await host.recover();
    expect(commands).toEqual([
      ["ps", "-aq", "--filter", "label=mikan.egress-generation"],
      ["rm", "-f", "aaa111", "bbb222"],
    ]);
  });

  test("the launcher binds the instance and generation, with no name, shared pid or added caps", () => {
    const args = sidecarRunArgs("image:tag", {
      container: "dm",
      containerId: "abc123",
      generation: "f".repeat(32),
    });
    const text = args.slice(0, -1).join(" ");
    expect(args).toEqual(
      expect.arrayContaining(["--network", "container:abc123", "--cap-drop", "ALL"]),
    );
    expect(args).toEqual(expect.arrayContaining(["--label", "mikan.egress-instance=abc123"]));
    expect(args).toEqual(
      expect.arrayContaining(["--label", `mikan.egress-generation=${"f".repeat(32)}`]),
    );
    expect(args).toEqual(expect.arrayContaining(["--env", "NODE_OPTIONS=", "--disable-sigusr1"]));
    expect(args.indexOf("--disable-sigusr1")).toBeGreaterThan(args.indexOf("image:tag"));
    expect(text).not.toMatch(/--name\b|--pid\b|--cap-add|--inspect|SYS_PTRACE|DAC_READ_SEARCH/);
    expect(args).toEqual(expect.arrayContaining(["--user", "65534:65534"]));
  });
});
