import { GithubComputerProvisioning } from "../sandbox/github-provisioning.js";
import { test, expect, vi } from "vitest";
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
  async ({ onTestFinished }) => {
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

test("an ambiguous engine observation never receives a credential listener", async () => {
  const id = "1".repeat(64);
  const owner = {
    signal: new AbortController().signal,
    current: () => true,
    linked: () => true,
    grant: async () => undefined,
  };
  const listen = vi.fn(async () => {});
  const network = DockerContainerManager.networkName("alice");
  const stamp = [
    id,
    "true",
    "2026-01-01T00:00:00Z",
    network + "=" + "2".repeat(64) + "/" + "3".repeat(64) + ";",
  ].join("\t");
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

test("the common guest path cannot act as a computer key for Git authorization", async ({
  onTestFinished,
}) => {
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
