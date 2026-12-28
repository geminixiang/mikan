import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import * as log from "../log.js";
import { isPublishedSandboxImage } from "./published-image.js";
import { reportUserFacingError } from "../observability/index.js";

const execFileAsync = promisify(execFile);

const CONVERSATION_ID_LABEL_KEY = "mikan.conversation-id";
const MOUNT_SIGNATURE_LABEL_KEY = "mikan.mount-signature";
const NETWORK_LABEL_KEY = "mikan.network";
const IMAGE_ID_LABEL_KEY = "mikan.image-id";

function isSnapshotKey(key: string) {
  return /-snapshot-[a-f0-9]{24}$/.test(key);
}
type DriftReason = "binds" | "mount-content" | "network" | "image";

interface ContainerState {
  running: boolean;
  lastUsed: number;
}

interface ContainerSnapshot {
  id: string;
  running: boolean;
  image: string;
  mountSignature?: string;
  network?: string;
  imageId?: string;
  binds: ContainerMount[];
}

import type {
  ContainerMount,
  DockerContainerManagerOptions,
  ProvisionOptions,
  ResourceLimits,
  SandboxLimitStatus,
} from "./types.js";
import { errorMessage, isRecord } from "../unknown-values.js";
import type { DockerExecFile } from "./types.js";
import { materializeWorkspace } from "../office/projection.js";
import { GithubComputerProvisioning, engineEgressFormat } from "./github-provisioning.js";
import { jobLease } from "./job-lease.js";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createContainerExecutionEnv } from "./container.js";
import { helperMount } from "./helper.js";
import { SandboxBridges } from "./bridges.js";
import * as oci from "./oci.js";
import { containerEngine } from "./engine.js";
import { startInstaller, sweepInstallers } from "./installer.js";

export class DockerContainerManager {
  private readonly github?: GithubComputerProvisioning;
  private state = new Map<string, ContainerState>();
  private keyQueues = new Map<string, Promise<unknown>>();
  private readonly bridges: SandboxBridges;
  private readonly limits?: ResourceLimits;
  private readonly retained = new Map<string, number>();
  private readonly overrideLimits = new Map<string, ResourceLimits>();
  private readonly execFileImpl: DockerExecFile;
  private readonly configuredEngine: string | undefined;
  private readonly timeZone: string;
  private imagePull?: Promise<void>;

  constructor(
    private readonly image: string,
    options: DockerContainerManagerOptions = {},
  ) {
    this.bridges = new SandboxBridges({
      run: this.run,
      engine: () => this.engine,
      pool: options.networkPool,
      workspaceRoot: options.workspaceRoot,
    });
    this.limits = options.limits;
    this.github =
      options.githubEgress &&
      new GithubComputerProvisioning(
        options.githubEgress,
        (key) => this.inspect(DockerContainerManager.containerName(key), engineEgressFormat),
        this.run,
      );
    this.execFileImpl = options.execFileImpl ?? execFileAsync;
    this.configuredEngine = options.engine;
    this.timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  get engine(): string {
    return this.configuredEngine ?? containerEngine();
  }

  private readonly run = (args: string[]) => this.execFileImpl(this.engine, args);

  projectedJobs(
    projection: Parameters<typeof materializeWorkspace>[0],
    registration: Pick<
      Parameters<typeof jobLease>[0],
      "work" | "currentWork" | "register" | "verifyStop"
    >,
  ) {
    const engine = this.engine;
    const run = (args: readonly string[]) => this.execFileImpl(engine, [...args]);
    return jobLease({
      ...registration,
      engine: run,
      createFromProjection: (command) => {
        const plan = materializeWorkspace(projection);
        const cwd = plan.roots.runtimeWorkspaceRoot;
        return run([
          "create",
          "--network",
          "none",
          ...oci.isolation(this.limits),
          ...oci.mountArgs(plan.mounts),
          "--workdir",
          cwd,
          "--entrypoint",
          "sh",
          this.image,
          "-c",
          command,
        ]);
      },
    });
  }

  async installer(options: {
    mounts: ContainerMount[];
    workdir: string;
    host: string;
    lifetimeSeconds: number;
    computer: string;
  }) {
    const image = await this.pulledImageId();
    const computer = await this.inspectContainer(options.computer);
    if (computer?.imageId && computer.imageId !== image)
      throw Error("Conversation computer runs another image");
    const token = randomUUID();
    const key = `installer-${token}`;
    const network = await this.bridges.ensure(key);
    const removeBridge = () => this.bridges.removeInstance(key, network);
    try {
      const started = await startInstaller({
        ...options,
        run: this.run,
        engine: this.engine,
        image,
        token,
        network,
        owner: this.bridges.workspaceOwner,
        isolation: oci.isolation(this.limits),
      });
      let removal: Promise<void> | undefined;
      return {
        ...started,
        remove: () => (removal ??= started.remove().then(removeBridge)),
      };
    } catch (error) {
      await removeBridge().catch(() => undefined);
      throw error;
    }
  }

  static containerName(containerKey: string): string {
    return `mikan-sandbox-${containerKey}`;
  }

  static networkName(containerKey: string): string {
    return SandboxBridges.networkName(containerKey);
  }

  private serialize<T>(containerKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.keyQueues.get(containerKey) ?? Promise.resolve();
    const next = previous.then(task, task);
    const settled = next.catch(() => undefined);
    this.keyQueues.set(containerKey, settled);
    void settled.then(() => {
      if (this.keyQueues.get(containerKey) === settled) this.keyQueues.delete(containerKey);
    });
    return next;
  }

  async provision(containerKey: string, options: ProvisionOptions = {}): Promise<string> {
    return this.serialize(containerKey, () => this.provisionInner(containerKey, options));
  }

  private async provisionInner(containerKey: string, options: ProvisionOptions): Promise<string> {
    const containerName = DockerContainerManager.containerName(containerKey);
    const mounts = options.mounts ?? [];
    const snapshot = await this.inspectContainer(containerKey);
    const drift = snapshot && (await this.runtimeDrift(containerKey, snapshot, mounts));
    if (drift && this.retained.has(containerKey))
      throw Error("Conversation computer in use; cannot change mounts");
    let id = snapshot?.id;
    try {
      if (!snapshot || drift) {
        await this.github?.retire(containerKey);
        let leftBehind: string | undefined;
        if (snapshot) {
          log.logInfo(`Container ${containerName} is out of date (${drift}); replacing container`);
          leftBehind = await this.imageLeftBehind(snapshot);
          await this.removeInstance(snapshot.id, containerName, "replacement");
        }
        id = await this.runContainer(containerKey, containerName, mounts, options);
        const action = snapshot ? `replaced from image ${this.image}` : "created";
        log.logInfo(`Container ${containerName} ${action}`);
        if (leftBehind) await this.removeImageIfUnused(leftBehind);
      } else if (!snapshot.running) {
        await this.run(["start", snapshot.id]);
        const resumed = await this.inspectContainer(containerKey);
        if (!resumed?.running || resumed.id !== snapshot.id)
          throw Error(`Sandbox container ${containerName} changed or stopped during restart`);
        await this.assertMountsUsable(snapshot.id, mounts);
        log.logInfo(`Container ${containerName} started`);
      }
    } catch (err) {
      await this.github?.retire(containerKey);
      this.state.delete(containerKey);
      if (!(await this.containerExists(containerName))) await this.bridges.remove(containerKey);
      throw err;
    }

    this.state.set(containerKey, { running: true, lastUsed: Date.now() });
    await this.applyResourceLimits(containerKey);
    if (!oci.isInstanceId(id)) throw Error("Missing provisioned container ID");
    await this.attachGithub(containerKey, id, options);
    return id;
  }

  private async attachGithub(containerKey: string, id: string, options: ProvisionOptions) {
    if (!this.github) return;
    const owner = this.github.owner(containerKey, options);
    try {
      await this.github.ensure(containerKey, id, owner);
    } catch (error) {
      log.logWarning(
        `Personal git and gh are unavailable in ${containerKey}; other work continues`,
        errorMessage(error),
      );
    }
  }

  githubPullTitle(containerKey: string, repository: string, number: string) {
    return this.github?.pullTitle(containerKey, repository, number) ?? Promise.resolve(undefined);
  }

  bindGithubEnv(containerKey: string) {
    return this.github?.bindGuestEnv(containerKey);
  }

  async setLimits(containerKey: string, limits: ResourceLimits): Promise<SandboxLimitStatus> {
    this.overrideLimits.set(containerKey, { ...this.limits, ...limits });
    if (this.isRunning(containerKey)) await this.applyResourceLimits(containerKey);
    return this.getLimitStatus(containerKey);
  }

  getLimitStatus(containerKey: string): SandboxLimitStatus {
    return { limits: this.effectiveLimits(containerKey) };
  }

  markUsed(containerKey: string): void {
    const state = this.state.get(containerKey);
    if (state) state.lastUsed = Date.now();
  }

  isRunning(containerKey: string): boolean {
    return this.state.get(containerKey)?.running === true;
  }

  retain(containerKey: string): () => void {
    this.retained.set(containerKey, (this.retained.get(containerKey) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.retained.get(containerKey) ?? 1) - 1;
      if (remaining > 0) this.retained.set(containerKey, remaining);
      else this.retained.delete(containerKey);
      this.markUsed(containerKey);
    };
  }

  async exec(containerKey: string, command: string[]): Promise<{ stdout: string }> {
    const snapshot = await this.inspectContainer(containerKey);
    if (!snapshot) throw Error("Sandbox container not found");
    return this.run(["exec", snapshot.id, ...command]);
  }

  stop(containerKey: string): Promise<void> {
    return this.serialize(containerKey, () => this.stopInner(containerKey));
  }

  private async stopInner(containerKey: string): Promise<void> {
    if (isSnapshotKey(containerKey)) return this.removeInner(containerKey);
    await this.github?.retire(containerKey);
    const containerName = DockerContainerManager.containerName(containerKey);
    const snapshot = await this.inspectContainer(containerKey);
    if (!snapshot) return;
    try {
      await this.run(["stop", snapshot.id]);
      this.state.set(containerKey, { running: false, lastUsed: Date.now() });
      this.overrideLimits.delete(containerKey);
      log.logInfo(`Container ${containerName} stopped (idle)`);
    } catch (err) {
      log.logWarning(`Failed to stop container ${containerName}`, errorMessage(err));
    }
  }

  remove(containerKey: string): Promise<void> {
    return this.serialize(containerKey, () => this.removeInner(containerKey));
  }

  private async removeInner(containerKey: string): Promise<void> {
    await this.github?.retire(containerKey);
    const containerName = DockerContainerManager.containerName(containerKey);
    const snapshot = await this.inspectContainer(containerKey);
    if (snapshot) await this.removeInstance(snapshot.id, containerName);
    await this.bridges.remove(containerKey);
    this.state.delete(containerKey);
    this.overrideLimits.delete(containerKey);
  }

  async stopIdle(maxIdleMs: number): Promise<void> {
    const now = Date.now();
    const toStop: string[] = [];
    for (const [containerKey, containerState] of this.state) {
      if (this.retained.has(containerKey)) continue;
      if (containerState.running && now - containerState.lastUsed > maxIdleMs) {
        toStop.push(containerKey);
      }
    }
    await Promise.all(toStop.map((containerKey) => this.stop(containerKey)));
  }

  async reconcile(workspaceRoot: string): Promise<void> {
    this.bridges.bindWorkspace(workspaceRoot);
    await this.github?.reset();
    const names = await this.listContainerNamesByLabel();
    this.state.clear();

    const inspected = await Promise.all(names.map((name) => this.inspectContainerDetails(name)));
    const prefix = DockerContainerManager.containerName("");
    for (const details of inspected) {
      if (!details || workspaceOwnership(details.binds, workspaceRoot) !== "local") continue;
      const { containerName } = details;
      const containerKey = containerName.startsWith(prefix) && containerName.slice(prefix.length);
      if (!containerKey) {
        log.logWarning(`Skipping unmanaged-style container without container key`, containerName);
        continue;
      }
      if (!details.running && isSnapshotKey(containerKey)) {
        await this.remove(containerKey);
        continue;
      }
      this.state.set(containerKey, {
        running: details.running,
        lastUsed: details.startedAtMs ?? Date.now(),
      });
    }

    const installers = await sweepInstallers(this.run, this.bridges.workspaceOwner);
    if (installers) log.logInfo(`Removed ${installers} interrupted installer containers`);
    await this.bridges.reconcile((key) =>
      this.containerExists(DockerContainerManager.containerName(key)),
    );
    const running = Array.from(this.state.values()).filter((s) => s.running).length;
    const stopped = this.state.size - running;
    log.logInfo(
      `Reconciled ${this.state.size} managed containers (running=${running}, stopped=${stopped})`,
    );
  }

  private async runContainer(
    containerKey: string,
    containerName: string,
    mounts: ContainerMount[],
    options: ProvisionOptions,
  ): Promise<string> {
    const networkId = await this.bridges.ensure(containerKey);
    const networkName = DockerContainerManager.networkName(containerKey);
    log.logInfo(`Creating container ${containerName} from image ${this.image}`);
    const labels = oci.managedLabels(containerKey, this.bridges.workspaceOwner);
    if (options.conversationId)
      labels.push(`${CONVERSATION_ID_LABEL_KEY}=${options.conversationId}`);
    if (mounts.length > 0)
      labels.push(`${MOUNT_SIGNATURE_LABEL_KEY}=${this.mountSignature(mounts)}`);
    labels.push(
      `${NETWORK_LABEL_KEY}=${networkName}`,
      `${IMAGE_ID_LABEL_KEY}=${await this.pulledImageId()}`,
    );
    const launched = await this.run([
      ...oci.isolatedRun(containerName, networkId),
      "--env",
      `TZ=${this.timeZone}`,
      ...oci.labelArgs(labels),
      ...oci.resourceLimitArgs(this.effectiveLimits(containerKey)),
      ...oci.mountArgs([...mounts, helperMount]),
      this.image,
      "sleep",
      "infinity",
    ]);
    const id = launched.stdout.trim();
    if (!oci.isInstanceId(id)) throw Error("Invalid launched container ID");
    await this.assertMountsUsable(id, mounts);
    return id;
  }

  private async assertMountsUsable(containerName: string, mounts: ContainerMount[]): Promise<void> {
    for (const mount of mounts) {
      const access = mount.readOnly ? "read" : "write";
      try {
        await this.run(["exec", containerName, "test", mount.readOnly ? "-r" : "-w", mount.target]);
      } catch (cause) {
        await this.removeInstance(containerName, containerName, { access, target: mount.target });
        throw new Error(
          `The sandbox cannot ${access} ${mount.target} (${mount.source} on the host). ` +
            `Its container has no capabilities, so its root can use a directory only as the directory's owner. ` +
            `Run mikan as root, or use a rootless container engine such as Podman (CONTAINER_ENGINE=podman), ` +
            `which maps the user running mikan to the container's root.`,
          { cause },
        );
      }
    }
  }

  private effectiveLimits(containerKey: string): ResourceLimits | undefined {
    return this.overrideLimits.get(containerKey) ?? this.limits;
  }

  private async applyResourceLimits(containerKey: string): Promise<void> {
    const limitArgs = oci.resourceLimitArgs(this.effectiveLimits(containerKey));
    if (limitArgs.length === 0) return;
    const containerName = DockerContainerManager.containerName(containerKey);
    const snapshot = await this.inspectContainer(containerKey);
    if (!snapshot) return;
    const args = ["update", ...limitArgs, snapshot.id];
    try {
      await this.run(args);
    } catch (err) {
      log.logWarning(
        `Failed to apply resource limits to container ${containerName}`,
        errorMessage(err),
      );
      reportUserFacingError(err, {
        domain: "sandbox",
        surface: "sandbox_provision",
        operation: "apply_resource_limits",
        severity: "warning",
        context: {
          sandboxType: "oci",
          containerKey,
          containerName,
          limitArgCount: limitArgs.length,
          fatal: false,
        },
      });
    }
  }

  private async runtimeDrift(
    containerKey: string,
    snapshot: ContainerSnapshot,
    mounts: ContainerMount[],
  ): Promise<DriftReason | undefined> {
    const expected = this.bindSpecs([...mounts, helperMount]);
    const actual = this.bindSpecs(snapshot.binds);
    if (expected.length !== actual.length || expected.some((spec, i) => spec !== actual[i]))
      return "binds";
    if (mounts.length > 0 && snapshot.mountSignature !== this.mountSignature(mounts)) {
      return "mount-content";
    }
    if (snapshot.network !== DockerContainerManager.networkName(containerKey)) return "network";
    if (!snapshot.running && (await this.hasImageDrift(snapshot))) return "image";
    return undefined;
  }

  private bindSpecs(mounts: ContainerMount[]) {
    return mounts.map(oci.bindSpec).toSorted();
  }

  private mountSignature(mounts: ContainerMount[]): string {
    const payload = mounts
      .map((mount) => ({
        source: mount.source,
        target: mount.target,
        fingerprint: this.mountSourceFingerprint(mount.source),
      }))
      .toSorted((left, right) =>
        `${left.target}\0${left.source}`.localeCompare(`${right.target}\0${right.source}`),
      );
    return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  }

  private mountSourceFingerprint(source: string): string {
    try {
      const stat = statSync(source);
      if (stat.isFile()) {
        return createHash("sha256").update(readFileSync(source)).digest("hex");
      }
      return `${stat.isDirectory() ? "dir" : "other"}:${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    } catch {
      return "missing";
    }
  }

  private async hasImageDrift(snapshot: ContainerSnapshot): Promise<boolean> {
    const desired = await this.imageField("{{.Id}}");
    if (!desired) return false;
    return snapshot.imageId !== desired;
  }

  private async imageField(field: string, image = this.image) {
    try {
      const { stdout } = await this.run(["image", "inspect", "-f", field, image]);
      return this.normalizeDockerValue(stdout.trim());
    } catch {
      return undefined;
    }
  }

  private async probeWorkspace(id: string, dir: string) {
    const controller = new AbortController();
    const lease = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    try {
      const env = createContainerExecutionEnv({
        container: id,
        engine: this.engine,
        cwd: "/workspace",
        lease,
        ensureReady: async () => id,
      });
      let output = "";
      const result = await env.exec(
        ["sh", "-c", "printf ok > /workspace/check && cat /workspace/check"],
        {
          cwd: "/workspace",
          onOutput: (text) => {
            output = (output + text).slice(0, 3);
          },
        },
        withAbortSignal(lease, BACKGROUND_CONTEXT),
      );
      if (!result.ok) throw result.error;
      if (result.value.exitCode !== 0 || output !== "ok" || !lstatSync(join(dir, "check")).isFile())
        throw Error("Workspace bind failed");
    } finally {
      controller.abort();
    }
  }

  async checkWorkspace(root: string): Promise<void> {
    let dir: string | undefined;
    try {
      dir = mkdtempSync(join(root, ".mikan-check-"));
      const name = `mikan-probe-${randomUUID()}`;
      const { stdout } = await this.run([
        ...oci.isolatedRun(name, "none", basename(this.engine) === "nerdctl" ? [] : ["--rm"]),
        ...oci.mountArgs([{ source: dir, target: "/workspace" }, helperMount]),
        "--entrypoint",
        "sleep",
        this.image,
        "60",
      ]);
      const id = stdout.trim();
      const valid = oci.isInstanceId(id);
      try {
        if (!valid) throw Error("Invalid probe container ID");
        await this.probeWorkspace(id, dir);
      } finally {
        await this.run(["rm", "-f", valid ? id : name]).catch(() =>
          log.logWarning("Could not confirm startup probe removal", name),
        );
      }
    } catch (error) {
      throw Error(
        `${this.engine} failed the pi-env and workspace startup check (${root}). Verify the engine can mount ${helperMount.source} read-only and execute its Linux helper, write the workspace and run ${this.image}. On Linux, container root must map to mikan's UID (${process.getuid?.()}); use a rootless engine such as Podman.`,
        { cause: error },
      );
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
    log.logInfo("Workspace write/read check passed");
  }

  prepareImage(): Promise<void> {
    this.imagePull ??= this.pullImage();
    return this.imagePull;
  }

  private async pullImage(): Promise<void> {
    try {
      await this.run(["pull", this.image]);
      log.logInfo(`Sandbox image ${this.image} is current`);
    } catch (err) {
      log.logWarning(
        `Could not pull sandbox image ${this.image}; offices keep the local image if there is one`,
        errorMessage(err),
      );
    }
  }

  private async imageLeftBehind(snapshot: ContainerSnapshot): Promise<string | undefined> {
    const { image: reference, imageId } = snapshot;
    if (imageId && imageId === (await this.imageField("{{.Id}}"))) return undefined;
    if (reference !== this.image && isPublishedSandboxImage(reference)) return reference;
    if (imageId && (await this.imageField("{{len .RepoTags}}", imageId)) === "0") return imageId;
    return undefined;
  }

  private async removeImageIfUnused(image: string): Promise<void> {
    try {
      await this.run(["rmi", image]);
      log.logInfo(`Removed sandbox image ${image}, which no container uses`);
    } catch {
      return;
    }
  }

  private async pulledImageId(): Promise<string> {
    await this.imagePull;
    const local = await this.imageField("{{.Id}}");
    if (local) return local;
    await this.run(["pull", this.image]);
    const pulled = await this.imageField("{{.Id}}");
    if (!pulled) throw new Error(`Image ${this.image} has no ID after pulling it`);
    return pulled;
  }

  private async containerExists(containerName: string): Promise<boolean> {
    return (await this.listContainers(oci.nameFilter(containerName))).includes(containerName);
  }

  private async inspect(name: string, ...fields: string[]) {
    const { stdout } = await this.run(oci.inspectFields(name, ...fields));
    return stdout.trim();
  }

  private async inspectContainer(key: string): Promise<ContainerSnapshot | undefined> {
    const containerName = DockerContainerManager.containerName(key);
    if (!(await this.containerExists(containerName))) return undefined;
    const data = await this.inspect(
      containerName,
      "{{.Id}}",
      ...oci.ownershipFields,
      "{{.State.Running}}",
      "{{.Config.Image}}",
      oci.labelField(MOUNT_SIGNATURE_LABEL_KEY),
      oci.labelField(NETWORK_LABEL_KEY),
      oci.labelField(IMAGE_ID_LABEL_KEY),
      "{{.HostConfig.NetworkMode}}",
      "{{json .NetworkSettings.Networks}}",
      "{{json .Mounts}}",
    );
    const [
      id,
      managed,
      mode,
      vaultId,
      owner,
      running,
      image = "",
      mountSignature,
      network,
      imageId,
      networkMode,
      networkJson,
      ...mounts
    ] = data.split("\t");
    const binds = parseBindMounts(mounts.join("\t"), containerName);
    if (
      !oci.isInstanceId(id) ||
      !oci.managedBy(key, managed, mode, vaultId) ||
      owner !== this.bridges.workspaceOwner ||
      (this.bridges.workspaceRoot &&
        workspaceOwnership(binds, this.bridges.workspaceRoot) === "foreign")
    )
      throw Error(
        `Container ${containerName} (${id}) is not owned by this workspace. Leave it untouched; reconcile offline on the recorded engine before retrying.`,
      );
    const attachment = {
      key,
      containerName,
      running: running === "true",
      networkMode,
      networkJson,
    };
    await this.bridges.assertAttachment(attachment);
    return {
      id,
      running: attachment.running,
      image,
      mountSignature: this.normalizeDockerValue(mountSignature),
      network: this.normalizeDockerValue(network),
      imageId: this.normalizeDockerValue(imageId),
      binds,
    };
  }

  private async listContainerNamesByLabel(): Promise<string[]> {
    try {
      return await this.listContainers(oci.managedFilters(this.bridges.workspaceOwner));
    } catch (err) {
      log.logWarning("Failed to list labeled managed containers", errorMessage(err));
      return [];
    }
  }

  private async listContainers(filters: string[]) {
    const { stdout } = await this.run(["ps", "-a", ...filters, "--format", "{{.Names}}"]);
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }

  private async inspectContainerDetails(containerName: string) {
    try {
      const data = await this.inspect(
        containerName,
        "{{.State.Running}}",
        "{{.State.StartedAt}}",
        "{{json .Mounts}}",
      );
      const [runningRaw, startedAtRaw, mountsRaw] = data.split("\t");
      const running = runningRaw === "true";
      const startedAtMs = parseEngineTimestamp(this.normalizeDockerValue(startedAtRaw));
      return {
        containerName,
        running,
        startedAtMs,
        binds: parseBindMounts(mountsRaw ?? "", containerName),
      };
    } catch (err) {
      log.logWarning(
        `Failed to inspect container ${containerName} during reconcile`,
        errorMessage(err),
      );
      return undefined;
    }
  }

  private normalizeDockerValue(value?: string): string | undefined {
    if (!value || value === "<no value>") return undefined;
    return value.trim() || undefined;
  }

  private async removeInstance(
    id: string,
    name: string,
    cause?: "replacement" | { access: string; target: string },
  ) {
    const reason = cause === "replacement" ? " for replacement" : "";
    const message = `Failed to remove container ${name}${reason}`;
    try {
      await this.run(["kill", id]).catch(() => undefined);
      await this.run(["rm", "-f", id]);
      const detail =
        typeof cause === "object" ? `: it cannot ${cause.access} ${cause.target}` : reason;
      log.logInfo(`Container ${name} removed${detail}`);
      return;
    } catch (err) {
      log.logWarning(message, errorMessage(err));
    }
    if (typeof cause !== "object") throw new Error(message);
  }
}

function parseBindMounts(raw: string, containerName: string): ContainerMount[] {
  const payload = raw.trim();
  const parsed: unknown = JSON.parse(payload.length > 0 ? payload : "null");
  if (parsed === null) return [];
  if (!Array.isArray(parsed)) {
    throw new Error(`Unexpected mount payload for container "${containerName}"`);
  }
  return parsed.flatMap((entry: unknown) => {
    if (!isRecord(entry) || entry.Type !== "bind") return [];
    const { Source: source, Destination: target, RW: writable } = entry;
    if (typeof source !== "string" || typeof target !== "string") return [];
    return [{ source, target, readOnly: writable === false }];
  });
}

const ENGINE_LOCAL_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?) ([+-]\d{2})(\d{2})/;

function parseEngineTimestamp(value: string | undefined): number | undefined {
  if (!value || value.startsWith("0001-")) return undefined;
  const local = ENGINE_LOCAL_TIMESTAMP.exec(value);
  const iso = local ? `${local[1]}T${local[2]}${local[3]}:${local[4]}` : value;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function workspaceOwnership(binds: ContainerMount[], root: string) {
  const offices = binds.filter(
    (m) => !m.readOnly && (m.target === "/workspace" || m.target.startsWith("/workspace/")),
  );
  if (!offices.length) return "absent";
  return offices.every(({ source }) => {
    const path = relative(root, source);
    return (
      isAbsolute(source) &&
      path !== "" &&
      path !== ".." &&
      !path.startsWith("../") &&
      !isAbsolute(path)
    );
  })
    ? "local"
    : "foreign";
}
