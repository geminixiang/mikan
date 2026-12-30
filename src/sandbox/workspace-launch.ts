import { ComputerProvisioningFailure } from "./provisioning-failure.js";
import { logWarning } from "../log.js";
import type { SandboxResourceController } from "./types.js";
import { materializeWorkspace } from "../office/projection.js";
import { createContainerExecutionEnv } from "./container.js";
import { DockerContainerManager } from "./provisioner.js";

interface LaunchTarget {
  address: { platform: string; conversationId: string };
  projection?: Parameters<typeof materializeWorkspace>[0];
}
interface LaunchActor extends LaunchTarget {
  userId: string;
  trustModel?: string;
  personal?: unknown;
}
export class ActorExecutionResolver {
  constructor(
    private provisioner:
      | (Pick<DockerContainerManager, "provision" | "markUsed"> &
          Partial<Pick<DockerContainerManager, "engine" | "retain" | "bindGithubEnv" | "garEnv">>)
      | undefined,
    private readonly recordReadiness?: (
      platform: string,
      conversation: string,
      purpose: "desktop" | "run",
      blocked: boolean,
    ) => void,
  ) {}
  private launch(context: LaunchTarget, purpose: "desktop" | "run") {
    const handle = context.projection;
    if (!handle) throw new Error("Sandbox launch requires an admitted workspace projection");
    const read = () => materializeWorkspace(handle);
    const plan = read();
    const key = plan.key;
    if (
      plan.address.platform !== context.address.platform ||
      plan.address.conversationId !== context.address.conversationId
    )
      throw new Error("Foreign office projection");
    const container = DockerContainerManager.containerName(key);
    const readiness = (blocked: boolean) =>
      this.recordReadiness?.(plan.address.platform, plan.address.conversationId, purpose, blocked);
    const ensureReady = async () => {
      const current = read();
      let id: string;
      try {
        if (!this.provisioner) throw Error("No sandbox provisioner");
        id = await this.provisioner.provision(key, {
          projection: handle,
          mounts: [...current.mounts],
          conversationId: context.address.conversationId,
        });
      } catch (cause) {
        logWarning(
          `Computer provisioning blocked for ${key}. Check the recorded engine, image and subnet capacity. For an ownership refusal, leave the resource untouched and reconcile the verified container and bridge IDs offline per the upgrade guide.`,
        );
        try {
          readiness(true);
        } catch {
          logWarning(
            "Could not record the blocked computer for mikan doctor. Check state storage permissions and free disk space.",
          );
        }
        throw new ComputerProvisioningFailure({ cause });
      }
      read();
      readiness(false);
      return id;
    };
    return { key, container, plan, ensureReady, read };
  }
  session(address: LaunchActor["address"], limits: SandboxResourceController) {
    let generation = 0;
    let active: ReturnType<ActorExecutionResolver["open"]> | undefined;
    const release = () => {
      active?.release();
      active = undefined;
    };
    const key = () => {
      if (!active) throw new Error("Sandbox is not active");
      return active.currentKey();
    };
    return {
      env: () => active?.env,
      resolveForRun: async (projection: LaunchActor["projection"]) => {
        release();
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
        release();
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
  private open(context: LaunchTarget) {
    const { key, container, plan, ensureReady, read } = this.launch(context, "run");
    const lease = new AbortController();
    let ready: Promise<string> | undefined;
    let guestEnv: ReturnType<DockerContainerManager["bindGithubEnv"]>;
    const provision = () =>
      (ready ??= ensureReady()
        .then((id) => {
          lease.signal.throwIfAborted();
          guestEnv = this.provisioner?.bindGithubEnv?.(key);
          const release = this.provisioner?.retain?.(key);
          if (release) lease.signal.addEventListener("abort", release, { once: true });
          return id;
        })
        .catch((error) => {
          ready = undefined;
          throw error;
        }));
    const projection = { readableConversationIds: [...plan.readableConversationIds] };
    read();
    const env = createContainerExecutionEnv({
      lease: lease.signal,
      engine: this.provisioner?.engine,
      container,
      cwd: plan.roots.runtimeWorkspaceRoot,
      guestEnv: async () => {
        const github = await guestEnv?.();
        const gar = this.provisioner?.garEnv?.(key);
        return gar ? { ...github, ...gar } : github;
      },
      ensureReady: provision,
      markUsed: () => {
        read();
        this.provisioner?.markUsed(key);
      },
    });
    return {
      pathContext: plan.roots,
      projection,
      env,
      ready: provision,
      release: () => lease.abort(new Error("Sandbox lease released")),
      currentKey: () => {
        read();
        return key;
      },
    };
  }
  async prepare(context: LaunchTarget) {
    const launch = this.launch(context, "desktop");
    await launch.ensureReady();
    return launch.key;
  }
}
