import { ExecutionError, ok } from "@earendil-works/pi-durable/env";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import { createContainerExecutionEnv } from "../sandbox/container.js";
import { TEST_CONTEXT } from "./tool-api.js";
import { GithubComputerProvisioning } from "../sandbox/github-provisioning.js";
import { test, expect, vi, onTestFinished } from "vitest";
import { createWorkspace } from "./workspace-fixture.js";
import { materializeWorkspace } from "../office/projection.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
const runEngine = promisify(execFile);
import { containerEngine } from "../sandbox/engine.js";
import type { openGithubComputer } from "../sandbox/github-computer.js";
const engine = containerEngine(),
  image = "docker.io/library/debian:trixie-slim";
const available = spawnSync(engine, ["image", "inspect", image], { stdio: "ignore" }).status === 0;
test.skipIf(!available)(
  "a login attaches to the running computer; idle, restart and login never replace it",
  async () => {
    const root = mkdtempSync(join(homedir(), ".mikan-egress-instance-"));
    const workspace = createWorkspace({ root: join(root, "work"), stateDir: join(root, "state") });
    const address = { platform: "slack" as const, conversationId: `D${root.split("-").at(-1)}` };
    const life = new AbortController();
    const api = vi.fn(async () => ({ status: 200, body: Buffer.from("ok") }));
    const grant = { signal: life.signal, current: () => true, api };
    const owner = {
      signal: life.signal,
      current: () => true,
      linked: () => true,
      grant: async () => grant,
    };
    const listeners: { id: string; computer: ReturnType<typeof openGithubComputer> }[] = [];
    let key = "";
    const trusted = new WeakSet<object>();
    const options = {
      engine,
      githubEgress: {
        cert: Buffer.from("fixture"),
        ownerFor: (p: object) => (trusted.has(p) ? owner : undefined),
        listen: async (id: string, computer: ReturnType<typeof openGithubComputer>) => {
          listeners.push({ id, computer });
        },
      },
      execFileImpl: async (file: string, args: string[]) => {
        if (args[0] === "stop" && listeners.length)
          expect(listeners.at(-1)!.computer.signal.aborted).toBe(true);
        return runEngine(file, args);
      },
    };
    let manager = new DockerContainerManager(image, options);
    onTestFinished(async () => {
      try {
        if (key) await manager.remove(key);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
    await withAdmittedProjection(workspace, address, async (projection) => {
      const open = () => new ActorExecutionResolver(manager).prepare({ address, projection });
      key = await open();
      expect(listeners).toHaveLength(0);
      await manager.exec(key, ["sh", "-c", "echo kept > /root/tool"]);
      trusted.add(projection);
      await open();
      expect(listeners).toHaveLength(1);
      expect(listeners[0]!.id).toMatch(/^[a-f0-9]{64}$/);
      await open();
      expect(listeners).toHaveLength(1);
      await manager.stopIdle(-1);
      expect(listeners[0]!.computer.signal.aborted).toBe(true);
      await open();
      expect(listeners[1]!.id).toBe(listeners[0]!.id);
      manager = new DockerContainerManager(image, options);
      await open();
      expect(listeners[2]!.id).toBe(listeners[0]!.id);
      expect(await manager.exec(key, ["cat", "/root/tool"])).toMatchObject({ stdout: "kept\n" });
      const request = {
        connect: "api.github.com:443",
        sni: "api.github.com",
        authority: "api.github.com",
        method: "GET",
        path: "/user",
        body: Buffer.alloc(0),
      };
      expect((await listeners[2]!.computer.dispatch(request)).status).toBe(200);
      expect(api).toHaveBeenCalledTimes(1);
    });
  },
  30000,
);

const id = "1".repeat(64);
const network = DockerContainerManager.networkName("alice");
const stamp = [
  id,
  "true",
  "2026-01-01T00:00:00Z",
  network + "=" + "2".repeat(64) + "/" + "3".repeat(64) + ";",
].join("\t");

test("an ambiguous engine observation never receives a credential listener", async () => {
  const owner = {
    signal: new AbortController().signal,
    current: () => true,
    linked: () => true,
    grant: async () => undefined,
  };
  const listen = vi.fn(async () => {});
  for (const suffix of ["=extra", "\textra", "another=endpoint;"]) {
    const broker = new GithubComputerProvisioning(
      { ownerFor: () => owner, cert: Buffer.alloc(0), listen },
      async () => stamp + suffix,
      async () => ({ stdout: "" }),
    );
    await expect(broker.attach("alice", id, owner)).rejects.toThrow("Unverified egress computer");
  }
  expect(listen).not.toHaveBeenCalled();
});

test("the common guest path cannot act as a computer key for Git authorization", async () => {
  const root = mkdtempSync(join(homedir(), ".mikan-egress-key-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(root, "work"), stateDir: join(root, "state") });
  const address = { platform: "slack" as const, conversationId: "D1" };
  const owner = {
    signal: new AbortController().signal,
    current: () => true,
    linked: () => true,
    grant: async () => undefined,
  };
  const broker = new GithubComputerProvisioning(
    { ownerFor: () => owner, cert: Buffer.alloc(0), listen: async () => {} },
    async () => {
      throw Error("unexpected engine lookup");
    },
    async () => ({ stdout: "" }),
  );
  await withAdmittedProjection(workspace, address, async (projection) => {
    const plan = materializeWorkspace(projection);
    const opts = { projection, conversationId: address.conversationId, mounts: [...plan.mounts] };
    expect(broker.owner(workspace.office(address).key, opts)).toBe(owner);
    expect(() => broker.owner("workspace", opts)).toThrow("Foreign computer projection");
    expect(() =>
      broker.owner(workspace.office({ ...address, conversationId: "D2" }).key, opts),
    ).toThrow("Foreign computer projection");
  });
});

function guestFixture() {
  const broker = new GithubComputerProvisioning(
    { ownerFor: () => undefined, cert: Buffer.alloc(0), listen: async () => {} },
    async () => stamp,
    async () => ({ stdout: "/usr/bin" }),
  );
  const grant = new AbortController();
  const life = new AbortController();
  const account = { status: 200, body: Buffer.from('{"login":"alice","id":7}') };
  const api = vi.fn(async () => account);
  const current = () => true;
  const owner = {
    signal: life.signal,
    current,
    linked: vi.fn(current),
    generation: vi.fn(() => "one"),
    grant: async () => ({ signal: grant.signal, current, api }),
  };
  const open = () =>
    createContainerExecutionEnv({
      container: "fixture",
      cwd: "/",
      ensureReady: async () => id,
      guestEnv: broker.bindGuestEnv("alice"),
    });
  const remote = vi
    .spyOn(RemoteExecutionEnv.prototype, "exec")
    .mockResolvedValue(ok({ exitCode: 0 }));
  onTestFinished(() => remote.mockRestore());
  return { broker, owner, api, account, life, grant, open, remote };
}

test.each([
  "unlink",
  "replace",
  "revoke",
  "already unlinked",
  "already aborted",
  "grant revoked before lookup",
  "cached grant revoked",
])("a stale registration cannot dispatch an exec: %s", async (change) => {
  const { broker, owner, api, account, life, grant, open, remote } = guestFixture();
  await broker.ensure("alice", id, owner);
  const env = open();
  if (change === "already unlinked") owner.linked.mockReturnValue(false);
  if (change === "already aborted") life.abort();
  if (change === "grant revoked before lookup") grant.abort();
  if (change === "cached grant revoked") {
    await broker.bindGuestEnv("alice")();
    grant.abort();
  }
  api.mockImplementationOnce(async () => {
    if (change === "unlink") owner.linked.mockReturnValue(false);
    if (change === "replace") await broker.ensure("alice", id, { ...owner });
    if (change === "revoke") grant.abort();
    return account;
  });
  const result = await env.exec("fixture", undefined, TEST_CONTEXT);
  expect(remote).not.toHaveBeenCalled();
  expect(result.ok ? undefined : result.error).toBeInstanceOf(ExecutionError);
});

test.each([401, 503, 200])("/user HTTP %i preserves linked Git defaults", async (status) => {
  const { broker, owner, api, account, open, remote } = guestFixture();
  api.mockResolvedValueOnce({ ...account, status });
  await broker.ensure("alice", id, owner);
  const result = await open().exec("fixture", undefined, TEST_CONTEXT);
  expect(result.ok).toBe(true);
  expect(remote).toHaveBeenCalledOnce();
  expect(remote.mock.calls[0]?.[1]?.env).toMatchObject({
    PATH: "/usr/local/lib/mikan:/usr/bin",
    GIT_CONFIG_COUNT: status === 200 ? "8" : "6",
  });
});

test("native exec stays available before linking, with inheritEnv false and in new work after unlink", async () => {
  const { broker, owner, api, open, remote } = guestFixture();
  await open().exec("fixture", undefined, TEST_CONTEXT);
  await broker.ensure("alice", id, owner);
  await open().exec("fixture", { inheritEnv: false }, TEST_CONTEXT);
  owner.linked.mockReturnValue(false);
  await broker.ensure("alice", id, undefined);
  await open().exec("fixture", undefined, TEST_CONTEXT);
  expect(api).not.toHaveBeenCalled();
  expect(remote.mock.calls.map((call) => call[1])).toEqual([
    undefined,
    { inheritEnv: false },
    undefined,
  ]);
});

test.each([
  "removed",
  "replaced",
  "native to linked",
  "reconnected",
  "changed before first command",
  "released during lookup",
  "same account",
  "401 reattachment",
  "timeout",
])("parallel runs keep their initial GitHub identity: %s", async (change) => {
  const { broker, owner, api, account, remote } = guestFixture();
  const root = mkdtempSync(join(homedir(), ".mikan-egress-run-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const workspace = createWorkspace({ root: join(root, "work"), stateDir: join(root, "state") });
  const address = { platform: "slack" as const, conversationId: "D1" };
  const manager = new DockerContainerManager("fixture");
  const resolver = new ActorExecutionResolver({
    provision: async () => id,
    markUsed: () => {},
    bindGithubEnv: () => broker.bindGuestEnv("alice"),
  });
  const read = vi.spyOn(RemoteExecutionEnv.prototype, "readTextFile").mockResolvedValue(ok("file"));
  onTestFinished(() => read.mockRestore());
  await withAdmittedProjection(workspace, address, async (projection) => {
    const first = resolver.session(address, manager);
    const second = resolver.session(address, manager);
    onTestFinished(() => {
      first.endRun();
      second.endRun();
    });
    if (change !== "native to linked") await broker.ensure("alice", id, owner);
    await first.resolveForRun(projection);
    const old = first.env();
    if (!old) throw Error("Missing first environment");
    if (change === "401 reattachment") api.mockResolvedValueOnce({ ...account, status: 401 });
    if (change === "timeout") api.mockRejectedValueOnce(Error("timeout"));
    if (change === "released during lookup") {
      api.mockImplementationOnce(async () => {
        first.endRun();
        return account;
      });
      const result = await old.exec("fixture", undefined, TEST_CONTEXT);
      expect(remote).not.toHaveBeenCalled();
      expect(result.ok).toBe(false);
      return;
    }
    if (change !== "changed before first command") {
      expect((await old.exec("fixture", undefined, TEST_CONTEXT)).ok).toBe(true);
      remote.mockClear();
    }
    const switched = ["replaced", "reconnected", "changed before first command"].includes(change);
    if (switched)
      api.mockResolvedValue({ status: 200, body: Buffer.from('{"login":"bob","id":8}') });
    if (change === "removed") await broker.ensure("alice", id, undefined);
    else if (change === "replaced")
      await broker.ensure("alice", id, { ...owner, signal: new AbortController().signal });
    else {
      if (change === "reconnected" || change === "changed before first command")
        owner.generation.mockReturnValue("two");
      await broker.ensure("alice", id, owner);
    }
    await second.resolveForRun(projection);
    expect(await old.readTextFile("file", TEST_CONTEXT)).toEqual(ok("file"));
    const result = await old.exec("fixture", undefined, TEST_CONTEXT);
    const unchanged = ["same account", "401 reattachment", "timeout"].includes(change);
    expect(remote).toHaveBeenCalledTimes(unchanged ? 1 : 0);
    expect(result.ok).toBe(unchanged);
    remote.mockClear();
    expect((await second.env()?.exec("fixture", undefined, TEST_CONTEXT))?.ok).toBe(true);
    expect(remote).toHaveBeenCalledOnce();
    expect(remote.mock.calls[0]?.[1]?.env?.GIT_CONFIG_COUNT).toBe(
      change === "removed" ? undefined : "8",
    );
    if (switched) expect(remote.mock.calls[0]?.[1]?.env?.GIT_CONFIG_VALUE_6).toBe("bob");
  });
});
