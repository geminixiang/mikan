import { ComputerProvisioningFailure } from "./provisioning-failure.js";
import { logWarning } from "../log.js";
import type { SandboxResourceController } from "./types.js";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { hasSingleConversation, materializeWorkspace } from "../office/projection.js";
import { createContainerExecutionEnv } from "./container.js";
import { DockerContainerManager } from "./provisioner.js";

interface LaunchActor {
  address: { platform: string; conversationId: string };
  projection?: Parameters<typeof materializeWorkspace>[0];
  userId: string;
  trustModel?: string;
  personal?: unknown;
}
export class ActorExecutionResolver {
  constructor(
    private provisioner:
      | (Pick<DockerContainerManager, "provision" | "markUsed"> &
          Partial<Pick<DockerContainerManager, "engine">>)
      | undefined,
    private readonly recordReadiness?: (
      platform: string,
      conversation: string,
      purpose: "desktop" | "run",
      blocked: boolean,
    ) => void,
  ) {}
  private launch(context: Pick<LaunchActor, "projection" | "address">, purpose: "desktop" | "run") {
    const handle = context.projection;
    if (!handle) throw new Error("Sandbox launch requires an admitted workspace projection");
    const read = () => materializeWorkspace(handle);
    const plan = read();
    if (plan.computerId && purpose === "desktop") throw Error("Personal desktop not admitted");
    const own = plan.mounts[0]!;
    const officeKey = posix.basename(own.target);
    const key =
      purpose === "desktop" || hasSingleConversation(plan)
        ? officeKey
        : `${officeKey}-snapshot-${createHash("sha256").update(JSON.stringify(plan.mounts)).digest("hex").slice(0, 24)}`;
    if (
      plan.address.platform !== context.address.platform ||
      plan.address.conversationId !== context.address.conversationId
    )
      throw new Error("Foreign office projection");
    const container = DockerContainerManager.containerName(key);
    const ensureReady = async () => {
      const current = read();
      let id: string;
      try {
        if (!this.provisioner) throw Error("No sandbox provisioner");
        id = await this.provisioner.provision(key, {
          projection: current.computerId ? undefined : handle,
          mounts: [...(purpose === "desktop" ? current.officeMounts : current.mounts)],
          conversationId: current.computerId ? undefined : context.address.conversationId,
        });
      } catch (cause) {
        logWarning(
          `Computer provisioning blocked for ${officeKey} (${key}). Check the recorded engine, image and subnet capacity. For an ownership refusal, leave the resource untouched and reconcile the verified container and bridge IDs offline per the upgrade guide.`,
        );
        try {
          this.recordReadiness?.(plan.address.platform, plan.address.conversationId, purpose, true);
        } catch {
          logWarning(
            "Could not record the blocked computer for mikan doctor. Check state storage permissions and free disk space.",
          );
        }
        throw new ComputerProvisioningFailure({ cause });
      }
      read();
      this.recordReadiness?.(plan.address.platform, plan.address.conversationId, purpose, false);
      return id;
    };
    return { key, container, own, plan, ensureReady, read };
  }
  session(address: LaunchActor["address"], limits: SandboxResourceController) {
    let generation = 0;
    let active: ReturnType<ActorExecutionResolver["open"]> | undefined;
    const key = () => {
      if (!active) throw new Error("Sandbox is not active");
      return active.currentKey();
    };
    return {
      env: () => active?.env,
      resolveForRun: async (projection: LaunchActor["projection"]) => {
        active?.release();
        active = undefined;
        const current = ++generation;
        const next = this.open({ address, projection });
        try {
          await next.ready();
          if (current !== generation) throw Error("Sandbox lease released");
        } catch (err) {
          next.release();
          throw err;
        }
        active = next;
        return { projection: active.projection, pathContext: active.pathContext };
      },
      endRun: () => {
        generation++;
        active?.release();
        active = undefined;
      },
      resources: {
        getLimitStatus: () => limits.getLimitStatus(key()),
        setLimits: (value: Parameters<typeof limits.setLimits>[1]) =>
          limits.setLimits(key(), value),
      },
    };
  }
  async resolve(context: LaunchActor) {
    const { env, pathContext, projection, release } = this.open(context);
    return { env, pathContext, projection, release };
  }
  private open(context: Pick<LaunchActor, "address" | "projection">) {
    const { key, container, own, plan, ensureReady, read } = this.launch(context, "run");
    const pathContext = { runtimeWorkspaceRoot: posix.dirname(own.target) };
    const lease = new AbortController();
    let ready: Promise<string> | undefined;
    const provision = () =>
      (ready ??= ensureReady().catch((error) => {
        ready = undefined;
        throw error;
      }));
    const officeEnv = () => {
      read();
      return createContainerExecutionEnv({
        lease: lease.signal,
        engine: this.provisioner?.engine,
        container,
        cwd: own.target,
        env: undefined,
        ensureReady: provision,
        markUsed: () => {
          read();
          this.provisioner?.markUsed(key);
        },
      });
    };
    const projection = {
      personalWorkspace: plan.computerId ? own.target : undefined,
      visibility: "private" as const,
      source: "unknown" as const,
      readableConversationIds: [...plan.readableConversationIds],
      promptSources: {
        globalKnowledgeReadOnly: true,
        personalGitRestrictedBySnapshots: plan.kind === "direct" && !hasSingleConversation(plan),
      },
    };
    return {
      pathContext,
      projection,
      env: officeEnv(),
      ready: provision,
      release: () => lease.abort(new Error("Sandbox lease released")),
      currentKey: () => {
        read();
        return key;
      },
    };
  }
  async prepare(context: Pick<LaunchActor, "projection" | "address">) {
    const launch = this.launch(context, "desktop");
    await launch.ensureReady();
    return launch.key;
  }
}
