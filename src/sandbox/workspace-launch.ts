import { createHash } from "node:crypto";
import { posix, join } from "node:path";
import { materializeWorkspace } from "../office/scope.js";
import { createContainerExecutionEnv } from "./container.js";
import { DockerContainerManager } from "./provisioner.js";
import { getSandboxPathContext } from "./registry.js";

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
    private workspace: { root: string },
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
        mounts: [...current.mounts],
        conversationId: context.address.conversationId,
      });
      read();
    };
    return { key, container, own, plan, ensureReady, read };
  }
  async resolve(context: LaunchActor) {
    const { key, container, own, plan, ensureReady, read } = this.launch(context);
    const pathContext = getSandboxPathContext(this.workspace.root);
    const officeEnv = () => {
      read();
      return createContainerExecutionEnv({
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
      mounts: [...plan.mounts],
      readableConversationIds: [...plan.readableConversationIds],
      promptSources: {
        conversationMemoryPath: join(own.source, "MEMORY.md"),
        conversationSkillsDir: join(own.source, "skills"),
        globalMemoryPath: plan.mounts[1]!.source,
        globalSkillsDir: plan.mounts[2]!.source,
        globalKnowledgeReadOnly: true,
      },
    };
    return { pathContext, projection, env: officeEnv(), jobEnv: officeEnv, release: () => {} };
  }
  async prepare(context: Pick<LaunchActor, "projection" | "address">) {
    const launch = this.launch(context);
    if (launch.plan.readableConversationIds.length !== 1)
      throw new Error("A desktop cannot outlive a public snapshot lease");
    await launch.ensureReady();
    return launch.key;
  }
}
