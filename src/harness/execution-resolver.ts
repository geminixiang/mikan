import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, posix } from "node:path";

import { DockerContainerManager } from "../sandbox/provisioner.js";
import type { ActorContext } from "../runtime/types.js";
import type { ExecutionPlan } from "../sandbox/types.js";
import { createContainerExecutionEnv } from "../sandbox/container.js";
import { getSandboxPathContext } from "../sandbox/registry.js";
import { reportUserFacingError } from "../observability/index.js";
import { officeKey } from "../office/index.js";
import { resolveWorkspaceProjection } from "../office/projection.js";
import type { WorkspaceProjection, Workspace } from "../office/types.js";

const RUN_CREDENTIALS_DIR = "run-credentials";

export function scrubRunCredentials(stateDir: string): void {
  const root = join(stateDir, RUN_CREDENTIALS_DIR);
  if (!existsSync(root)) return;
  for (const container of readdirSync(root, { withFileTypes: true })) {
    if (!container.isDirectory()) continue;
    for (const entry of readdirSync(join(root, container.name))) {
      rmSync(join(root, container.name, entry), { recursive: true, force: true });
    }
  }
}

export class ActorExecutionResolver {
  constructor(
    private provisioner: Pick<DockerContainerManager, "provision" | "markUsed"> | undefined,
    private workspace: Workspace,
  ) {}

  async resolve(context: ActorContext) {
    const office = officeKey(context.address);
    const projection = resolveWorkspaceProjection(this.workspace.office(context.address));
    const pathContext = getSandboxPathContext(this.workspace.root);
    const plan = this.plan(office, projection);
    const officeEnv = () =>
      createContainerExecutionEnv({
        container: plan.container,
        cwd: posix.join(pathContext.runtimeWorkspaceRoot, office),
        env: undefined,
        ensureReady: this.buildEnsureReadyCallback(plan, context.address.conversationId),
        markUsed: () => this.provisioner?.markUsed(plan.resourceKey),
      });
    return { pathContext, projection, env: officeEnv(), jobEnv: officeEnv, release: () => {} };
  }

  async prepare(context: ActorContext): Promise<string> {
    const office = officeKey(context.address);
    const plan = this.plan(
      office,
      resolveWorkspaceProjection(this.workspace.office(context.address)),
    );
    await this.buildEnsureReadyCallback(plan, context.address.conversationId)();
    return plan.resourceKey;
  }

  private plan(containerKey: string, projection: WorkspaceProjection): ExecutionPlan {
    return {
      credentialKey: containerKey,
      resourceKey: containerKey,
      container: DockerContainerManager.containerName(containerKey),
      mounts: [...projection.mounts],
    };
  }

  private buildEnsureReadyCallback(
    plan: ExecutionPlan,
    conversationId: string,
  ): () => Promise<void> {
    return async () => {
      try {
        await this.provisioner?.provision(plan.resourceKey, {
          mounts: plan.mounts,
          conversationId,
        });
      } catch (err) {
        reportUserFacingError(err, {
          domain: "sandbox",
          surface: "sandbox_provision",
          operation: "ensure_image_container_ready",
          severity: "error",
          context: {
            sandboxType: "oci",
            conversationId,
            credentialKey: plan.credentialKey,
            resourceKey: plan.resourceKey,
            expectedContainer: plan.container,
            hasVault: plan.mounts.length > 0,
          },
        });
        throw err;
      }
    };
  }
}
