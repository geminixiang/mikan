import { posix } from "node:path";

import { loadGlobalSettings } from "../settings/index.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import type { ContainerMount, ActorContext, ExecutionPlan } from "../types.js";
import { createContainerExecutionEnv } from "../sandbox/container.js";
import { getSandboxPathContext } from "../sandbox/registry.js";
import { reportUserFacingError } from "../observability/index.js";
import {
  allowsAmbientDefaultSharedVault,
  normalizeSharedVaultName,
  resolveVaultInjection,
  sharedVaultKey,
} from "../vault/index.js";
import { credentialEnvForRun, loginKeyFromEnv, loginToken } from "../vault/personal-credentials.js";
import type { CredentialIdentity, PersonalCredential, VaultManager } from "../vault/types.js";
import { createOfficeAddress, officeKey } from "../office/index.js";
import { resolveWorkspaceProjection } from "../office/projection.js";
import type { WorkspaceProjection, Workspace } from "../office/types.js";

export class ActorExecutionResolver {
  constructor(
    private vaultManager: Pick<VaultManager, "hasEntry" | "resolve" | "copySharedVaultTo">,
    private provisioner: Pick<DockerContainerManager, "provision" | "markUsed"> | undefined,
    private workspace: Workspace,
  ) {}

  async resolve(context: ActorContext) {
    const { plan, projection, credentialIdentities } = this.resolvePlan(context);
    const pathContext = getSandboxPathContext(this.workspace.root);
    const env = createContainerExecutionEnv({
      container: plan.container,
      cwd: posix.join(pathContext.runtimeWorkspaceRoot, officeKey(context.address)),
      env: plan.env,
      ensureReady: this.buildEnsureReadyCallback(plan, context.address.conversationId),
      markUsed: () => this.provisioner?.markUsed(plan.resourceKey),
    });
    return { env, pathContext, projection, credentialIdentities };
  }

  async prepare(context: ActorContext): Promise<string> {
    const { plan } = this.resolvePlan(context);
    await this.buildEnsureReadyCallback(plan, context.address.conversationId)();
    return plan.resourceKey;
  }

  private resolvePlan(context: ActorContext): {
    plan: ExecutionPlan;
    projection: WorkspaceProjection;
    credentialIdentities: Record<string, CredentialIdentity>;
  } {
    const credentialKey = officeKey(context.address);
    const resourceKey = credentialKey;
    this.ensureDefaultSharedVault(credentialKey, context.trustModel);

    const vault = this.vaultManager.resolve(credentialKey);
    const senderEnv = this.senderVault(context);
    const credentials = credentialEnvForRun({
      officeEnv: vault?.env ?? {},
      senderToken: (credential) => this.senderToken(context, credential, senderEnv),
      sharedEnv: () =>
        allowsAmbientDefaultSharedVault(context.trustModel) ? this.sharedProfileEnv() : undefined,
    });
    const office = this.workspace.office(context.address);
    const projection = resolveWorkspaceProjection(office);
    const injection = resolveVaultInjection(
      { env: credentials.env, mounts: vault?.mounts ?? [] },
      office.address,
    );
    const mounts = this.resolveMounts(injection.mounts, projection);
    return {
      plan: {
        credentialKey,
        resourceKey,
        container: DockerContainerManager.containerName(resourceKey),
        env: injection.env,
        mounts,
      },
      projection,
      credentialIdentities: credentials.identities,
    };
  }

  private senderVault(context: ActorContext) {
    if (!context.senderDirectConversationId) return undefined;
    const vaultKey = officeKey(
      createOfficeAddress(context.address.platform, context.senderDirectConversationId),
    );
    const env = this.vaultManager.resolve(vaultKey)?.env;
    return env ? { vaultKey, env } : undefined;
  }

  private senderToken(
    context: ActorContext,
    credential: PersonalCredential,
    sender: ReturnType<ActorExecutionResolver["senderVault"]>,
  ): string | undefined {
    if (!sender) return undefined;
    const lookup = { credential, key: loginKeyFromEnv(credential), ...sender };
    return loginToken(lookup, `${context.address.platform}/${context.userId}`);
  }

  private sharedProfileEnv(): Record<string, string> | undefined {
    const profile = this.defaultSharedVaultName();
    const key = profile ? sharedVaultKey(profile) : undefined;
    return key ? this.vaultManager.resolve(key)?.env : undefined;
  }

  private defaultSharedVaultName(): string | undefined {
    try {
      return loadGlobalSettings(this.workspace.stateDir).sandbox?.defaultSharedVault;
    } catch {
      return undefined;
    }
  }

  private ensureDefaultSharedVault(
    credentialKey: string,
    trustModel: ActorContext["trustModel"],
  ): void {
    if (!allowsAmbientDefaultSharedVault(trustModel)) return;
    if (this.vaultManager.hasEntry(credentialKey)) return;

    const profile = this.defaultSharedVaultName();
    if (!profile || normalizeSharedVaultName(profile) !== profile) return;
    this.vaultManager.copySharedVaultTo(profile, credentialKey);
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
            hasVault: Boolean(plan.env || plan.mounts.length > 0),
          },
        });
        throw err;
      }
    };
  }

  private resolveMounts(
    vaultMounts: ContainerMount[],
    projection: WorkspaceProjection,
  ): ContainerMount[] {
    const protectedMounts = projection.mounts;
    for (let index = 0; index < vaultMounts.length; index += 1) {
      const vaultMount = vaultMounts[index];
      if (vaultMount === undefined) continue;
      const workspaceCollision = protectedMounts.find((protectedMount) =>
        targetsOverlap(protectedMount.target, vaultMount.target),
      );
      if (workspaceCollision) {
        throw new Error(
          `Vault mount target "${vaultMount.target}" overlaps protected workspace target "${workspaceCollision.target}"`,
        );
      }

      const vaultCollision = vaultMounts
        .slice(0, index)
        .find((other) => targetsOverlap(other.target, vaultMount.target));
      if (vaultCollision) {
        throw new Error(
          `Vault mount target "${vaultMount.target}" overlaps vault target "${vaultCollision.target}"`,
        );
      }
    }
    return [...protectedMounts, ...vaultMounts];
  }
}

function targetsOverlap(left: string, right: string): boolean {
  const a = normalizeMountTarget(left);
  const b = normalizeMountTarget(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function normalizeMountTarget(value: string): string {
  const normalized = posix.normalize(value);
  return normalized.replace(/\/+$/, "") || "/";
}
