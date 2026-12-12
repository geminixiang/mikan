import type { SandboxResourceController } from "./types.js";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { materializeWorkspace } from "../office/projection.js";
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
    private provisioner: Pick<DockerContainerManager, "provision" | "markUsed"> | undefined,
  ) {}
  private launch(context: Pick<LaunchActor, "projection" | "address">) {
    const handle = context.projection;
    if (!handle) throw new Error("Sandbox launch requires an admitted workspace projection");
    const read = () => materializeWorkspace(handle);
    const plan = read();
    const own = plan.mounts[0]!;
    const officeKey = posix.basename(own.target);
    const key =
      plan.readableConversationIds.length === 1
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
      await this.provisioner?.provision(key, {
        projection: handle,
        mounts: [...current.mounts],
        conversationId: context.address.conversationId,
      });
      read();
    };
    return { key, container, own, plan, ensureReady, read };
  }
  session(address: LaunchActor["address"], limits: SandboxResourceController) {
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
        active = this.open({ address, projection });
        return { projection: active.projection, pathContext: active.pathContext };
      },
      endRun: () => {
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
    const { key, container, own, plan, ensureReady, read } = this.launch(context);
    const pathContext = { runtimeWorkspaceRoot: posix.dirname(own.target) };
    const lease = new AbortController();
    const officeEnv = () => {
      read();
      return createContainerExecutionEnv({
        lease: lease.signal,
        container,
        cwd: own.target,
        env: undefined,
        ensureReady,
        markUsed: () => {
          read();
          this.provisioner?.markUsed(key);
        },
      });
    };
    const projection = {
      visibility: "private" as const,
      source: "unknown" as const,
      readableConversationIds: [...plan.readableConversationIds],
      promptSources: {
        globalKnowledgeReadOnly: true,
      },
    };
    return {
      pathContext,
      projection,
      env: officeEnv(),
      release: () => lease.abort(new Error("Sandbox lease released")),
      currentKey: () => {
        read();
        return key;
      },
    };
  }
  async prepare(context: Pick<LaunchActor, "projection" | "address">) {
    const launch = this.launch(context);
    if (launch.plan.readableConversationIds.length !== 1)
      throw new Error("A desktop cannot outlive a public snapshot lease");
    await launch.ensureReady();
    return launch.key;
  }
}
