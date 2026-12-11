import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import { DockerContainerManager } from "../sandbox/provisioner.js";
import type { ActorContext } from "../runtime/types.js";
import type { ExecutionPlan } from "../sandbox/types.js";
import { createContainerExecutionEnv } from "../sandbox/container.js";
import { getSandboxPathContext } from "../sandbox/registry.js";
import { reportUserFacingError } from "../observability/index.js";
import { atomicWritePrivateFile } from "../file-guards.js";
import { selectRunCredentials } from "../vault/credentials.js";
import type { VaultManager } from "../vault/types.js";
import { createOfficeAddress, officeKey } from "../office/index.js";
import { resolveWorkspaceProjection } from "../office/projection.js";
import type { WorkspaceProjection, Workspace } from "../office/types.js";

export const RUN_CREDENTIALS_DIR = "run-credentials";
const RUN_CREDENTIALS_TARGET = "/run/mikan/credentials";

type RunCredentials = ReturnType<typeof selectRunCredentials>;

function personalContainerKey(office: string, owner: string): string {
  return `${office}-${createHash("sha256").update(owner).digest("hex").slice(0, 12)}`;
}

function stageFiles(target: string, dir: string, files: RunCredentials["files"]) {
  const env: Record<string, string> = {};
  for (const file of files) {
    const path = join(target, file.familyId, file.relativePath);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    atomicWritePrivateFile(path, file.content);
    const guest = posix.join(RUN_CREDENTIALS_TARGET, dir, file.familyId, file.relativePath);
    for (const key of file.envKeys) env[key] = guest;
  }
  return env;
}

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
    private vaultManager: Pick<VaultManager, "resolve" | "readFile">,
    private provisioner: Pick<DockerContainerManager, "provision" | "markUsed"> | undefined,
    private workspace: Workspace,
  ) {}

  async resolve(context: ActorContext) {
    const office = officeKey(context.address);
    const projection = resolveWorkspaceProjection(this.workspace.office(context.address));
    const sender = this.senderVault(context);
    const run = selectRunCredentials({ vault: this.vaultManager, sender });
    const pathContext = getSandboxPathContext(this.workspace.root);
    const executionEnv = (plan: ExecutionPlan, env: Record<string, string> | undefined) =>
      createContainerExecutionEnv({
        container: plan.container,
        cwd: posix.join(pathContext.runtimeWorkspaceRoot, office),
        env,
        ensureReady: this.buildEnsureReadyCallback(plan, context.address.conversationId),
        markUsed: () => this.provisioner?.markUsed(plan.resourceKey),
      });
    const officeEnv = () => executionEnv(this.plan(office, projection), undefined);
    const decision = { pathContext, projection, selectedCredentials: run.selected };
    if (!sender || run.selected.length === 0) {
      return { ...decision, env: officeEnv(), jobEnv: officeEnv, release: () => {} };
    }
    const containerKey = personalContainerKey(office, sender.owner);
    const credentials = join(this.workspace.stateDir, RUN_CREDENTIALS_DIR, containerKey);
    const dir = randomUUID();
    const release = () => rmSync(join(credentials, dir), { recursive: true, force: true });
    try {
      const plan = this.plan(containerKey, projection, credentials);
      const env = { ...run.env, ...stageFiles(join(credentials, dir), dir, run.files) };
      return { ...decision, env: executionEnv(plan, env), jobEnv: officeEnv, release };
    } catch (error) {
      release();
      throw error;
    }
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

  private plan(
    containerKey: string,
    projection: WorkspaceProjection,
    credentials?: string,
  ): ExecutionPlan {
    if (credentials) mkdirSync(credentials, { recursive: true, mode: 0o700 });
    return {
      credentialKey: containerKey,
      resourceKey: containerKey,
      container: DockerContainerManager.containerName(containerKey),
      mounts: [
        ...projection.mounts,
        ...(credentials
          ? [{ source: credentials, target: RUN_CREDENTIALS_TARGET, readOnly: true }]
          : []),
      ],
    };
  }

  private senderVault(context: ActorContext) {
    if (!context.senderDirectConversationId) return undefined;
    const address = createOfficeAddress(
      context.address.platform,
      context.senderDirectConversationId,
    );
    return { vaultKey: officeKey(address), owner: `${context.address.platform}/${context.userId}` };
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
