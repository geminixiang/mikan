import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import { loadGlobalSettings } from "../settings/index.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import type { ActorContext, ExecutionPlan } from "../types.js";
import { createContainerExecutionEnv } from "../sandbox/container.js";
import { getSandboxPathContext } from "../sandbox/registry.js";
import { reportUserFacingError } from "../observability/index.js";
import { atomicWritePrivateFile } from "../file-guards.js";
import { allowsAmbientDefaultSharedVault, sharedVaultKey } from "../vault/index.js";
import { selectRunCredentials } from "../vault/credentials.js";
import type { VaultManager } from "../vault/types.js";
import { createOfficeAddress, officeKey } from "../office/index.js";
import { resolveWorkspaceProjection } from "../office/projection.js";
import type { WorkspaceProjection, Workspace } from "../office/types.js";

export const RUN_CREDENTIALS_DIR = "run-credentials";
const RUN_CREDENTIALS_TARGET = "/run/mikan/credentials";

export class ActorExecutionResolver {
  constructor(
    private vaultManager: Pick<VaultManager, "resolve" | "readFile">,
    private provisioner: Pick<DockerContainerManager, "provision" | "markUsed"> | undefined,
    private workspace: Workspace,
  ) {}

  async resolve(context: ActorContext) {
    const { plan, projection } = this.resolvePlan(context);
    const credentials = selectRunCredentials({
      vault: this.vaultManager,
      sharedKey: this.sharedProfileKey(context),
      sender: this.senderVault(context),
    });
    const runId = randomUUID();
    const runDir = join(this.runCredentialsRoot(context), runId);
    for (const file of credentials.files) {
      const path = join(file.familyId, file.relativePath);
      mkdirSync(dirname(join(runDir, path)), { recursive: true, mode: 0o700 });
      atomicWritePrivateFile(join(runDir, path), file.content);
      for (const key of file.envKeys) {
        credentials.env[key] = posix.join(RUN_CREDENTIALS_TARGET, runId, path);
      }
    }
    const pathContext = getSandboxPathContext(this.workspace.root);
    const env = createContainerExecutionEnv({
      container: plan.container,
      cwd: posix.join(pathContext.runtimeWorkspaceRoot, officeKey(context.address)),
      env: Object.keys(credentials.env).length > 0 ? credentials.env : undefined,
      ensureReady: this.buildEnsureReadyCallback(plan, context.address.conversationId),
      markUsed: () => this.provisioner?.markUsed(plan.resourceKey),
    });
    const release = () => rmSync(runDir, { recursive: true, force: true });
    return { env, pathContext, projection, credentialSources: credentials.sources, release };
  }

  async prepare(context: ActorContext): Promise<string> {
    const { plan } = this.resolvePlan(context);
    await this.buildEnsureReadyCallback(plan, context.address.conversationId)();
    return plan.resourceKey;
  }

  private resolvePlan(context: ActorContext): {
    plan: ExecutionPlan;
    projection: WorkspaceProjection;
  } {
    const resourceKey = officeKey(context.address);
    const projection = resolveWorkspaceProjection(this.workspace.office(context.address));
    const runCredentials = this.runCredentialsRoot(context);
    mkdirSync(runCredentials, { recursive: true, mode: 0o700 });
    return {
      plan: {
        credentialKey: resourceKey,
        resourceKey,
        container: DockerContainerManager.containerName(resourceKey),
        mounts: [
          ...projection.mounts,
          { source: runCredentials, target: RUN_CREDENTIALS_TARGET, readOnly: true },
        ],
      },
      projection,
    };
  }

  private runCredentialsRoot(context: ActorContext): string {
    return join(this.workspace.stateDir, RUN_CREDENTIALS_DIR, officeKey(context.address));
  }

  private senderVault(context: ActorContext) {
    if (!context.senderDirectConversationId) return undefined;
    const address = createOfficeAddress(
      context.address.platform,
      context.senderDirectConversationId,
    );
    return { vaultKey: officeKey(address), owner: `${context.address.platform}/${context.userId}` };
  }

  private sharedProfileKey(context: ActorContext): string | undefined {
    if (!allowsAmbientDefaultSharedVault(context.trustModel)) return undefined;
    try {
      const profile = loadGlobalSettings(this.workspace.stateDir).sandbox?.defaultSharedVault;
      return profile ? sharedVaultKey(profile) : undefined;
    } catch {
      return undefined;
    }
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
