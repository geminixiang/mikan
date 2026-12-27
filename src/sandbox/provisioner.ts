import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import * as log from "../log.js";
import { isPublishedSandboxImage } from "./published-image.js";
import { reportUserFacingError } from "../observability/index.js";

const isolationArgs = [
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--pids-limit",
  "1024",
] as const;
const execFileAsync = promisify(execFile);

function isSnapshotKey(key: string) {
  return /-snapshot-[a-f0-9]{24}$/.test(key);
}
type ContainerStatus = "running" | "stopped";
type DriftReason = "binds" | "mount-content" | "network" | "image";

interface ContainerState {
  status: ContainerStatus;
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
import { SandboxBridges, managedLabel, imageLabel, keyLabel, workspaceLabel } from "./bridges.js";
import { containerEngine } from "./engine.js";
import { startInstaller, sweepInstallers } from "./installer.js";

export class DockerContainerManager {
  private readonly github?: GithubComputerProvisioning;
  private state = new Map<string, ContainerState>();
  private keyQueues = new Map<string, Promise<unknown>>();
  private readonly bridges: SandboxBridges;
  private static readonly MANAGED_LABEL = managedLabel;
  private static readonly IMAGE_MODE_LABEL = imageLabel;
  private static readonly VAULT_ID_LABEL_KEY = keyLabel;
  private static readonly CONVERSATION_ID_LABEL_KEY = "mikan.conversation-id";
  private static readonly MOUNT_SIGNATURE_LABEL_KEY = "mikan.mount-signature";
  private static readonly NETWORK_LABEL_KEY = "mikan.network";
  private static readonly IMAGE_ID_LABEL_KEY = "mikan.image-id";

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
      run: (args) => this.run(args),
      pool: options.networkPool,
      workspaceRoot: options.workspaceRoot,
    });
    this.limits = options.limits;
    this.github =
      options.githubEgress &&
      new GithubComputerProvisioning(
        options.githubEgress,
        async (key) =>
          (
            await this.run([
              "inspect",
              "-f",
              engineEgressFormat,
              DockerContainerManager.containerName(key),
            ])
          ).stdout.trim(),
        (args) => this.run(args),
      );
    this.execFileImpl = options.execFileImpl ?? execFileAsync;
    this.configuredEngine = options.engine;
    this.timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  get engine(): string {
    return this.configuredEngine ?? containerEngine();
  }

  private run(args: string[]): Promise<{ stdout: string }> {
    return this.execFileImpl(this.engine, args);
  }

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
          ...isolationArgs,
          ...this.resourceLimitArgs(this.limits),
          ...this.mountArgs([...plan.mounts]),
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
    try {
      const started = await startInstaller({
        ...options,
        run: (args) => this.run(args),
        engine: this.engine,
        image,
        token,
        network,
        owner: this.bridges.workspaceOwner,
        isolation: [...isolationArgs, ...this.resourceLimitArgs(this.limits)],
      });
      return {
        ...started,
        remove: async () => {
          await started.remove();
          await this.bridges.remove(key);
        },
      };
    } catch (error) {
      await this.bridges.remove(key).catch(() => undefined);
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
    let created: string | undefined;

    const drift = snapshot ? await this.runtimeDrift(containerKey, snapshot, mounts) : undefined;
    if (drift && this.retained.has(containerKey))
      throw Error("Conversation computer in use; cannot change mounts");
    try {
      if (snapshot && drift) {
        await this.github?.retire(containerKey);
        log.logInfo(`Container ${containerName} is out of date (${drift}); replacing container`);
        const leftBehind = await this.imageLeftBehind(snapshot);
        created = await this.replaceContainer(containerKey, snapshot.id, mounts, options);
        log.logInfo(`Container ${containerName} replaced from image ${this.image}`);
        if (leftBehind) await this.removeImageIfUnused(leftBehind);
      } else if (snapshot && !snapshot.running) {
        await this.run(["start", snapshot.id]);
        const resumed = await this.inspectContainer(containerKey);
        if (!resumed?.running || resumed.id !== snapshot.id)
          throw Error(`Sandbox container ${containerName} changed or stopped during restart`);
        await this.assertMountsUsable(snapshot.id, mounts);
        log.logInfo(`Container ${containerName} started`);
      } else if (!snapshot) {
        await this.github?.retire(containerKey);
        created = await this.runContainer(containerKey, containerName, mounts, options);
        log.logInfo(`Container ${containerName} created`);
      }
    } catch (err) {
      await this.github?.retire(containerKey);
      this.state.delete(containerKey);
      if (!(await this.containerExists(containerName))) await this.bridges.remove(containerKey);
      throw err;
    }

    this.setState(containerKey, "running");
    await this.applyResourceLimits(containerKey);
    const id = created ?? snapshot?.id;
    if (!id || !/^[a-f0-9]{64}$/.test(id)) throw Error("Missing provisioned container ID");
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

  githubEnv(containerKey: string): Promise<Record<string, string> | undefined> {
    return this.github?.guestEnv(containerKey) ?? Promise.resolve(undefined);
  }

  async setLimits(containerKey: string, limits: ResourceLimits): Promise<SandboxLimitStatus> {
    this.overrideLimits.set(containerKey, { ...this.limits, ...limits });
    const state = this.state.get(containerKey);
    if (state?.status === "running") {
      await this.applyResourceLimits(containerKey);
    }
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
    return this.state.get(containerKey)?.status === "running";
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
      this.setState(containerKey, "stopped");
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
    const removed =
      !snapshot ||
      (await this.forceRemoveContainer(
        snapshot.id,
        `Container ${containerName} removed`,
        `Failed to remove container ${containerName}`,
      ));
    if (!removed) {
      throw new Error(`Failed to remove container ${containerName}`);
    }

    await this.bridges.remove(containerKey);
    this.state.delete(containerKey);
    this.overrideLimits.delete(containerKey);
  }

  async stopIdle(maxIdleMs: number): Promise<void> {
    const now = Date.now();
    const toStop: string[] = [];
    for (const [containerKey, containerState] of this.state) {
      if (this.retained.has(containerKey)) continue;
      if (containerState.status === "running" && now - containerState.lastUsed > maxIdleMs) {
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

    const inspected = await Promise.all(
      names.map(async (containerName) => ({
        containerName,
        details: await this.inspectContainerDetails(containerName),
      })),
    );

    for (const { containerName, details } of inspected) {
      if (!details || workspaceOwnership(details.binds, workspaceRoot) !== "local") continue;
      const containerKey = this.containerKeyFromContainerName(containerName);
      if (!containerKey) {
        log.logWarning(`Skipping unmanaged-style container without container key`, containerName);
        continue;
      }
      const status: ContainerStatus = details.running ? "running" : "stopped";
      if (!details.running && isSnapshotKey(containerKey)) {
        await this.remove(containerKey);
        continue;
      }
      const lastUsed = details.startedAtMs ?? Date.now();
      this.state.set(containerKey, { status, lastUsed });
    }

    const installers = await sweepInstallers((args) => this.run(args), this.bridges.workspaceOwner);
    if (installers) log.logInfo(`Removed ${installers} interrupted installer containers`);
    await this.bridges.reconcile((key) =>
      this.containerExists(DockerContainerManager.containerName(key)),
    );
    const running = Array.from(this.state.values()).filter((s) => s.status === "running").length;
    const stopped = this.state.size - running;
    log.logInfo(
      `Reconciled ${this.state.size} managed containers (running=${running}, stopped=${stopped})`,
    );
  }

  private setState(containerKey: string, status: ContainerStatus): void {
    this.state.set(containerKey, { status, lastUsed: Date.now() });
  }

  private mountArgs(mounts: ContainerMount[]): string[] {
    return mounts.flatMap((mount) => ["-v", this.toBindSpec(mount)]);
  }

  private toBindSpec(mount: ContainerMount): string {
    return `${mount.source}:${mount.target}${mount.readOnly ? ":ro" : ""}`;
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
    const labels = [
      "--label",
      DockerContainerManager.MANAGED_LABEL,
      "--label",
      DockerContainerManager.IMAGE_MODE_LABEL,
      "--label",
      `${DockerContainerManager.VAULT_ID_LABEL_KEY}=${containerKey}`,
      "--label",
      `${workspaceLabel}=${this.bridges.workspaceOwner}`,
    ];
    if (options.conversationId) {
      labels.push(
        "--label",
        `${DockerContainerManager.CONVERSATION_ID_LABEL_KEY}=${options.conversationId}`,
      );
    }
    if (mounts.length > 0) {
      labels.push(
        "--label",
        `${DockerContainerManager.MOUNT_SIGNATURE_LABEL_KEY}=${this.mountSignature(mounts)}`,
      );
    }
    labels.push("--label", `${DockerContainerManager.NETWORK_LABEL_KEY}=${networkName}`);
    labels.push(
      "--label",
      `${DockerContainerManager.IMAGE_ID_LABEL_KEY}=${await this.pulledImageId()}`,
    );
    const launched = await this.run([
      "run",
      "-d",
      "--name",
      containerName,
      "--network",
      networkId,
      ...isolationArgs,
      "--env",
      `TZ=${this.timeZone}`,
      ...labels,
      ...this.resourceLimitArgs(this.effectiveLimits(containerKey)),
      ...this.mountArgs([...mounts, helperMount]),
      this.image,
      "sleep",
      "infinity",
    ]);
    if (!/^[a-f0-9]{64}$/.test(launched.stdout.trim()))
      throw Error("Invalid launched container ID");
    await this.assertMountsUsable(launched.stdout.trim(), mounts);
    return launched.stdout.trim();
  }

  private async assertMountsUsable(containerName: string, mounts: ContainerMount[]): Promise<void> {
    for (const mount of mounts) {
      const access = mount.readOnly ? "read" : "write";
      try {
        await this.run(["exec", containerName, "test", mount.readOnly ? "-r" : "-w", mount.target]);
      } catch (cause) {
        await this.forceRemoveContainer(
          containerName,
          `Container ${containerName} removed: it cannot ${access} ${mount.target}`,
          `Failed to remove container ${containerName}`,
        );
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

  private resourceLimitArgs(limits: ResourceLimits | undefined): string[] {
    const args: string[] = [];
    if (limits?.cpus) args.push(...cpuQuotaArgs(limits.cpus));
    if (limits?.memory) {
      args.push("--memory", limits.memory);
      args.push("--memory-swap", limits.memory);
    }
    return args;
  }

  private async applyResourceLimits(containerKey: string): Promise<void> {
    const limitArgs = this.resourceLimitArgs(this.effectiveLimits(containerKey));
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
    return mounts.map((mount) => this.toBindSpec(mount)).toSorted();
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
    const desired = await this.localImageId();
    if (!desired) return false;
    return snapshot.imageId !== desired;
  }

  private async localImageId(): Promise<string | undefined> {
    try {
      const { stdout } = await this.run(["image", "inspect", "-f", "{{.Id}}", this.image]);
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
        "run",
        ...(basename(this.engine) === "nerdctl" ? [] : ["--rm"]),
        "-d",
        "--name",
        name,
        "--network",
        "none",
        ...isolationArgs,
        ...this.mountArgs([{ source: dir, target: "/workspace" }, helperMount]),
        "--entrypoint",
        "sleep",
        this.image,
        "60",
      ]);
      const id = stdout.trim();
      const valid = /^[a-f0-9]{64}$/.test(id);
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
    if (imageId && imageId === (await this.localImageId())) return undefined;
    if (reference !== this.image && isPublishedSandboxImage(reference)) return reference;
    if (imageId && (await this.isUnnamedImage(imageId))) return imageId;
    return undefined;
  }

  private async isUnnamedImage(imageId: string): Promise<boolean> {
    try {
      const { stdout } = await this.run(["image", "inspect", "-f", "{{len .RepoTags}}", imageId]);
      return stdout.trim() === "0";
    } catch {
      return false;
    }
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
    const local = await this.localImageId();
    if (local) return local;
    await this.run(["pull", this.image]);
    const pulled = await this.localImageId();
    if (!pulled) throw new Error(`Image ${this.image} has no ID after pulling it`);
    return pulled;
  }

  private async replaceContainer(
    containerKey: string,
    id: string,
    mounts: ContainerMount[],
    options: ProvisionOptions,
  ): Promise<string> {
    const containerName = DockerContainerManager.containerName(containerKey);
    const removed = await this.forceRemoveContainer(
      id,
      `Container ${containerName} removed for replacement`,
      `Failed to remove container ${containerName} for replacement`,
    );
    if (!removed) throw new Error(`Failed to remove container ${containerName} for replacement`);
    return this.runContainer(containerKey, containerName, mounts, options);
  }

  private async containerExists(containerName: string): Promise<boolean> {
    const { stdout } = await this.run([
      "ps",
      "-a",
      "--filter",
      `name=^${containerName}$`,
      "--format",
      "{{.Names}}",
    ]);
    return this.parseNameLines(stdout).includes(containerName);
  }

  private async inspectContainer(key: string): Promise<ContainerSnapshot | undefined> {
    const containerName = DockerContainerManager.containerName(key);
    if (!(await this.containerExists(containerName))) return undefined;
    const { stdout } = await this.run([
      "inspect",
      "-f",
      [
        "{{.Id}}",
        labelField("mikan.managed"),
        labelField("mikan.sandbox"),
        labelField(keyLabel),
        labelField(workspaceLabel),
        "{{.State.Running}}",
        "{{.Config.Image}}",
        labelField(DockerContainerManager.MOUNT_SIGNATURE_LABEL_KEY),
        labelField(DockerContainerManager.NETWORK_LABEL_KEY),
        labelField(DockerContainerManager.IMAGE_ID_LABEL_KEY),
        "{{.HostConfig.NetworkMode}}",
        "{{json .NetworkSettings.Networks}}",
        "{{json .Mounts}}",
      ].join("\t"),
      containerName,
    ]);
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
    ] = stdout.trim().split("\t");
    const binds = parseBindMounts(mounts.join("\t"), containerName);
    if (
      !id ||
      !/^[a-f0-9]{64}$/.test(id) ||
      managed !== "true" ||
      mode !== "image" ||
      vaultId !== key ||
      owner !== this.bridges.workspaceOwner ||
      (this.bridges.workspaceRoot &&
        workspaceOwnership(binds, this.bridges.workspaceRoot) === "foreign")
    )
      throw Error(
        `Container ${containerName} (${id}) is not owned by this workspace. Leave it untouched; reconcile offline on the recorded engine before retrying.`,
      );
    const bridge = await this.bridges.find(key);
    if (!bridge)
      throw Error(`Missing bridge for ${containerName}; reconcile offline on the recorded engine.`);
    if (running === "true") {
      const networks: unknown = JSON.parse(networkJson || "null");
      const expected = bridge.native ? "unknown-eth0" : DockerContainerManager.networkName(key);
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
    return {
      id,
      running: running === "true",
      image,
      mountSignature: this.normalizeDockerValue(mountSignature),
      network: this.normalizeDockerValue(network),
      imageId: this.normalizeDockerValue(imageId),
      binds,
    };
  }

  private async listContainerNamesByLabel(): Promise<string[]> {
    try {
      const { stdout } = await this.run([
        "ps",
        "-a",
        "--filter",
        `label=${DockerContainerManager.MANAGED_LABEL}`,
        "--filter",
        `label=${DockerContainerManager.IMAGE_MODE_LABEL}`,
        "--filter",
        `label=${workspaceLabel}=${this.bridges.workspaceOwner}`,
        "--format",
        "{{.Names}}",
      ]);
      return this.parseNameLines(stdout);
    } catch (err) {
      log.logWarning("Failed to list labeled managed containers", errorMessage(err));
      return [];
    }
  }

  private parseNameLines(stdout: string): string[] {
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  private async inspectContainerDetails(
    containerName: string,
  ): Promise<{ running: boolean; startedAtMs?: number; binds: ContainerMount[] } | undefined> {
    try {
      const { stdout } = await this.run([
        "inspect",
        "-f",
        `{{.State.Running}}\t{{.State.StartedAt}}\t{{json .Mounts}}`,
        containerName,
      ]);
      const [runningRaw, startedAtRaw, mountsRaw] = stdout.trim().split("\t");
      const running = runningRaw === "true";
      const startedAtMs = parseEngineTimestamp(this.normalizeDockerValue(startedAtRaw));
      return { running, startedAtMs, binds: parseBindMounts(mountsRaw ?? "", containerName) };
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
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private containerKeyFromContainerName(containerName: string): string | undefined {
    const prefix = DockerContainerManager.containerName("");
    if (!containerName.startsWith(prefix)) return undefined;
    const containerKey = containerName.slice(prefix.length);
    return containerKey.length > 0 ? containerKey : undefined;
  }

  private async forceRemoveContainer(
    containerName: string,
    successLog: string,
    failureLog: string,
  ): Promise<boolean> {
    try {
      await this.run(["kill", containerName]).catch(() => undefined);
      await this.run(["rm", "-f", containerName]);
      log.logInfo(successLog);
      return true;
    } catch (err) {
      log.logWarning(failureLog, errorMessage(err));
      return false;
    }
  }
}

function labelField(key: string): string {
  return `{{index .Config.Labels "${key}"}}`;
}

const CPU_PERIOD_MICROSECONDS = 100_000;

function cpuQuotaArgs(cpus: string): string[] {
  const quota = Math.round(Number(cpus) * CPU_PERIOD_MICROSECONDS);
  if (!Number.isFinite(quota) || quota <= 0) throw new Error(`Invalid CPU limit: ${cpus}`);
  return ["--cpu-period", String(CPU_PERIOD_MICROSECONDS), "--cpu-quota", String(quota)];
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
