import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as log from "../log.js";
import { OfficeDesktop } from "../sandbox/desktop.js";
import { GarComputerProvisioning } from "../sandbox/gar-computer.js";
import { GithubComputerProvisioning } from "../sandbox/github-provisioning.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import type { DockerExecFile } from "../sandbox/types.js";

import { helperMount } from "../sandbox/helper.js";
const helperSpec = `${helperMount.source}:${helperMount.target}:ro`;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const workspaceLabel = "mikan.workspace=" + hash(process.cwd());
const IMAGE = "ubuntu:24.04";

interface FakeMount {
  source: string;
  target: string;
  readOnly?: boolean;
}

interface FakeContainer {
  networks?: string[];
  attachmentId?: string;
  networkMode?: string;
  image?: string;
  running: boolean;
  mounts: FakeMount[];
  labels: Record<string, string>;
  startedAt: string;
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function parseRun(args: string[]): { name: string; container: FakeContainer } {
  const container: FakeContainer = {
    running: true,
    mounts: [],
    labels: {},
    startedAt: "2026-04-22T00:00:00Z",
  };
  let name = "";
  container.image = args.at(-3);
  for (let index = 1; index < args.length; index++) {
    const value = args[index + 1] ?? "";
    if (args[index] === "--name") name = value;
    if (args[index] === "--label") {
      const at = value.indexOf("=");
      container.labels[value.slice(0, at)] = value.slice(at + 1);
    }
    if (args[index] === "-v") {
      const [source = "", target = "", mode] = value.split(":");
      container.mounts.push({ source, target, readOnly: mode === "ro" });
    }
  }
  return { name, container };
}

class FakeEngine {
  readonly containers = new Map<string, FakeContainer>();
  readonly networks = new Set<string>();
  readonly bridgeLabels = new Map<string, Record<string, string>>();
  readonly subnets = new Map<string, string>();
  readonly foreignEndpoints = new Set<string>();
  cniDriver?: string;
  exhaustDefaults = false;
  readonly images = new Map<string, string>([[IMAGE, "sha256:current"]]);
  readonly calls: string[][] = [];
  readonly failures = new Map<string, Error>();
  readonly holds = new Map<string, Promise<unknown>>();
  readonly removedImageIds: string[] = [];
  readonly exec = vi.fn<DockerExecFile>(async (_file, args) => this.handle(args));

  seed(name: string, key: string, overrides: Partial<FakeContainer> = {}): FakeContainer {
    const container: FakeContainer = {
      running: true,
      mounts: [],
      startedAt: "2026-04-22T00:00:00Z",
      ...overrides,
      labels: {
        "mikan.workspace": hash(
          overrides.mounts
            ?.find((m) => m.target === "/workspace")
            ?.source.replace(/\/[^/]+$/, "") ?? process.cwd(),
        ),
        "mikan.vault-id": key,
        "mikan.managed": "true",
        "mikan.sandbox": "image",
        "mikan.network": DockerContainerManager.networkName(key),
        "mikan.image-id": "sha256:current",
        ...overrides.labels,
      },
    };
    container.mounts = [...container.mounts, helperMount];
    this.containers.set(name, container);
    this.networks.add(DockerContainerManager.networkName(key));
    this.bridgeLabels.set(DockerContainerManager.networkName(key), { ...container.labels });
    return container;
  }

  callsOf(command: string): string[][] {
    return this.calls.filter((args) => args[0] === command);
  }

  private async handle(args: string[]): Promise<{ stdout: string }> {
    this.calls.push(args);
    const op = this.failures.has(args.slice(0, 2).join(" "))
      ? args.slice(0, 2).join(" ")
      : (args[0] ?? "");
    const failure = this.failures.get(op);
    if (failure) {
      this.failures.delete(op);
      throw failure;
    }
    await this.holds.get(args[0] ?? "");
    const last = args.at(-1) ?? "";
    const name = [...this.containers.keys()].find((n) => hash(n) === last) ?? last;
    switch (args[0]) {
      case "ps":
        return { stdout: lines(this.listContainers(args)) };
      case "inspect":
        return { stdout: `${this.inspect(args[2] ?? "", name)}\n` };
      case "image": {
        if (args.includes("{{len .RepoTags}}")) {
          return { stdout: `${[...this.images.values()].filter((id) => id === name).length}\n` };
        }
        const id = this.images.get(name);
        if (!id) throw new Error(`Error: no such image: ${name}`);
        return { stdout: `${id}\n` };
      }
      case "pull":
        this.images.set(name, "sha256:pulled");
        return { stdout: "" };
      case "rmi":
        if ([...this.containers.values()].some((c) => c.image === name)) {
          throw new Error(`conflict: unable to delete ${name} (must be forced)`);
        }
        this.images.delete(name);
        this.removedImageIds.push(name);
        return { stdout: `Untagged: ${name}\n` };
      case "network":
        return { stdout: this.network(args) };
      case "run": {
        const run = parseRun(args);
        this.containers.set(run.name, run.container);
        return { stdout: hash(run.name) + "\n" };
      }
      case "start":
        this.mustGet(name).running = true;
        return { stdout: `${name}\n` };
      case "stop":
        this.mustGet(name).running = false;
        return { stdout: `${name}\n` };
      case "rm":
        this.containers.delete(name);
        return { stdout: `${name}\n` };
      default:
        return { stdout: "" };
    }
  }

  private listContainers(args: string[]): string[] {
    const nameFilter = args.find((arg) => arg.startsWith("name=^"));
    if (nameFilter) {
      const wanted = nameFilter.slice("name=^".length, -1);
      return this.containers.has(wanted) ? [wanted] : [];
    }
    return [...this.containers.keys()];
  }

  private inspect(template: string, name: string): string {
    const container = this.mustGet(name);
    const mounts = JSON.stringify(
      container.mounts.map((mount) => ({
        Type: "bind",
        Source: mount.source,
        Destination: mount.target,
        Mode: "",
        RW: !mount.readOnly,
        Propagation: "rprivate",
      })),
    );
    const networks = container.networks ?? [
      DockerContainerManager.networkName(container.labels["mikan.vault-id"]!),
    ];
    const fields: Record<string, string> = {
      "{{.Id}}": hash(name),
      "{{.HostConfig.NetworkMode}}": container.networkMode ?? "",
      "{{json .NetworkSettings.Networks}}": JSON.stringify(
        Object.fromEntries(
          networks.map((n) => [n, { NetworkID: container.attachmentId ?? this.networkId(n) }]),
        ),
      ),
      "{{.State.Running}}": String(container.running),
      "{{.State.StartedAt}}": container.startedAt,
      "{{range $name,$net := .NetworkSettings.Networks}}{{$name}}={{$net.NetworkID}}/{{$net.EndpointID}};{{end}}":
        networks.map((n) => `${n}=${this.networkId(n)}/${hash(name)};`).join(""),
      "{{.Config.Image}}": container.image ?? "",
      "{{json .Mounts}}": mounts,
    };
    return template
      .split("\t")
      .map((field) => {
        const label = /^\{\{index \.Config\.Labels "([^"]+)"\}\}$/.exec(field)?.[1];
        if (label) return container.labels[label] ?? "<no value>";
        const value = fields[field];
        if (value === undefined) throw new Error(`unexpected inspect field ${field}`);
        return value;
      })
      .join("\t");
  }

  networkId(name: string) {
    return Buffer.from(name).toString("hex").slice(-64).padStart(64, "0");
  }
  private network(args: string[]): string {
    const name = args.at(-1) ?? "";
    if (args[1] === "inspect") {
      if (args.includes("{{range .IPAM.Config}}{{println .Subnet}}{{end}}"))
        return lines([...this.subnets.values()]);
      if (args.includes("--mode=native")) {
        const network = [...this.networks].find((n) => this.networkId(n) === name);
        return JSON.stringify({
          name: network,
          nerdctlID: name,
          plugins: [{ type: this.cniDriver }],
        });
      }
      const network = [...this.networks].find((n) => this.networkId(n) === name) ?? name;
      if (!this.networks.has(network)) throw Error("network not found");
      const key = network.replace(/^mikan-sandbox-net-/, "");
      const labels = this.bridgeLabels.get(network) ?? {
        "mikan.managed": "true",
        "mikan.sandbox": "image",
        "mikan.vault-id": key,
      };
      return JSON.stringify({
        Id: this.networkId(network),
        Name: network,
        Driver: this.cniDriver ? undefined : "bridge",
        Labels: labels,
        Containers: this.foreignEndpoints.has(network) ? { foreign: {} } : {},
        IPAM: { Config: [{ Subnet: this.subnets.get(network) }] },
      });
    }
    if (args[1] === "ls") {
      if (!args.some((a) => a.startsWith("name=^")))
        return lines(
          [...this.networks]
            .filter((n) =>
              args
                .filter((a) => a.startsWith("label="))
                .every((a) => {
                  const [k, v] = a.slice(6).split("=");
                  return this.bridgeLabels.get(n)?.[k!] === v;
                }),
            )
            .map((n) => (name === "{{.Name}}\t{{.ID}}" ? `${n}\t${this.networkId(n)}` : n)),
        );
      const wanted = (args.find((arg) => arg.startsWith("name=^")) ?? "").slice(6, -1);
      return lines(this.networks.has(wanted) ? [wanted] : []);
    }
    if (args[1] === "create") {
      const ix = args.indexOf("--subnet");
      if (ix < 0 && this.exhaustDefaults)
        throw Error("all predefined address pools have been fully subnetted");
      if (ix >= 0) {
        const subnet = args[ix + 1]!;
        if ([...this.subnets.values()].includes(subnet))
          throw Error("Pool overlaps with other one on this address space");
        this.subnets.set(name, subnet);
      }
      this.networks.add(name);
      this.bridgeLabels.set(
        name,
        Object.fromEntries(
          args.flatMap((v, i) => (v === "--label" ? [args[i + 1]!.split("=")] : [])),
        ),
      );
    }
    if (args[1] === "rm") {
      const victim = [...this.networks].find((n) => this.networkId(n) === name) ?? name;
      this.networks.delete(victim);
      this.subnets.delete(victim);
    }
    return `${name}\n`;
  }

  private mustGet(name: string): FakeContainer {
    const container = this.containers.get(name);
    if (!container) throw new Error(`Error: no such object: ${name}`);
    return container;
  }
}

function mountedAt(root: string): FakeMount[] {
  return [{ source: `${root}/x`, target: "/workspace" }];
}

function lines(values: string[]): string {
  return values.map((value) => `${value}\n`).join("");
}

function manager(
  engine: FakeEngine,
  options: { limits?: object; workspaceRoot?: string; networkPool?: string } = {},
) {
  return new DockerContainerManager(IMAGE, {
    ...options,
    engine: "docker",
    execFileImpl: engine.exec,
    timeZone: "Europe/Lisbon",
  });
}

function withEgress(engine: FakeEngine) {
  return new DockerContainerManager(IMAGE, {
    engine: "docker",
    execFileImpl: engine.exec,
    garOwnerFor: () => undefined,
    githubEgress: { cert: Buffer.alloc(0), ownerFor: () => undefined, listen: vi.fn() },
  });
}

function infoLogs() {
  return vi.spyOn(log, "logInfo").mockImplementation(() => {});
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("DockerContainerManager", () => {
  test.each(["denied", "missing bind"])(
    "startup fails before work when workspace access is %s",
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), "workspace-check-"));
      const run = vi.fn<DockerExecFile>(async () => {
        if (mode === "denied") throw Error("permission denied");
        return { stdout: "ok" };
      });
      try {
        const sandbox = new DockerContainerManager(IMAGE, { engine: "docker", execFileImpl: run });
        await expect(sandbox.checkWorkspace(root)).rejects.toThrow(
          /docker.*workspace.*UID.*rootless/i,
        );
        expect(run.mock.calls[0]?.[1]).toEqual(
          expect.arrayContaining([
            "--rm",
            "--network",
            "none",
            "--cap-drop",
            "ALL",
            "--pids-limit",
            "1024",
            IMAGE,
          ]),
        );
        expect(readdirSync(root)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
  test("runs every command through the configured engine", async () => {
    const engine = new FakeEngine();
    const podman = new DockerContainerManager(IMAGE, {
      engine: "podman",
      execFileImpl: engine.exec,
    });

    await podman.provision("slack-u123");

    expect(new Set(engine.exec.mock.calls.map(([file]) => file))).toEqual(new Set(["podman"]));
  });

  test("re-checks a cached container and starts it when it was stopped", async () => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-slack-u123", "slack-u123");
    const sandbox = manager(engine);

    await sandbox.provision("slack-u123");
    engine.containers.get("mikan-sandbox-slack-u123")!.running = false;
    await sandbox.provision("slack-u123");

    expect(engine.callsOf("start")).toEqual([["start", hash("mikan-sandbox-slack-u123")]]);
    expect(engine.callsOf("run")).toEqual([]);
    expect(engine.callsOf("rm")).toEqual([]);
  });

  test("checks the resumed container's live bridge before probing mounts", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine);
    const mounts = [{ source: "/host/office", target: "/workspace/office" }];
    const name = "mikan-sandbox-alice";
    await sandbox.provision("alice", { mounts });
    await sandbox.stop("alice");
    engine.containers.get(name)!.networks = [DockerContainerManager.networkName("alice"), "other"];
    const execCount = engine.callsOf("exec").length;

    await expect(sandbox.provision("alice", { mounts })).rejects.toThrow(/network attachment/);
    expect(engine.callsOf("start")).toEqual([["start", hash(name)]]);
    expect(engine.callsOf("exec")).toHaveLength(execCount);
    expect(engine.callsOf("rm")).toEqual([]);
  });

  test("containers run in the host's time zone by default", async () => {
    const engine = new FakeEngine();
    const sandbox = new DockerContainerManager(IMAGE, {
      engine: "docker",
      execFileImpl: engine.exec,
    });

    await sandbox.provision("slack-u123");

    const hostZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(engine.callsOf("run")[0]).toContain(`TZ=${hostZone}`);
  });

  test("re-checks a cached container and recreates it when it was deleted", async () => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-slack-u123", "slack-u123");
    const sandbox = manager(engine);

    await sandbox.provision("slack-u123");
    engine.containers.delete("mikan-sandbox-slack-u123");
    await sandbox.provision("slack-u123");

    expect(engine.callsOf("run")).toEqual([
      [
        "run",
        "-d",
        "--name",
        "mikan-sandbox-slack-u123",
        "--network",
        engine.networkId("mikan-sandbox-net-slack-u123"),
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--pids-limit",
        "1024",
        "--env",
        "TZ=Europe/Lisbon",
        "--label",
        "mikan.managed=true",
        "--label",
        "mikan.sandbox=image",
        "--label",
        "mikan.vault-id=slack-u123",
        "--label",
        workspaceLabel,
        "--label",
        "mikan.network=mikan-sandbox-net-slack-u123",
        "--label",
        "mikan.image-id=sha256:current",
        "-v",
        helperSpec,
        IMAGE,
        "sleep",
        "infinity",
      ],
    ]);
  });
  test("provisions a container with extra vault mounts", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine);

    await sandbox.provision("alice", {
      mounts: [{ source: "/tmp/vaults/alice/.ssh", target: "/root/.ssh" }],
      conversationId: "D123",
    });
    await sandbox.stop("alice");

    expect(engine.callsOf("network").find((c) => c[1] === "create")).toEqual([
      "network",
      "create",
      "--driver",
      "bridge",
      "--subnet",
      expect.stringMatching(/^10\.240\.\d+\.\d+\/28$/),
      "--label",
      "mikan.managed=true",
      "--label",
      "mikan.sandbox=image",
      "--label",
      "mikan.vault-id=alice",
      "--label",
      workspaceLabel,
      "mikan-sandbox-net-alice",
    ]);
    expect(engine.callsOf("run")[0]).toEqual([
      "run",
      "-d",
      "--name",
      "mikan-sandbox-alice",
      "--network",
      engine.networkId("mikan-sandbox-net-alice"),
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "1024",
      "--env",
      "TZ=Europe/Lisbon",
      "--label",
      "mikan.managed=true",
      "--label",
      "mikan.sandbox=image",
      "--label",
      "mikan.vault-id=alice",
      "--label",
      workspaceLabel,
      "--label",
      "mikan.conversation-id=D123",
      "--label",
      expect.stringMatching(/^mikan\.mount-signature=[a-f0-9]{64}$/),
      "--label",
      "mikan.network=mikan-sandbox-net-alice",
      "--label",
      "mikan.image-id=sha256:current",
      "-v",
      "/tmp/vaults/alice/.ssh:/root/.ssh",
      "-v",
      helperSpec,
      IMAGE,
      "sleep",
      "infinity",
    ]);
    expect(engine.callsOf("stop")).toEqual([["stop", hash("mikan-sandbox-alice")]]);
  });

  test("60 concurrent offices can launch with exhausted Docker default pools, keeping a distinct /28 for each key", async () => {
    const engine = new FakeEngine();
    engine.exhaustDefaults = true;
    const sandbox = manager(engine);
    await Promise.all(Array.from({ length: 60 }, (_, i) => sandbox.provision(`fixture-${i}`)));
    expect(new Set(engine.subnets.values()).size).toBe(60);
    expect([...engine.subnets.values()].every((s) => s.endsWith("/28"))).toBe(true);
  });
  test("an idle snapshot is disposable, while the persistent office retains its writable layer", async () => {
    const engine = new FakeEngine(),
      sandbox = manager(engine);
    const key = "v1-slack-fixture-snapshot-" + "a".repeat(24);
    await sandbox.provision(key);
    await sandbox.provision("office");
    await sandbox.stopIdle(-1);
    expect(engine.networks.has(DockerContainerManager.networkName(key))).toBe(false);
    expect(engine.containers.has(DockerContainerManager.containerName(key))).toBe(false);
    expect(engine.containers.get(DockerContainerManager.containerName("office"))?.running).toBe(
      false,
    );
  });
  test("invalid bridge metadata is reported before labels without echoing the invalid ID", async () => {
    const engine = new FakeEngine();
    const bridge = DockerContainerManager.networkName("unrelated");
    engine.networks.add(bridge);
    vi.spyOn(engine, "networkId").mockReturnValue("invalid-engine-value");
    const result = manager(engine).provision("unrelated");
    await expect(result).rejects.toThrow(/not owned.*bridge metadata/);
    await expect(result).rejects.not.toThrow("invalid-engine-value");
    expect(engine.networks.has(bridge)).toBe(true);
  });

  test("restart reaps only its own unused bridge, preserving legacy, foreign and attached bridges", async () => {
    const engine = new FakeEngine();
    const ours = { workspaceRoot: "/workspace-a" },
      first = manager(engine, ours);
    for (const k of ["orphan", "attached", "stopped"]) await first.provision(k);
    await first.stop("stopped");
    await manager(engine, { workspaceRoot: "/workspace-b" }).provision("foreign");
    await manager(engine).provision("legacy");
    for (const k of ["orphan", "attached", "foreign", "legacy"])
      engine.containers.delete(DockerContainerManager.containerName(k));
    engine.foreignEndpoints.add(DockerContainerManager.networkName("attached"));
    const other = "mikan-sandbox-net-unrelated";
    engine.networks.add(other);
    engine.bridgeLabels.set(other, {});
    const restarted = manager(engine, ours);
    await restarted.reconcile(ours.workspaceRoot);
    expect([...engine.networks].toSorted()).toEqual(
      ["attached", "stopped", "foreign", "legacy", "unrelated"]
        .map(DockerContainerManager.networkName)
        .toSorted(),
    );
    await expect(restarted.provision("unrelated")).rejects.toThrow(/not owned.*management labels/);
    await expect(restarted.provision("foreign")).rejects.toThrow(/not owned.*workspace label/);
    expect(engine.networks.has(other)).toBe(true);
    expect(engine.networks.has(DockerContainerManager.networkName("foreign"))).toBe(true);
  });
  test("release failure is visible and crash recovery retries the unused network by ID", async () => {
    const engine = new FakeEngine();
    const opts = { workspaceRoot: "/workspace" };
    const sandbox = manager(engine, opts);
    await sandbox.provision("fixture");
    engine.failures.set("network rm", Error("engine offline"));
    await expect(sandbox.remove("fixture")).rejects.toThrow("engine offline");
    expect(engine.networks.size).toBe(1);
    await manager(engine, opts).reconcile(opts.workspaceRoot);
    expect(engine.networks.size).toBe(0);
  });
  test("when the configured private range is full, refuse without deleting the existing bridge", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine, { networkPool: "192.168.246.0/28" });
    await sandbox.provision("one");
    await expect(sandbox.provision("two")).rejects.toThrow("No unused /28");
    expect([...engine.subnets.values()]).toEqual(["192.168.246.0/28"]);
    expect(engine.callsOf("network").filter((c) => c[1] === "rm")).toEqual([]);
  });
  test.each(["127.0.0.0/16", "192.168.0.1/16", "10.5.0.0/29", "0.0.0.0/0", "10.0.0.0/8", "nope"])(
    "rejects invalid sandbox pool %s before engine mutation",
    (pool) => {
      const engine = new FakeEngine();
      expect(() => manager(engine, { networkPool: pool })).toThrow("SANDBOX_NETWORK_POOL");
      expect(engine.calls).toEqual([]);
    },
  );
  test("checks for the per-office network by name and creates it only when absent", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine);

    await sandbox.provision("slack-u123-d123");
    await sandbox.remove("slack-u123-d123");
    engine.networks.add("mikan-sandbox-net-slack-u123-d123");
    await sandbox.provision("slack-u123-d123");

    const name = "mikan-sandbox-net-slack-u123-d123",
      lookup = ["network", "ls", "--filter", "name=^" + name + "$", "--format", "{{.Name}}"],
      inspect = ["network", "inspect", "--format", "{{json .}}", name];
    expect(engine.callsOf("network")).toEqual([
      lookup,
      [
        "network",
        "create",
        "--driver",
        "bridge",
        "--subnet",
        expect.stringMatching(/^10\.240\.\d+\.\d+\/28$/),
        "--label",
        "mikan.managed=true",
        "--label",
        "mikan.sandbox=image",
        "--label",
        "mikan.vault-id=slack-u123-d123",
        "--label",
        workspaceLabel,
        name,
      ],
      lookup,
      inspect,
      lookup,
      inspect,
      lookup,
      inspect,
      ["network", "rm", engine.networkId(name)],
      lookup,
      inspect,
    ]);
  });
  test("pulls the image before the first run, so the container records its image ID", async () => {
    const engine = new FakeEngine();
    engine.images.clear();

    await manager(engine).provision("alice");

    expect(engine.callsOf("pull")).toEqual([["pull", IMAGE]]);
    expect(engine.callsOf("run")[0]).toContain("mikan.image-id=sha256:pulled");
  });

  test("a read-only mount gets the :ro bind suffix", async () => {
    const engine = new FakeEngine();

    await manager(engine).provision("alice", {
      mounts: [
        { source: "/state/shared/data", target: "/opt/shared/data", readOnly: true },
        { source: "/work/C1", target: "/workspace/C1" },
      ],
      conversationId: "C1",
    });

    const runArgs = engine.callsOf("run")[0];
    expect(runArgs).toContain("/state/shared/data:/opt/shared/data:ro");
    expect(runArgs).toContain("/work/C1:/workspace/C1");
  });

  test("bind mounts are compared by source, target, and access, ignoring engine options", async () => {
    const source = mkdtempSync(join(tmpdir(), "mikan-binds-"));
    try {
      const engine = new FakeEngine();
      const mounts = [{ source, target: "/workspace/office" }];
      const sandbox = manager(engine);
      await sandbox.provision("alice", { mounts });
      const logs = infoLogs();

      await sandbox.provision("alice", { mounts });

      expect(logs).not.toHaveBeenCalledWith(expect.stringContaining("out of date"));
      expect(engine.callsOf("run")).toHaveLength(1);
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  });

  test("flipping an existing mount to read-only is drift, so the container is replaced", async () => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-alice", "alice", {
      mounts: [{ source: "/state/shared/data", target: "/opt/shared/data" }],
    });
    const logs = infoLogs();

    await manager(engine).provision("alice", {
      mounts: [{ source: "/state/shared/data", target: "/opt/shared/data", readOnly: true }],
      conversationId: "C1",
    });

    expect(logs).toHaveBeenCalledWith(
      "Container mikan-sandbox-alice is out of date (binds); replacing container",
    );
    expect(engine.callsOf("rm")).toEqual([["rm", "-f", hash("mikan-sandbox-alice")]]);
    expect(engine.callsOf("run")[0]).toContain("/state/shared/data:/opt/shared/data:ro");
  });

  test("replaces an existing container from the image when vault mounts change", async () => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-alice", "alice", {
      mounts: [{ source: "/tmp/vaults/alice/.ssh", target: "/root/.ssh" }],
    });

    await manager(engine).provision("alice", {
      mounts: [{ source: "/tmp/vaults/alice/.kube", target: "/root/.kube" }],
      conversationId: "D123",
    });

    expect(engine.callsOf("rm")).toEqual([["rm", "-f", hash("mikan-sandbox-alice")]]);
    const runArgs = engine.callsOf("run")[0];
    expect(runArgs).toContain("/tmp/vaults/alice/.kube:/root/.kube");
    expect(runArgs).not.toContain("/tmp/vaults/alice/.ssh:/root/.ssh");
    expect(runArgs?.slice(-3)).toEqual([IMAGE, "sleep", "infinity"]);
  });

  test.each([
    ["is missing", undefined],
    ["names another network", "bridge"],
  ])("replaces an existing container whose network label %s", async (_case, network) => {
    const engine = new FakeEngine();
    const seeded = engine.seed("mikan-sandbox-slack-u123", "slack-u123");
    if (network) seeded.labels["mikan.network"] = network;
    else delete seeded.labels["mikan.network"];
    const logs = infoLogs();

    await manager(engine).provision("slack-u123");

    expect(logs).toHaveBeenCalledWith(
      "Container mikan-sandbox-slack-u123 is out of date (network); replacing container",
    );
    expect(engine.callsOf("rm")).toEqual([["rm", "-f", hash("mikan-sandbox-slack-u123")]]);
    expect(engine.callsOf("run")[0]).toContain(engine.networkId("mikan-sandbox-net-slack-u123"));
  });

  test.each([
    [false, true],
    [true, false],
  ])(
    "a container on an older image (running: %s) is replaced only while stopped",
    async (running, replaced) => {
      const engine = new FakeEngine();
      engine.seed("mikan-sandbox-alice", "alice", {
        running,
        labels: { "mikan.image-id": "sha256:old" },
      });

      await manager(engine).provision("alice");

      expect(engine.callsOf("run").length > 0).toBe(replaced);
      expect(engine.callsOf("start")).toEqual([]);
    },
  );

  describe("keeping offices on the configured image", () => {
    const OLD = "ghcr.io/geminixiang/mikan-sandbox:1.0.0";

    test("preparing the image pulls it once, and a new container reuses that pull", async () => {
      const engine = new FakeEngine();
      engine.images.clear();
      const sandbox = manager(engine);

      await sandbox.prepareImage();
      await sandbox.provision("alice");

      expect(engine.callsOf("pull")).toEqual([["pull", IMAGE]]);
      expect(engine.callsOf("run")[0]).toContain("mikan.image-id=sha256:pulled");
    });

    test("a pulled image newer than a stopped office's replaces its container", async () => {
      const engine = new FakeEngine();
      engine.images.clear();
      engine.seed("mikan-sandbox-alice", "alice", {
        running: false,
        image: IMAGE,
        labels: { "mikan.image-id": "sha256:current" },
      });
      const sandbox = manager(engine);

      await sandbox.prepareImage();
      await sandbox.provision("alice");

      expect(engine.containers.get("mikan-sandbox-alice")?.labels["mikan.image-id"]).toBe(
        "sha256:pulled",
      );
    });

    test("a failed pull is a warning, and offices keep their local image", async () => {
      const engine = new FakeEngine();
      engine.failures.set("pull", new Error("manifest unknown"));
      engine.seed("mikan-sandbox-alice", "alice", { running: false, image: IMAGE });
      const warn = vi.spyOn(log, "logWarning").mockImplementation(() => {});
      const sandbox = manager(engine);

      await expect(sandbox.prepareImage()).resolves.toBeUndefined();
      await sandbox.provision("alice");

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`Could not pull sandbox image ${IMAGE}`),
        expect.stringContaining("manifest unknown"),
      );
      expect(engine.callsOf("run")).toEqual([]);
      warn.mockRestore();
    });

    test("the last office to leave an older image removes it", async () => {
      const engine = new FakeEngine();
      engine.images.set(OLD, "sha256:old");
      for (const key of ["alice", "bob"]) {
        engine.seed(`mikan-sandbox-${key}`, key, {
          running: false,
          image: OLD,
          labels: { "mikan.image-id": "sha256:old" },
        });
      }
      const sandbox = manager(engine);

      await sandbox.provision("alice");
      const afterFirst = engine.images.has(OLD);
      await sandbox.provision("bob");

      expect([afterFirst, engine.images.has(OLD)]).toEqual([true, false]);
      expect(engine.callsOf("rmi")).toEqual([
        ["rmi", OLD],
        ["rmi", OLD],
      ]);
    });

    test("an office on an older image of the same reference removes that image by ID", async () => {
      const engine = new FakeEngine();
      engine.seed("mikan-sandbox-alice", "alice", {
        running: false,
        image: IMAGE,
        labels: { "mikan.image-id": "sha256:old" },
      });

      await manager(engine).provision("alice");

      expect(engine.callsOf("rmi")).toEqual([["rmi", "sha256:old"]]);
    });

    test("an operator's own image that still has a name is never removed", async () => {
      const engine = new FakeEngine();
      engine.images.set("acme/sandbox:dev", "sha256:old");
      engine.seed("mikan-sandbox-alice", "alice", {
        running: false,
        image: "acme/sandbox:dev",
        labels: { "mikan.image-id": "sha256:old" },
      });

      await manager(engine).provision("alice");

      expect(engine.callsOf("rmi")).toEqual([]);
      expect(engine.images.get("acme/sandbox:dev")).toBe("sha256:old");
    });

    test("an office replaced for its network still releases its older image", async () => {
      const engine = new FakeEngine();
      engine.images.set(OLD, "sha256:old");
      engine.seed("mikan-sandbox-alice", "alice", {
        running: false,
        image: OLD,
        labels: { "mikan.image-id": "sha256:old", "mikan.network": "legacy-network" },
      });

      await manager(engine).provision("alice");

      expect(engine.callsOf("rmi")).toEqual([["rmi", OLD]]);
      expect(engine.images.has(OLD)).toBe(false);
    });

    test("replacing a container that is already on the configured image removes no image", async () => {
      const engine = new FakeEngine();
      engine.seed("mikan-sandbox-alice", "alice", { running: false, image: IMAGE });

      await manager(engine).provision("alice", {
        mounts: [{ source: "/w/a", target: "/workspace/a" }],
      });

      expect(engine.callsOf("run")).toHaveLength(1);
      expect(engine.callsOf("rmi")).toEqual([]);
    });
  });

  test("a new container mounts only the office projection, with no home volume", async () => {
    const engine = new FakeEngine();

    await manager(engine).provision("alice", {
      mounts: [{ source: "/w/a", target: "/workspace/a" }],
    });

    const runArgs = engine.callsOf("run")[0] ?? [];
    const volumes = runArgs.flatMap((arg, index) => (runArgs[index - 1] === "-v" ? [arg] : []));
    expect(volumes).toEqual(["/w/a:/workspace/a", helperSpec]);
    expect(engine.callsOf("volume")).toEqual([]);
  });

  test("directory activity is not drift, but a replaced directory is", async () => {
    const source = mkdtempSync(join(tmpdir(), "mikan-fingerprint-"));
    try {
      const mounts = [{ source, target: "/workspace/office" }];
      const engine = new FakeEngine();
      const sandbox = manager(engine);
      await sandbox.provision("alice", { mounts });

      writeFileSync(join(source, "log.jsonl"), "line\n");
      const stable = infoLogs();
      await sandbox.provision("alice", { mounts });
      expect(stable).not.toHaveBeenCalledWith(expect.stringContaining("out of date"));
      expect(engine.callsOf("rm")).toEqual([]);
      stable.mockRestore();

      rmSync(source, { recursive: true, force: true });
      mkdirSync(source);
      const replaced = infoLogs();
      await sandbox.provision("alice", { mounts });
      expect(replaced).toHaveBeenCalledWith(
        "Container mikan-sandbox-alice is out of date (mount-content); replacing container",
      );
      expect(engine.callsOf("rm")).toEqual([["rm", "-f", hash("mikan-sandbox-alice")]]);
      expect(engine.callsOf("run")).toHaveLength(2);
    } finally {
      rmSync(source, { recursive: true, force: true });
    }
  });

  test("stopIdle stops only containers idle longer than threshold", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine);
    const provisionedAt = Date.parse("2026-04-22T00:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"], now: provisionedAt });

    await sandbox.provision("slack-u111");
    vi.setSystemTime(provisionedAt + 7200000);
    await sandbox.provision("slack-u222");
    await sandbox.stopIdle(3600000);

    expect(engine.callsOf("stop")).toEqual([["stop", hash("mikan-sandbox-slack-u111")]]);
  });

  test("an idle sweep queued behind a provision leaves the refreshed computer running", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine);
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    await sandbox.provision("office");
    vi.setSystemTime(2000);
    await Promise.all([sandbox.provision("office"), sandbox.stopIdle(1000)]);
    expect(engine.callsOf("stop")).toEqual([]);
  });

  test.each(["queued", "inspecting"])(
    "a viewer can retain a computer while an idle stop is %s",
    async (phase) => {
      const engine = new FakeEngine();
      const sandbox = manager(engine);
      await sandbox.provision("office");
      const inspection = createDeferred<void>();
      engine.holds.set("inspect", inspection.promise);
      const prior = engine.callsOf("inspect").length;
      const sweep = sandbox.stopIdle(-1);
      if (phase === "inspecting") {
        await vi.waitFor(() => expect(engine.callsOf("inspect")).toHaveLength(prior + 1));
      }
      const release = sandbox.retain("office");
      inspection.resolve();
      await sweep;
      release();
      expect(engine.callsOf("stop")).toEqual([]);
    },
  );

  test.each(["office", "office-snapshot-" + "a".repeat(24)])(
    "desktop startup during idle inspection keeps both relays for %s",
    async (key) => {
      const engine = new FakeEngine();
      const sandbox = withEgress(engine);
      await sandbox.provision(key);
      const github = vi.spyOn(GithubComputerProvisioning.prototype, "retire");
      const gar = vi.spyOn(GarComputerProvisioning.prototype, "retire");
      const inspection = createDeferred<void>();
      engine.holds.set("inspect", inspection.promise);
      const prior = engine.callsOf("inspect").length;
      const sweep = sandbox.stopIdle(-1);
      await vi.waitFor(() => expect(engine.callsOf("inspect")).toHaveLength(prior + 1));
      const startup = createDeferred<{ stdout: string }>();
      const desktop = new OfficeDesktop(sandbox, { execFile: () => startup.promise });
      const started = desktop.start(key);
      inspection.resolve();
      await sweep;
      startup.resolve({ stdout: "" });
      await expect(started).resolves.toBe("ready");
      expect(github).not.toHaveBeenCalled();
      expect(gar).not.toHaveBeenCalled();
      expect(sandbox.isRunning(key)).toBe(true);
      await sandbox.stopIdle(-1);
      expect(sandbox.isRunning(key)).toBe(false);
    },
  );

  test.each(["office", "office-snapshot-" + "a".repeat(24)])(
    "a new desktop cannot claim %s after idle retirement starts",
    async (key) => {
      const engine = new FakeEngine();
      const sandbox = withEgress(engine);
      await sandbox.provision(key);
      const retirement = createDeferred<void>();
      const github = vi
        .spyOn(GithubComputerProvisioning.prototype, "retire")
        .mockReturnValueOnce(retirement.promise);
      const sweep = sandbox.stopIdle(-1);
      await vi.waitFor(() => expect(github).toHaveBeenCalledWith(key));
      const desktop = new OfficeDesktop(sandbox, { execFile: engine.exec, spawn: vi.fn() });
      try {
        expect(() => sandbox.retain(key)).toThrow(/retired/i);
        await expect(desktop.start(key)).resolves.toBe("stopped");
      } finally {
        retirement.resolve();
        await sweep;
      }
      expect(sandbox.isRunning(key)).toBe(false);
      expect(() => desktop.connect(key)).toThrow(/not running/i);
      await sandbox.provision(key);
      sandbox.retain(key)();
    },
  );

  test.each(["stop", "remove", "idle"] as const)(
    "%s still retires both relays without touching an unverified instance",
    async (action) => {
      const engine = new FakeEngine();
      const sandbox = withEgress(engine);
      await sandbox.provision("office");
      const github = vi.spyOn(GithubComputerProvisioning.prototype, "retire");
      const gar = vi.spyOn(GarComputerProvisioning.prototype, "retire");
      engine.failures.set("inspect", Error("inspection unavailable"));
      const shutdown = action === "idle" ? sandbox.stopIdle(-1) : sandbox[action]("office");
      await expect(shutdown).rejects.toThrow("inspection unavailable");
      expect(github).toHaveBeenCalledWith("office");
      expect(gar).toHaveBeenCalledWith("office");
      expect(engine.callsOf("stop")).toEqual([]);
      expect(engine.callsOf("rm")).toEqual([]);
    },
  );

  test("a failed GitHub revocation keeps the partially retired computer unavailable", async () => {
    const engine = new FakeEngine();
    const sandbox = withEgress(engine);
    const signal = new AbortController().signal;
    const revoke = vi.fn(async () => {
      throw Error("revocation unconfirmed");
    });
    vi.spyOn(GithubComputerProvisioning.prototype, "owner").mockReturnValue({
      signal,
      current: () => true,
      linked: () => true,
      grant: async () => ({
        signal,
        current: () => true,
        api: async ({ trackRevoke }) => {
          let pending: Promise<void> | undefined;
          trackRevoke(() => (pending ??= revoke()));
          return { status: 200, body: Buffer.from("{}") };
        },
      }),
    });
    await sandbox.provision("office");
    const bound = sandbox.bindGithubEnv("office");
    await bound?.();
    const gar = vi.spyOn(GarComputerProvisioning.prototype, "retire");
    await expect(sandbox.stopIdle(-1)).rejects.toThrow("revocation unconfirmed");
    expect(gar).toHaveBeenCalledWith("office");
    expect(engine.callsOf("stop")).toEqual([]);
    expect(sandbox.isRunning("office")).toBe(false);
    expect(() => sandbox.retain("office")).toThrow(/retired/i);
    const desktop = new OfficeDesktop(sandbox, { execFile: engine.exec });
    await expect(desktop.start("office")).resolves.toBe("stopped");
    await expect(sandbox.stopIdle(-1)).rejects.toThrow("revocation unconfirmed");
    await sandbox.provision("office");
    await expect(bound?.()).rejects.toThrow("GitHub account changed");
    await expect(desktop.start("office")).resolves.toBe("ready");
    await expect(sandbox.stopIdle(-1)).rejects.toThrow("revocation unconfirmed");
    expect(revoke).toHaveBeenCalledOnce();
  });

  test("a fresh provision admits desktop viewers only after relay setup completes", async () => {
    const engine = new FakeEngine();
    const sandbox = withEgress(engine);
    await sandbox.provision("office");
    const desktop = new OfficeDesktop(sandbox, { execFile: engine.exec });
    vi.spyOn(GithubComputerProvisioning.prototype, "retire").mockRejectedValueOnce(
      Error("retirement failed"),
    );
    await expect(sandbox.stopIdle(-1)).rejects.toThrow("retirement failed");
    engine.failures.set("inspect", Error("engine unavailable"));
    await expect(sandbox.provision("office")).rejects.toThrow("engine unavailable");
    await expect(desktop.start("office")).resolves.toBe("stopped");
    const setup = createDeferred<void>();
    const gar = vi
      .spyOn(GarComputerProvisioning.prototype, "ensure")
      .mockReturnValueOnce(setup.promise);
    const provision = sandbox.provision("office");
    await vi.waitFor(() => expect(gar).toHaveBeenCalledOnce());
    await expect(desktop.start("office")).resolves.toBe("stopped");
    setup.resolve();
    await provision;
    await expect(desktop.start("office")).resolves.toBe("ready");
    expect(engine.callsOf("exec")).toHaveLength(1);
    await sandbox.stopIdle(-1);
    expect(engine.callsOf("stop")).toHaveLength(1);
  });

  test("exec runs a command in the office's container without provisioning it", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine);

    engine.seed("mikan-sandbox-slack-u111", "slack-u111");
    await expect(sandbox.exec("slack-u111", ["sh", "-c", "true"])).resolves.toEqual({ stdout: "" });

    expect(engine.callsOf("exec")).toEqual([
      ["exec", hash("mikan-sandbox-slack-u111"), "sh", "-c", "true"],
    ]);
    expect(engine.callsOf("run")).toEqual([]);
    expect(engine.callsOf("start")).toEqual([]);
  });

  test("stopIdle keeps a container while a viewer retains it, and counts the release as use", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine);
    const provisionedAt = Date.parse("2026-04-22T00:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"], now: provisionedAt });

    await sandbox.provision("slack-u111");
    const release = sandbox.retain("slack-u111");
    vi.setSystemTime(provisionedAt + 7200000);
    await sandbox.stopIdle(3600000);
    expect(engine.callsOf("stop")).toEqual([]);

    release();
    await sandbox.stopIdle(3600000);
    expect(engine.callsOf("stop")).toEqual([]);

    vi.setSystemTime(provisionedAt + 7200000 + 3600001);
    await sandbox.stopIdle(3600000);
    expect(engine.callsOf("stop")).toEqual([["stop", hash("mikan-sandbox-slack-u111")]]);
  });

  test.each([
    ["Docker's RFC 3339", "2026-04-22T00:00:00.000000000Z"],
    ["Podman's local time", "2026-04-22 08:00:00.000000000 +0800 CST"],
  ])("reconcile restores idle time from %s start timestamps", async (_format, startedAt) => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-slack-u123-d123", "slack-u123-d123", {
      startedAt,
      mounts: [{ source: "/srv/mikan/workspace/slack-u123-d123", target: "/workspace" }],
    });
    const sandbox = manager(engine);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-04-22T00:00:01.000Z") });

    await sandbox.reconcile("/srv/mikan/workspace");
    await sandbox.stopIdle(1000);
    expect(engine.callsOf("stop")).toEqual([]);

    await sandbox.stopIdle(999);
    expect(engine.callsOf("stop")).toEqual([["stop", hash("mikan-sandbox-slack-u123-d123")]]);
  });

  test.each(
    [[], ["other"], [DockerContainerManager.networkName("alice"), "other"]].map((networks) => ({
      networks,
    })),
  )("a correct label cannot authorize unexpected live networks $networks", async ({ networks }) => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-alice", "alice", { networks });
    const sandbox = manager(engine);
    await expect(sandbox.exec("alice", ["true"])).rejects.toThrow(/network attachment/);
    await expect(sandbox.provision("alice")).rejects.toThrow(/network attachment/);
    for (const op of ["exec", "start", "rm", "run"]) expect(engine.callsOf(op)).toEqual([]);
  });

  test("a matching network name cannot authorize a different bridge ID", async () => {
    const engine = new FakeEngine();
    const instance = engine.seed("mikan-sandbox-alice", "alice");
    instance.attachmentId = engine.networkId(DockerContainerManager.networkName("bob"));
    await expect(manager(engine).exec("alice", ["true"])).rejects.toThrow(/network attachment/);
    expect(engine.callsOf("exec")).toEqual([]);
  });

  test("native CNI identity must confirm the driver behind an unnamed interface", async () => {
    const engine = new FakeEngine();
    const instance = engine.seed("mikan-sandbox-alice", "alice", { networks: ["unknown-eth0"] });
    const sandbox = manager(engine);
    engine.cniDriver = "macvlan";
    await expect(sandbox.exec("alice", ["true"])).rejects.toThrow(/bridge metadata/);
    engine.cniDriver = "bridge";
    instance.networkMode = engine.networkId(DockerContainerManager.networkName("bob"));
    await expect(sandbox.exec("alice", ["true"])).rejects.toThrow(/network attachment/);
    instance.networkMode = engine.networkId(DockerContainerManager.networkName("alice"));
    await sandbox.exec("alice", ["true"]);
    expect(engine.callsOf("exec")).toHaveLength(1);
  });

  test("reconcile requires a local writable office, even with local read-only mounts", async () => {
    const engine = new FakeEngine();
    const root = "/srv/a/workspace";
    const shared = { source: root + "/skills", target: "/workspace/skills", readOnly: true };
    for (const [key, mounts] of [
      ["readonly", [shared]],
      ["mixed", [...mountedAt(root), { source: "/other/x", target: "/workspace/x" }]],
      ["foreign", [...mountedAt("/other"), shared]],
    ] as const) {
      engine.seed("mikan-sandbox-" + key, key, {
        mounts: [...mounts],
        labels: { "mikan.workspace": hash(root) },
      });
    }
    const sandbox = manager(engine);
    await sandbox.reconcile(root);
    await sandbox.stopIdle(-1);
    expect(engine.callsOf("stop")).toEqual([]);
    await expect(sandbox.exec("foreign", ["true"])).rejects.toThrow(/not owned/);
    expect(engine.callsOf("exec")).toEqual([]);
  });

  test("reconcile leaves containers of another workspace alone", async () => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-slack-u1", "slack-u1", { mounts: mountedAt("/srv/a/workspace") });
    engine.seed("mikan-sandbox-slack-u2", "slack-u2", { mounts: mountedAt("/srv/b/workspace") });
    engine.seed("mikan-sandbox-slack-u3", "slack-u3", {
      mounts: mountedAt("/srv/a/workspace-old"),
    });
    const sandbox = manager(engine);

    await sandbox.reconcile("/srv/a/workspace");
    await sandbox.stopIdle(-1);

    expect(engine.callsOf("stop")).toEqual([["stop", hash("mikan-sandbox-slack-u1")]]);
  });

  test("a mount change cannot replace the active conversation computer while retained", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine);
    const mounts = [{ source: "/host/office", target: "/workspace/office" }];
    await sandbox.provision("office", { mounts });
    const release = sandbox.retain("office");
    const changed = {
      mounts: [
        ...mounts,
        { source: "/host/copy", target: "/workspace/public/copy", readOnly: true },
      ],
    };
    await expect(sandbox.provision("office", changed)).rejects.toThrow(/in use/);
    expect(engine.callsOf("rm")).toHaveLength(0);
    expect(sandbox.isRunning("office")).toBe(true);
    release();
    await sandbox.provision("office", changed);
    expect(engine.callsOf("run")).toHaveLength(2);
  });

  test("concurrent provision calls for the same vaultId share one run", async () => {
    const engine = new FakeEngine();
    const run = createDeferred<void>();
    engine.holds.set("run", run.promise);
    const sandbox = manager(engine);

    const first = sandbox.provision("slack-u123");
    const second = sandbox.provision("slack-u123");
    run.resolve();
    await Promise.all([first, second]);

    expect(engine.callsOf("run")).toHaveLength(1);
  });

  test("failed start clears cached state and allows re-inspection", async () => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-slack-u123", "slack-u123", { running: false });
    engine.failures.set("start", new Error("start failed"));
    const sandbox = manager(engine);

    await expect(sandbox.provision("slack-u123")).rejects.toThrow(/start failed/);
    await sandbox.stopIdle(-1);
    expect(engine.callsOf("stop")).toEqual([]);

    await expect(sandbox.provision("slack-u123")).resolves.toBe(hash("mikan-sandbox-slack-u123"));
    expect(engine.callsOf("start")).toHaveLength(2);
  });

  test("sets CPU limits as a quota per period, which every engine can update", async () => {
    const engine = new FakeEngine();

    await manager(engine, { limits: { cpus: "0.5", memory: "512m" } }).provision("slack-u123");

    const limitArgs = [
      "--cpu-period",
      "100000",
      "--cpu-quota",
      "50000",
      "--memory",
      "512m",
      "--memory-swap",
      "512m",
    ];
    expect(engine.callsOf("run")[0]?.join(" ")).toContain(limitArgs.join(" "));
    expect(engine.callsOf("update")).toEqual([
      ["update", ...limitArgs, hash("mikan-sandbox-slack-u123")],
    ]);
  });

  test("applies limits to already-running containers", async () => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-slack-u123", "slack-u123");

    await manager(engine, { limits: { cpus: "1", memory: "1g" } }).provision("slack-u123");

    expect(engine.callsOf("update")).toEqual([
      [
        "update",
        "--cpu-period",
        "100000",
        "--cpu-quota",
        "100000",
        "--memory",
        "1g",
        "--memory-swap",
        "1g",
        hash("mikan-sandbox-slack-u123"),
      ],
    ]);
  });

  test("skips update when no limits are configured", async () => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-slack-u123", "slack-u123");

    await manager(engine).provision("slack-u123");

    expect(engine.callsOf("update")).toEqual([]);
  });

  test("setLimits applies temporary limits to a running container", async () => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-slack-u123", "slack-u123");
    const sandbox = manager(engine, { limits: { cpus: "0.5", memory: "1g" } });

    await sandbox.provision("slack-u123");
    const status = await sandbox.setLimits("slack-u123", { cpus: "2", memory: "4g" });

    expect(status).toEqual({ limits: { cpus: "2", memory: "4g" } });
    expect(engine.callsOf("update").at(-1)).toEqual([
      "update",
      "--cpu-period",
      "100000",
      "--cpu-quota",
      "200000",
      "--memory",
      "4g",
      "--memory-swap",
      "4g",
      hash("mikan-sandbox-slack-u123"),
    ]);
  });

  test("setLimits affects the next run before a container exists", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine, { limits: { memory: "1g" } });

    await sandbox.setLimits("slack-u123", { cpus: "2" });
    await sandbox.provision("slack-u123");

    expect(engine.callsOf("run")[0]?.join(" ")).toContain(
      "--cpu-period 100000 --cpu-quota 200000 --memory 1g --memory-swap 1g",
    );
  });

  test("stopping a container returns it to the configured limits", async () => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-slack-u123", "slack-u123");
    const sandbox = manager(engine, { limits: { cpus: "0.5", memory: "1g" } });

    await sandbox.provision("slack-u123");
    await sandbox.setLimits("slack-u123", { cpus: "2", memory: "4g" });
    await sandbox.stop("slack-u123");

    expect(sandbox.getLimitStatus("slack-u123")).toEqual({
      limits: { cpus: "0.5", memory: "1g" },
    });
  });

  test("provision succeeds even when update fails", async () => {
    const engine = new FakeEngine();
    engine.failures.set("update", new Error("update unsupported"));

    await expect(
      manager(engine, { limits: { memory: "256m" } }).provision("slack-u123"),
    ).resolves.toBe(hash("mikan-sandbox-slack-u123"));
  });

  test("kills a container before removing it, so removal never waits for a stop timeout", async () => {
    const engine = new FakeEngine();
    engine.seed("mikan-sandbox-alice", "alice", { labels: { "mikan.network": "bridge" } });

    await manager(engine).provision("alice");

    const removal = engine.calls.filter((args) => args[0] === "kill" || args[0] === "rm");
    expect(removal).toEqual([
      ["kill", hash("mikan-sandbox-alice")],
      ["rm", "-f", hash("mikan-sandbox-alice")],
    ]);
  });

  test("remove deletes the container and the per-office network", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine);

    await sandbox.provision("slack-u123");
    await sandbox.remove("slack-u123");
    await sandbox.remove("slack-u123");

    expect(engine.callsOf("rm")).toEqual([["rm", "-f", hash("mikan-sandbox-slack-u123")]]);
    expect(engine.callsOf("network").slice(-2)).toEqual([
      ["network", "rm", engine.networkId("mikan-sandbox-net-slack-u123")],
      ["network", "ls", "--filter", "name=^mikan-sandbox-net-slack-u123$", "--format", "{{.Name}}"],
    ]);
  });
  test("checks that a new container can use its mounts before anything runs in it", async () => {
    const engine = new FakeEngine();

    await manager(engine).provision("slack-u123", {
      mounts: [
        { source: "/host/office", target: "/workspace/office" },
        { source: "/host/public", target: "/workspace/public", readOnly: true },
      ],
    });

    expect(engine.callsOf("exec")).toEqual([
      ["exec", hash("mikan-sandbox-slack-u123"), "test", "-w", "/workspace/office"],
      ["exec", hash("mikan-sandbox-slack-u123"), "test", "-r", "/workspace/public"],
    ]);
  });

  test("a resumed container must still be able to use its mounts", async () => {
    const engine = new FakeEngine();
    const sandbox = manager(engine);
    const mounts = [{ source: "/host/office", target: "/workspace/office" }];
    await sandbox.provision("alice", { mounts });
    await sandbox.stop("alice");
    engine.failures.set("exec", new Error("Mount is inaccessible after restart"));

    await expect(sandbox.provision("alice", { mounts })).rejects.toThrow(
      /cannot write \/workspace\/office/,
    );
    expect(engine.containers.has("mikan-sandbox-alice")).toBe(false);
    await expect(sandbox.provision("alice", { mounts })).resolves.toBe(hash("mikan-sandbox-alice"));
  });

  test("a container that cannot use a mount is removed and the error says why", async () => {
    const engine = new FakeEngine();
    engine.failures.set("exec", new Error("Command failed: docker exec … test -w"));
    const sandbox = manager(engine);
    const mounts = [{ source: "/host/office", target: "/workspace/office" }];

    await expect(sandbox.provision("slack-u123", { mounts })).rejects.toThrow(
      /cannot write \/workspace\/office.*\/host\/office.*as root.*rootless/s,
    );
    expect(engine.containers.has("mikan-sandbox-slack-u123")).toBe(false);

    await sandbox.provision("slack-u123", { mounts });
    expect(engine.containers.has("mikan-sandbox-slack-u123")).toBe(true);
  });
});

test("startup refuses a missing helper even when the workspace is writable, and removes only the probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "helper-check-"));
  const id = "a".repeat(64);
  const cli = join(root, "nerdctl");
  const meta = {
    Id: id,
    Image: "fixture",
    HostConfig: { Privileged: false, CapDrop: ["ALL"] },
    Mounts: [
      { Type: "bind", Source: helperMount.source, Destination: helperMount.target, RW: false },
    ],
  };
  writeFileSync(
    cli,
    [
      "#!/bin/sh",
      'case "$1" in',
      `inspect) echo '${JSON.stringify(meta)}';;`,
      "image) echo amd64;;",
      'cp) echo "missing Pi helper" >&2; exit 1;;',
      "*) exit 2;; esac",
    ].join("\n"),
    { mode: 0o700 },
  );
  const run = vi.fn<DockerExecFile>(async (_engine, args) => {
    if (args[0] === "run") {
      const mount = args.find((x) => x.endsWith(":/workspace"));
      if (!mount) throw Error("missing workspace");
      writeFileSync(join(mount.slice(0, -":/workspace".length), "check"), "ok");
      return { stdout: args.includes("-d") ? id : "ok" };
    }
    return { stdout: "" };
  });
  try {
    const probeManager = new DockerContainerManager(IMAGE, {
      engine: cli,
      execFileImpl: run,
    });
    await expect(probeManager.checkWorkspace(root)).rejects.toMatchObject({
      message: expect.stringMatching(/pi-env.*read-only/i),
      cause: expect.objectContaining({ message: expect.stringContaining("missing Pi helper") }),
    });
    expect(run.mock.calls[0]?.[1]).not.toContain("--rm");
    expect(run.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(["--network", "none", "--cap-drop", "ALL", helperSpec]),
    );
    expect(run).toHaveBeenLastCalledWith(cli, ["rm", "-f", id]);
    expect(readdirSync(root)).toEqual(["nerdctl"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
