import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import { bridgeSubnets } from "./bridge-subnets.js";
import { isRecord } from "../unknown-values.js";
import * as oci from "./oci.js";
const prefix = "mikan-sandbox-net-";
const ownerOf = (root: string) => createHash("sha256").update(resolve(root)).digest("hex");
const lines = (s: string) => s.trim().split(/\s+/).filter(Boolean);
function ignoreMissingDockerNetwork(id: string, command: "inspect" | "rm") {
  const missing = `Error response from daemon: network ${id} not found`;
  return (error: unknown) => {
    if (isRecord(error) && error.code === 1 && typeof error.stderr === "string") {
      const stderr = error.stderr.trim();
      if (stderr === missing || (command === "rm" && stderr === `${missing}\nexit status 1`))
        return;
    }
    throw error;
  };
}
interface Options {
  run(args: string[]): Promise<{ stdout: string }>;
  engine(): string;
  pool?: string;
  workspaceRoot?: string;
}
interface Attachment {
  key: string;
  containerName: string;
  running: boolean;
  networkMode?: string;
  networkJson?: string;
}
export class SandboxBridges {
  static networkName(key: string) {
    return prefix + key;
  }
  private readonly allocate: ReturnType<typeof bridgeSubnets>;
  private root?: string;
  constructor(private options: Options) {
    this.allocate = bridgeSubnets(options.pool);
    if (options.workspaceRoot) this.bindWorkspace(options.workspaceRoot);
  }
  private async list(...args: string[]) {
    return lines((await this.options.run(["network", "ls", ...args])).stdout);
  }
  private async occupied() {
    const ids = await this.list("-q", "--no-trunc");
    if (!ids.length) return [];
    return lines(
      (
        await this.options.run([
          "network",
          "inspect",
          "--format",
          "{{range .IPAM.Config}}{{println .Subnet}}{{end}}",
          ...ids,
        ])
      ).stdout,
    );
  }
  get workspaceRoot() {
    return this.root;
  }
  get workspaceOwner() {
    return ownerOf(this.root ?? process.cwd());
  }
  private async nativeBridge(name: string, id: string) {
    const { stdout } = await this.options.run([
      "network",
      "inspect",
      "--mode=native",
      "--format",
      "{{json .CNI}}",
      id,
    ]);
    const cni: unknown = JSON.parse(stdout);
    return (
      isRecord(cni) &&
      cni.name === name &&
      cni.nerdctlID === id &&
      Array.isArray(cni.plugins) &&
      isRecord(cni.plugins[0]) &&
      cni.plugins[0].type === "bridge"
    );
  }
  async find(key: string) {
    const name = SandboxBridges.networkName(key);
    if (!(await this.list(...oci.nameFilter(name), "--format", "{{.Name}}")).includes(name)) return;
    return this.inspect(key);
  }
  private async inspect(key: string, expectedId?: string) {
    const name = SandboxBridges.networkName(key);
    const raw: unknown = JSON.parse(
      (await this.options.run(["network", "inspect", "--format", "{{json .}}", expectedId ?? name]))
        .stdout,
    );
    if (!isRecord(raw)) throw Error("Cannot verify sandbox bridge");
    const labels = raw.Labels ?? raw.labels,
      id = raw.Id ?? raw.id,
      endpoints = raw.Containers ?? raw.containers;
    const validId = oci.isInstanceId(id);
    const unverified = (check: string) =>
      Error(
        `Bridge ${name} (${validId ? id : "invalid ID"}) is not owned by this workspace (${check}). Leave it untouched; reconcile offline on the recorded engine before retrying.`,
      );
    const driver = raw.Driver ?? raw.driver;
    if (
      (raw.Name ?? raw.name) !== name ||
      !validId ||
      (expectedId !== undefined && id !== expectedId) ||
      (driver === undefined ? !(await this.nativeBridge(name, id)) : driver !== "bridge")
    )
      throw unverified("bridge metadata");
    if (
      !isRecord(labels) ||
      !oci.managedBy(key, labels[oci.managedKey], labels[oci.imageKey], labels[oci.keyLabel])
    )
      throw unverified("management labels");
    if (labels[oci.workspaceLabel] !== this.workspaceOwner) throw unverified("workspace label");
    return {
      id,
      native: driver === undefined,
      owner: labels[oci.workspaceLabel],
      empty: isRecord(endpoints) && Object.keys(endpoints).length === 0,
    };
  }
  async assertAttachment({ key, containerName, running, networkMode, networkJson }: Attachment) {
    const bridge = await this.find(key);
    if (!bridge)
      throw Error(`Missing bridge for ${containerName}; reconcile offline on the recorded engine.`);
    if (!running) return;
    const networks: unknown = JSON.parse(networkJson || "null");
    const expected = bridge.native ? "unknown-eth0" : SandboxBridges.networkName(key);
    const endpoint = isRecord(networks) ? networks[expected] : undefined;
    if (
      !isRecord(networks) ||
      Object.keys(networks).length !== 1 ||
      !isRecord(endpoint) ||
      (bridge.native
        ? networkMode !== bridge.id
        : endpoint.NetworkID !== undefined &&
          endpoint.NetworkID !== "" &&
          endpoint.NetworkID !== bridge.id)
    )
      throw Error(
        `Unexpected network attachment for ${containerName}. Reconcile offline before retrying.`,
      );
  }
  async ensure(key: string) {
    const name = SandboxBridges.networkName(key);
    const existing = await this.find(key);
    if (existing) return existing.id;
    await this.allocate(
      key,
      async (subnet) => {
        await this.options.run([
          "network",
          "create",
          "--driver",
          "bridge",
          "--subnet",
          subnet,
          ...oci.labelArgs(oci.managedLabels(key, this.workspaceOwner)),
          name,
        ]);
      },
      () => this.occupied(),
    );
    const created = await this.find(key);
    if (!created) throw Error("Sandbox bridge disappeared during creation");
    return created.id;
  }
  async remove(key: string) {
    const bridge = await this.find(key);
    if (bridge) await this.options.run(["network", "rm", bridge.id]);
  }
  private get isDocker() {
    return basename(this.options.engine()) === "docker";
  }
  async removeInstance(key: string, id: string) {
    const bridge = this.isDocker ? await this.inspectDockerInstance(key, id) : await this.find(key);
    if (bridge?.id === id) await this.removeVerified(id);
  }
  private async inspectDockerInstance(key: string, id: string | undefined) {
    if (!oci.isInstanceId(id)) throw Error("Cannot verify listed sandbox bridge ID");
    return this.inspect(key, id).catch(ignoreMissingDockerNetwork(id, "inspect"));
  }
  private async removeVerified(id: string) {
    const args = ["network", "rm", id];
    if (this.isDocker) await this.options.run(args).catch(ignoreMissingDockerNetwork(id, "rm"));
    else await this.options.run(args);
  }
  bindWorkspace(root: string) {
    const path = resolve(root);
    if (this.root && this.root !== path) throw Error("Sandbox workspace changed");
    this.root = path;
  }
  async reconcile(hasContainer: (key: string) => Promise<boolean>) {
    const owner = this.workspaceOwner;
    const docker = this.isDocker;
    const { stdout } = await this.options.run([
      "network",
      "ls",
      ...oci.managedFilters(owner),
      ...(docker ? ["--no-trunc", "--format", "{{.Name}}\t{{.ID}}"] : ["--format", "{{.Name}}"]),
    ]);
    for (const entry of docker ? stdout.trim().split("\n") : lines(stdout)) {
      const [name = "", id] = entry.trim().split("\t");
      if (!name.startsWith(prefix)) continue;
      const key = name.slice(prefix.length);
      if (!/^[\w.-]+$/.test(key) || (await hasContainer(key))) continue;
      const bridge = docker ? await this.inspectDockerInstance(key, id) : await this.find(key);
      if (bridge?.owner === owner && bridge.empty) await this.removeVerified(bridge.id);
    }
  }
}
