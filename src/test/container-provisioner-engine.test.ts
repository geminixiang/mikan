import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, test, vi } from "vitest";
import * as log from "../log.js";
import { createOfficeAddress } from "../office/index.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { TEST_CONTEXT } from "./tool-api.js";
import { containerEngine } from "../sandbox/engine.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { withAdmittedProjection } from "./fixtures/admitted-projection.js";
import { createWorkspace } from "./workspace-fixture.js";

const ENGINE = containerEngine();
const IMAGE = "docker.io/library/debian:trixie-slim";
const available = spawnSync(ENGINE, ["image", "inspect", IMAGE], { stdio: "ignore" }).status === 0;

const root = available ? mkdtempSync(join(homedir(), ".mikan-engine-test-")) : "";
afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function inContainer(name: string, command: string): string {
  return execFileSync(ENGINE, ["exec", name, "sh", "-c", command]).toString().trim();
}

describe.runIf(available)(`DockerContainerManager on ${ENGINE}`, () => {
  test("keeps, restarts, limits, adopts, and removes a container without needless replacement", async () => {
    const office = join(root, "office");
    mkdirSync(office);
    writeFileSync(join(root, "MEMORY.md"), "memory");
    const mounts = [
      { source: office, target: "/workspace/office" },
      { source: join(root, "MEMORY.md"), target: "/workspace/MEMORY.md", readOnly: true },
    ];
    const key = `engine-test-${randomUUID().slice(0, 8)}`;
    const name = DockerContainerManager.containerName(key);
    const sandbox = new DockerContainerManager(IMAGE, {
      limits: { cpus: "1", memory: "256m" },
      workspaceRoot: root,
    });
    const logs = vi.spyOn(log, "logInfo").mockImplementation(() => {});
    try {
      await sandbox.provision(key, { mounts });
      inContainer(name, "echo written > /workspace/office/from-sandbox");
      expect(readFileSync(join(office, "from-sandbox"), "utf8").trim()).toBe("written");
      expect(inContainer(name, "cat /workspace/MEMORY.md")).toBe("memory");
      inContainer(name, "echo kept > /root/marker");
      await sandbox.provision(key, { mounts });
      expect(inContainer(name, "cat /root/marker")).toBe("kept");

      await sandbox.setLimits(key, { cpus: "2", memory: "512m" });
      expect(inContainer(name, "cat /sys/fs/cgroup/cpu.max")).toBe("200000 100000");

      await sandbox.stop(key);
      await sandbox.provision(key, { mounts });
      expect(inContainer(name, "cat /root/marker")).toBe("kept");
      expect(logs).not.toHaveBeenCalledWith(expect.stringContaining("out of date"));

      const bridge = DockerContainerManager.networkName(key);
      const inspectBridge = () =>
        execFileSync(
          ENGINE,
          ["network", "inspect", "--format", "{{(index .IPAM.Config 0).Subnet}}", bridge],
          { encoding: "utf8" },
        ).trim();
      expect(inspectBridge()).toMatch(/^10\.240\.\d+\.\d+\/28$/);
      await sandbox.stop(key);
      const restarted = new DockerContainerManager(IMAGE, { workspaceRoot: root });
      await restarted.reconcile(root);
      expect(inspectBridge()).toContain("/28");
      execFileSync(ENGINE, ["rm", name]);
      await restarted.reconcile(root);
      expect(
        execFileSync(ENGINE, ["network", "ls", "--filter", `name=^${bridge}$`, "-q"], {
          encoding: "utf8",
        }).trim(),
      ).toBe("");
      await sandbox.remove(key);
      const left = execFileSync(ENGINE, ["ps", "-a", "--filter", `name=^${name}$`, "-q"]);
      expect(left.toString().trim()).toBe("");
    } finally {
      spawnSync(ENGINE, ["kill", name], { stdio: "ignore" });
      spawnSync(ENGINE, ["rm", "-f", name], { stdio: "ignore" });
      spawnSync(ENGINE, ["network", "rm", DockerContainerManager.networkName(key)], {
        stdio: "ignore",
      });
    }
  }, 180_000);

  test.each(["empty", "foreign endpoint", "same office"] as const)(
    "refuses unproven 1.8 bridge: %s; verified operator replacement creates an owned /28",
    async (mode) => {
      const key = `upgrade-${randomUUID().slice(0, 8)}`,
        network = DockerContainerManager.networkName(key),
        name = DockerContainerManager.containerName(key),
        office = join(root, key);
      mkdirSync(office);
      const cli = (...args: string[]) => execFileSync(ENGINE, args, { encoding: "utf8" }).trim();
      const labels = [
        "--label",
        "mikan.managed=true",
        "--label",
        "mikan.sandbox=image",
        "--label",
        `mikan.vault-id=${key}`,
      ];
      const id = cli(
        "network",
        "create",
        "--subnet",
        `10.231.${parseInt(key.slice(-2), 16)}.0/28`,
        ...labels,
        network,
      );
      let container: string | undefined;
      const manager = new DockerContainerManager(IMAGE, { workspaceRoot: root });
      const mounts = [{ source: office, target: "/workspace/" + key }];
      try {
        if (mode !== "empty") {
          container = cli(
            "run",
            "-d",
            "--network",
            network,
            "--name",
            mode === "same office" ? name : name + "-other",
            ...labels,
            "-v",
            office + ":/workspace/" + key,
            IMAGE,
            "sleep",
            "300",
          );
          inContainer(container, "echo intact >/root/marker");
        }
        await expect(manager.provision(key, { mounts })).rejects.toThrow(/reconcile/i);
        await expect(manager.remove(key)).rejects.toThrow(/reconcile/i);
        expect(cli("network", "inspect", "--format", "{{.Id}}", network)).toBe(id);
        if (container) expect(inContainer(container, "cat /root/marker")).toBe("intact");
        if (mode === "same office" && container) {
          expect(cli("inspect", "--format", "{{(index .Mounts 0).Source}}", container)).toBe(
            office,
          );
          cli("rm", "-f", container);
          cli("network", "rm", id);
          await manager.provision(key, { mounts });
          expect(
            cli(
              "network",
              "inspect",
              "--format",
              '{{index .Labels "mikan.workspace"}} {{(index .IPAM.Config 0).Subnet}}',
              network,
            ),
          ).toMatch(/^[a-f0-9]{64} .*\/28$/);
        }
      } finally {
        if (container) spawnSync(ENGINE, ["rm", "-f", container]);
        spawnSync(ENGINE, ["rm", "-f", name]);
        spawnSync(ENGINE, ["network", "rm", network]);
      }
    },
  );
  test("workspace B cannot replace, stop or remove workspace A’s same-key computer", async () => {
    const key = "collision-" + randomUUID().slice(0, 8),
      name = DockerContainerManager.containerName(key),
      network = DockerContainerManager.networkName(key);
    const a = join(root, "a", key),
      b = join(root, "b", key);
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    const office = (source: string) => ({ mounts: [{ source, target: "/workspace/" + key }] });
    const left = new DockerContainerManager(IMAGE, { workspaceRoot: join(root, "a") }),
      right = new DockerContainerManager(IMAGE, { workspaceRoot: join(root, "b") });
    const inspect = (...args: string[]) => execFileSync(ENGINE, args, { encoding: "utf8" }).trim();
    try {
      await left.provision(key, office(a));
      const id = inspect("inspect", "-f", "{{.Id}}", name),
        bridge = inspect("network", "inspect", "-f", "{{.Id}}", network);
      inContainer(id, "echo intact >/root/marker");
      await expect(right.provision(key, office(b))).rejects.toThrow();
      await expect(right.stop(key)).rejects.toThrow();
      await expect(right.remove(key)).rejects.toThrow();
      expect(inspect("inspect", "-f", "{{.Id}}", name)).toBe(id);
      expect(inContainer(id, "cat /root/marker")).toBe("intact");
      expect(inspect("network", "inspect", "-f", "{{.Id}}", network)).toBe(bridge);
    } finally {
      spawnSync(ENGINE, ["rm", "-f", name]);
      spawnSync(ENGINE, ["network", "rm", network]);
    }
  });
  test.each([false, true])(
    "first helper operation uses the preflight instance (same-name replacement: %s)",
    async (replace) => {
      const suffix = randomUUID(),
        address = createOfficeAddress("slack", "D" + suffix);
      const workspace = (label: string) => {
        const ws = createWorkspace({
          root: join(root, label + suffix),
          stateDir: join(root, label + "-state" + suffix),
        });
        mkdirSync(ws.root, { recursive: true });
        return ws;
      };
      const a = workspace("a"),
        b = workspace("b"),
        key = a.office(address).key,
        name = DockerContainerManager.containerName(key);
      const trace = join(root, "trace" + suffix),
        shim = join(root, "engine" + suffix);
      writeFileSync(trace, "");
      writeFileSync(
        shim,
        `#!/bin/sh\nif [ "$1" = exec ] && [ "$2" = -i ]; then echo "$3" >> '${trace}'; fi\nexec '${ENGINE}' "$@"\n`,
        { mode: 0o700 },
      );
      const left = new DockerContainerManager(IMAGE, { workspaceRoot: a.root, engine: shim }),
        right = new DockerContainerManager(IMAGE, { workspaceRoot: b.root, engine: ENGINE });
      const execution = new ActorExecutionResolver(left).session(address, left);
      try {
        await withAdmittedProjection(a, address, async (projection) => {
          await execution.resolveForRun(projection);
          const original = execFileSync(ENGINE, ["inspect", "-f", "{{.Id}}", name], {
            encoding: "utf8",
          }).trim();
          if (replace) {
            await left.remove(key);
            await withAdmittedProjection(b, address, async (other) => {
              await new ActorExecutionResolver(right).prepare({ address, projection: other });
            });
            expect(
              execFileSync(ENGINE, ["inspect", "-f", "{{.Id}}", name], { encoding: "utf8" }).trim(),
            ).not.toBe(original);
          }
          const result = await execution.env()!.exists(".", TEST_CONTEXT);
          expect(readFileSync(trace, "utf8").trim().split(/\s+/).filter(Boolean)).toEqual(
            replace ? [] : [original],
          );
          expect(result.ok).toBe(!replace);
        });
      } finally {
        execution.endRun();
        spawnSync(ENGINE, ["rm", "-f", name]);
        spawnSync(ENGINE, ["network", "rm", DockerContainerManager.networkName(key)]);
      }
    },
  );
  test("a registered job survives the projection scope and reports its engine exit rather than guest files", async () => {
    const workspace = createWorkspace({
      root: join(root, "jobs-workspace"),
      stateDir: join(root, "jobs-state"),
    });
    mkdirSync(workspace.root, { recursive: true });
    const address = createOfficeAddress("slack", "D123");
    const office = workspace.office(address);
    const sandbox = new DockerContainerManager(IMAGE, {
      engine: ENGINE,
      execFileImpl: promisify(execFile),
    });
    const work = {},
      complete = vi.fn(() => true);
    const opened = await withAdmittedProjection(workspace, address, async (projection) => {
      const jobs = sandbox.projectedJobs(projection, {
        work,
        currentWork: async () => work,
        register: () => ({ complete }),
      });
      try {
        await jobs.lease.startJob(
          "mkdir -p .jobs/test; echo 0 > .jobs/test/exit; while [ ! -f released ]; do sleep 0.1; done; exit 4",
        );
        return jobs;
      } catch (e) {
        await jobs.close();
        throw e;
      }
    });
    try {
      expect(complete).not.toHaveBeenCalled();
      writeFileSync(join(office.dir, "released"), "");
      await vi.waitFor(
        () => expect(complete.mock.calls).toEqual([[{ status: "exited", exitCode: 4 }]]),
        { timeout: 20000 },
      );
    } finally {
      await opened.close();
    }
  }, 180000);
});
