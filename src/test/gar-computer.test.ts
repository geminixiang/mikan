import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, onTestFinished, test, vi } from "vitest";
import { officeInstallations } from "../office/installations.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { publicOccurrenceFixture } from "./fixtures/public-occurrence.js";
import { materializeWorkspace } from "../office/projection.js";
import { SandboxBridges } from "../sandbox/bridges.js";
import type { GarGrant } from "../vault/types.js";
import { GarComputerProvisioning } from "../sandbox/gar-computer.js";
import * as stream from "../sandbox/computer-relay.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { createWorkspace } from "./workspace-fixture.js";

const npm = "us-central1-npm.pkg.dev";
const python = "us-central1-python.pkg.dev";
const prefix = "/acme-lab/tools";
const roots = [
  `https://${npm}${prefix}`,
  `https://${npm}/acme-lab/extra`,
  `https://${python}${prefix}`,
];
const id = "a".repeat(64);
const metadata = prefix + "/@acme%2fdemo";
const address = { platform: "slack" as const, conversationId: "D123" };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "gar-computer-"));
  const workspace = createWorkspace({ root: join(root, "work"), stateDir: join(root, "state") });
  const life = new AbortController();
  const download = vi.fn<GarGrant["download"]>(
    async ({ segments, method, beforeSend, start, write, signal }) => {
      if (!(await beforeSend())) throw Error("retired");
      if (segments.at(-1) === "missing") return 404;
      start(segments[0] === npm ? "application/json" : "text/html", 2);
      if (method === "GET") await write(Buffer.from("ok"), signal);
      return;
    },
  );
  const grant = { signal: life.signal, current: () => !life.signal.aborted, roots, download };
  const owner = { open: vi.fn(async () => grant) };
  const ownerFor = vi.fn<() => typeof owner | undefined>(() => owner);
  let changed = false;
  let started = "2026-01-01T00:00:00Z";
  const inspect = vi.fn(async (key: string) =>
    [
      id,
      "true",
      started,
      SandboxBridges.networkName(key) +
        "=" +
        "2".repeat(64) +
        "/" +
        "3".repeat(64) +
        ";" +
        (changed ? "other=network;" : ""),
    ].join("\t"),
  );
  const server = net.createServer();
  const listen = vi.spyOn(stream, "listenRelay").mockImplementation(async (options) => {
    server.on("connection", options.accept);
    options.signal.addEventListener("abort", () => server.off("connection", options.accept), {
      once: true,
    });
    if (server.listening) return;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  });
  const files = new Map([
    ["/etc/hosts", "127.0.0.1 localhost\n"],
    ["/etc/ssl/certs/ca-certificates.crt", "public\n"],
  ]);
  const run = vi.fn(async (args: string[]) => {
    expect(args.slice(0, -1)).toEqual(["exec", id, "/usr/local/bin/node", "-e"]);
    loadGuest(args.at(-1)!, files);
    return { stdout: "" };
  });
  const broker = new GarComputerProvisioning(ownerFor, inspect, () => "synthetic", run);
  onTestFinished(() => {
    broker.reset();
    life.abort();
    server.close();
    listen.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });
  const open = (created = false) =>
    withAdmittedProjection(workspace, address, async (projection) => {
      const { key, mounts } = materializeWorkspace(projection);
      await broker.ensure(
        key,
        id,
        {
          projection,
          mounts: [...mounts],
          conversationId: address.conversationId,
        },
        created,
      );
      return key;
    });
  return {
    open,
    files,
    run,
    workspace,
    ownerFor,
    listen,
    grant,
    owner,
    inspect,
    broker,
    server,
    restart: () => {
      started = "2026-01-02T00:00:00Z";
    },
    unlink: () => life.abort(),
    change: () => {
      changed = true;
    },
  };
}

test("only a confirmed direct projection with a verified immutable engine endpoint attaches", async () => {
  const f = fixture();
  await f.broker.ensure("other", id, {});
  expect(f.owner.open).not.toHaveBeenCalled();
  const snapshots = officeInstallations(f.workspace, installSessionStorage);
  const channel = vi.fn(async () => {});
  await publicOccurrenceFixture(
    () => true,
    snapshots,
    "acme",
    async (turn) => {
      const projection = turn.context.message.projection!;
      const { key, mounts } = materializeWorkspace(projection);
      await f.broker.ensure(key, id, { projection, mounts: [...mounts], conversationId: "C123" });
      await channel();
    },
  ).receipt("C123", "1")();
  expect(channel).toHaveBeenCalledOnce();
  expect(f.ownerFor).not.toHaveBeenCalled();
  f.ownerFor.mockReturnValueOnce(undefined);
  expect(f.broker.guestEnv(await f.open())).toBeUndefined();
  expect(f.listen).not.toHaveBeenCalled();
  f.change();
  await withAdmittedProjection(f.workspace, address, async (projection) => {
    const { key, mounts } = materializeWorkspace(projection);
    await expect(
      f.broker.ensure(key, id, { projection, mounts: [], conversationId: address.conversationId }),
    ).rejects.toThrow("Foreign computer projection");
    await expect(
      f.broker.ensure(key, id, {
        projection,
        mounts: [...mounts],
        conversationId: address.conversationId,
      }),
    ).rejects.toThrow("Unverified egress computer");
  });
  expect(f.owner.open).not.toHaveBeenCalled();
  expect(f.listen).not.toHaveBeenCalled();
});

test("one linked computer, two GAR names, exact roots, native HTTPS trust and no GitHub", async () => {
  const f = fixture();
  const key = await f.open();
  await f.open();
  expect(f.listen).toHaveBeenCalledOnce();
  const options = f.listen.mock.calls[0]![0];
  expect([options.instance, options.listen]).toEqual([id, 443]);
  const env = f.broker.guestEnv(key)!;
  expect(Object.keys(env).toSorted()).toEqual(["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]);
  const hosts = "127.0.0.1 localhost\n192.0.2.1 existing.example\n";
  const files = new Map([
    ["/etc/hosts", "127.0.0.1 old-npm.pkg.dev # mikan-gar\n" + hosts],
    ["/etc/ssl/certs/ca-certificates.crt", "existing-public-roots\n"],
  ]);
  const events = loadGuest(options.guestSetup!, files);
  const ca = files.get(env.NODE_EXTRA_CA_CERTS!)!;
  const leaf = new X509Certificate(ca);
  expect(leaf.ca).toBe(false);
  expect(leaf.subjectAltName).toBe(`DNS:${npm}, DNS:${python}`);
  expect(files.get(env.SSL_CERT_FILE!)).toBe("existing-public-roots\n" + ca);
  expect(files.get("/etc/hosts")).toContain(hosts);
  expect(files.get("/etc/hosts")).not.toContain("old-npm.pkg.dev");
  expect(files.get("/etc/hosts")).toContain("127.0.0.1 " + python);
  expect(files.get("/etc/hosts")?.split(npm)).toHaveLength(2);
  const { port } = f.server.address() as AddressInfo;
  const request = (path = metadata, host = npm, opts: https.RequestOptions = {}) =>
    new Promise<{ status?: number; body: string; type?: string } | undefined>((resolve) => {
      const req = https.request(
        {
          host: "127.0.0.1",
          port,
          path,
          servername: host,
          ca,
          agent: false,
          ...opts,
          headers: { host, ...opts.headers },
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk.toString()));
          res.on("end", () =>
            resolve({ status: res.statusCode, body, type: res.headers["content-type"] }),
          );
          res.on("error", () => resolve(undefined));
        },
      );
      req.on("error", () => resolve(undefined));
      req.end();
    });
  expect(await request()).toEqual({ status: 200, body: "ok", type: "application/json" });
  expect(f.grant.download.mock.calls[0]?.[0].segments).toEqual([
    npm,
    "acme-lab",
    "tools",
    "@acme%2fdemo",
  ]);
  expect(await request(prefix + "/simple/demo/", python)).toEqual({
    status: 200,
    body: "ok",
    type: "text/html",
  });
  expect(f.grant.download.mock.calls[1]?.[0].segments.at(-1)).toBe("");
  expect(await request("/acme-lab/extra/demo", npm, { method: "HEAD" })).toMatchObject({
    status: 200,
    body: "",
  });
  expect(await request(prefix + "/missing")).toMatchObject({ status: 404, body: "" });
  for (const path of [
    "/acme-lab/extra/demo",
    "/acme-lab/tools2/demo",
    prefix + "/../extra/demo",
    prefix + "/%2e%2e/extra/demo",
    prefix + "/demo?x=1",
  ])
    expect(await request(path, python)).toMatchObject({ status: 403 });
  for (const opts of [
    { method: "POST" },
    { headers: { host: python } },
    { headers: { authorization: "Bearer invalid" } },
    { headers: { range: "bytes=0-1" } },
  ])
    expect(await request(metadata, npm, opts)).toMatchObject({ status: 403 });
  expect(f.grant.download).toHaveBeenCalledTimes(4);
  f.unlink();
  expect(options.signal.aborted).toBe(true);
  expect(f.broker.guestEnv(key)).toBeUndefined();
  f.server.close();
  expect(await request()).toBeUndefined();
  expect(f.grant.download).toHaveBeenCalledTimes(4);
  events.get("SIGTERM")!();
  expect(files.get("/etc/hosts")).toBe(hosts);
});

test("invalid engine observation releases the listener", async () => {
  const f = fixture();
  const key = await f.open();
  const { signal } = f.listen.mock.calls[0]![0];
  expect(signal.aborted).toBe(false);
  f.change();
  await withAdmittedProjection(f.workspace, address, async (projection) => {
    const { mounts } = materializeWorkspace(projection);
    await expect(
      f.broker.ensure(key, id, {
        projection,
        mounts: [...mounts],
        conversationId: address.conversationId,
      }),
    ).rejects.toThrow("Unverified egress computer");
  });
  expect(signal.aborted).toBe(true);
  expect(f.broker.guestEnv(key)).toBeUndefined();
});

test("relay loss, a restart and re-link each replace one listener without reviving an old grant", async () => {
  const f = fixture();
  const key = await f.open();
  const first = f.listen.mock.calls[0]![0];
  first.failed();
  expect(first.signal.aborted).toBe(true);
  expect(f.broker.guestEnv(key)).toBeUndefined();
  await f.open();
  const second = f.listen.mock.calls[1]![0];
  expect(second.signal.aborted).toBe(false);
  f.restart();
  await f.open();
  expect(second.signal.aborted).toBe(true);
  const third = f.listen.mock.calls[2]![0];
  expect(third.signal.aborted).toBe(false);
  f.unlink();
  expect(third.signal.aborted).toBe(true);
  const nextGrant = {
    ...f.grant,
    signal: new AbortController().signal,
    current: () => true,
    roots: [roots[0]!],
  };
  f.ownerFor.mockReturnValue({ open: vi.fn(async () => nextGrant) });
  await f.open();
  const fourth = f.listen.mock.calls[3]![0];
  expect(fourth.signal.aborted).toBe(false);
  expect(fourth.guestSetup?.includes(python)).toBe(false);
  expect(fourth.guestSetup?.includes(npm)).toBe(true);
  f.broker.retire(key);
  expect(fourth.signal.aborted).toBe(true);
});

function loadGuest(setup: string, files: Map<string, string>) {
  const events = new Map<string, () => void>();
  const fs = {
    mkdirSync() {},
    readFileSync: (p: string) => files.get(p),
    writeFileSync: (p: string, v: string) => files.set(p, v),
    renameSync: (p: string, q: string) => {
      files.set(q, files.get(p)!);
      files.delete(p);
    },
  };
  expect(setup.includes("PRIVATE KEY")).toBe(false);
  runInNewContext(setup, {
    require: () => fs,
    process: {
      once: (event: string, fn: () => void) => {
        events.set(event, fn);
      },
      exit: () => events.get("exit")!(),
    },
  });
  return events;
}

test("a newly approved root is available at next provision; stable root sets reuse the relay", async () => {
  const f = fixture();
  const firstRoot = roots[0]!;
  f.owner.open.mockResolvedValueOnce({ ...f.grant, roots: [firstRoot] });
  const key = await f.open();
  const prior = f.listen.mock.calls[0]![0];
  const files = new Map([
    ["/etc/hosts", "127.0.0.1 localhost\n"],
    ["/etc/ssl/certs/ca-certificates.crt", "public\n"],
  ]);
  const oldGuest = loadGuest(prior.guestSetup!, files);
  expect(files.get("/etc/hosts")).not.toContain(python);
  await f.open();
  expect(f.owner.open).toHaveBeenCalledTimes(2);
  expect(prior.signal.aborted).toBe(true);
  const next = f.listen.mock.calls[1]![0];
  const newGuest = loadGuest(next.guestSetup!, files);
  const merged = files.get("/etc/hosts");
  expect(merged).toContain(python);
  oldGuest.get("exit")!();
  expect(files.get("/etc/hosts")).toBe(merged);
  f.ownerFor.mockReturnValue({ ...f.owner });
  const fresh = vi.fn(f.grant.download.getMockImplementation()!);
  f.owner.open.mockResolvedValueOnce({ ...f.grant, roots: roots.toReversed(), download: fresh });
  await f.open();
  expect(f.owner.open).toHaveBeenCalledTimes(3);
  expect(f.listen).toHaveBeenCalledTimes(2);
  expect(next.signal.aborted).toBe(false);
  const { port } = f.server.address() as AddressInfo;
  const ca = files.get(f.broker.guestEnv(key)!.NODE_EXTRA_CA_CERTS)!;
  const req = https.get({
    host: "127.0.0.1",
    port,
    path: prefix + "/simple/demo/",
    servername: python,
    headers: { host: python },
    ca,
    agent: false,
  });
  const [res] = await once(req, "response");
  res.resume();
  expect(res.statusCode).toBe(200);
  expect(fresh).toHaveBeenCalledOnce();
  expect(f.grant.download).not.toHaveBeenCalled();
  f.owner.open.mockResolvedValueOnce({ ...f.grant, roots: [] });
  await f.open();
  expect(next.signal.aborted).toBe(true);
  expect(f.broker.guestEnv(key)).toBeUndefined();
  newGuest.get("exit")!();
  expect(files.get("/etc/hosts")).toBe("127.0.0.1 localhost\n");
});

test("retiring a live exec stream gives guest cleanup EOF before stopping the engine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gar-relay-"));
  const engine = join(dir, "synthetic");
  const trace = join(dir, "exit");
  const life = new AbortController();
  onTestFinished(() => {
    life.abort();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(
    engine,
    `#!/bin/sh
exec "${process.execPath}" "$5" "$6"
`,
    { mode: 0o700 },
  );
  const failed = vi.fn();
  await stream.startRelay({
    engine,
    instance: id,
    path: join(dir, "s"),
    listen: 0,
    signal: life.signal,
    failed,
    guestSetup: `process.once('exit',()=>require('node:fs').writeFileSync(${JSON.stringify(trace)},'clean'));`,
  });
  life.abort();
  await vi.waitFor(() => expect(readFileSync(trace, "utf8")).toBe("clean"), { timeout: 1500 });
  expect(failed).not.toHaveBeenCalled();
});

test.each(["relay killed", "retired", "daemon restarted"])(
  "unlinked native access after %s removes only stale GAR mappings once",
  async (loss) => {
    const f = fixture();
    const hosts = `127.0.0.1 localhost\n127.0.0.1 ${npm} # user-mapping\n127.0.0.1 other.example # mikan-gar\n`;
    f.files.set("/etc/hosts", hosts);
    const key = await f.open(true);
    const attachment = f.listen.mock.calls[0]![0];
    loadGuest(attachment.guestSetup!, f.files);
    expect(f.files.get("/etc/hosts")).toContain(python);
    attachment.failed();
    if (loss === "retired") f.broker.retire(key);
    if (loss === "daemon restarted") f.broker.reset();
    f.unlink();
    f.ownerFor.mockReturnValue(undefined);
    await f.open();
    expect(f.files.get("/etc/hosts")).toBe(hosts);
    await f.open();
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.listen).toHaveBeenCalledOnce();
  },
);

test("no cleanup exec on new unlinked DMs, rechecked once on first provision after startup", async () => {
  const f = fixture();
  f.ownerFor.mockReturnValue(undefined);
  await f.open(true);
  await f.open();
  expect(f.run).not.toHaveBeenCalled();
  f.broker.reset();
  await f.open();
  await f.open();
  expect(f.run).toHaveBeenCalledOnce();
});

test("same-host repository updates preserve TLS trust for running clients", async () => {
  const f = fixture();
  f.owner.open.mockResolvedValueOnce({ ...f.grant, roots: roots.slice(0, 1) });
  const key = await f.open();
  const first = f.listen.mock.calls[0]![0];
  const files = new Map([
    ["/etc/hosts", "127.0.0.1 localhost\n"],
    ["/etc/ssl/certs/ca-certificates.crt", "public\n"],
  ]);
  loadGuest(first.guestSetup!, files);
  const ca = files.get(f.broker.guestEnv(key)!.NODE_EXTRA_CA_CERTS)!;
  const { port } = f.server.address() as AddressInfo;
  async function read(path: string) {
    const req = https.get({
      host: "127.0.0.1",
      port,
      path,
      servername: npm,
      headers: { host: npm },
      ca,
      agent: false,
    });
    const [res] = await once(req, "response");
    res.resume();
    return res.statusCode;
  }
  const extra = "/acme-lab/extra/demo";
  expect(await read(extra)).toBe(403);
  f.owner.open.mockResolvedValueOnce({ ...f.grant, roots: roots.slice(0, 2) });
  await f.open();
  expect(f.listen).toHaveBeenCalledOnce();
  expect(await read(metadata)).toBe(200);
  expect(await read(extra)).toBe(200);
  f.owner.open.mockResolvedValueOnce({ ...f.grant, roots: roots.slice(1, 2) });
  await f.open();
  expect(await read(metadata)).toBe(403);
  expect(await read(extra)).toBe(200);
});
