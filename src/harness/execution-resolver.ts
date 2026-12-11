import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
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
const SHARED_CREDENTIALS_DIR = "shared";

type RunCredentials = ReturnType<typeof selectRunCredentials>;

function personalContainerKey(office: string, owner: string): string {
  return `${office}-${createHash("sha256").update(owner).digest("hex").slice(0, 12)}`;
}

function stageFiles(target: string, dir: string, files: RunCredentials["files"]) {
  const env: Record<string, string> = {};
  const written = new Set<string>();
  mkdirSync(target, { recursive: true, mode: 0o700 });
  try {
    for (const file of files) {
      const path = join(target, file.familyId, file.relativePath);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      atomicWritePrivateFile(path, file.content);
      written.add(path);
      const guest = posix.join(RUN_CREDENTIALS_TARGET, dir, file.familyId, file.relativePath);
      for (const key of file.envKeys) env[key] = guest;
    }
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
  for (const entry of readdirSync(target, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isDirectory() && !written.has(path)) rmSync(path, { force: true });
  }
  return env;
}

export function scrubRunCredentials(stateDir: string): void {
  const root = join(stateDir, RUN_CREDENTIALS_DIR);
  if (!existsSync(root)) return;
  for (const container of readdirSync(root, { withFileTypes: true })) {
    if (!container.isDirectory()) continue;
    for (const entry of readdirSync(join(root, container.name))) {
      if (entry !== SHARED_CREDENTIALS_DIR) {
        rmSync(join(root, container.name, entry), { recursive: true, force: true });
      }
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
    const sharedKey = this.sharedProfileKey(context);
    const sender = this.senderVault(context);
    const run = selectRunCredentials({ vault: this.vaultManager, sharedKey, sender });
    const pathContext = getSandboxPathContext(this.workspace.root);
    const staged: string[] = [];
    const release = () => {
      for (const path of staged.splice(0)) rmSync(path, { recursive: true, force: true });
    };
    const executionEnv = (containerKey: string, credentials: RunCredentials, dir: string) => {
      const plan = this.plan(containerKey, projection);
      const target = join(this.workspace.stateDir, RUN_CREDENTIALS_DIR, containerKey, dir);
      const env = { ...credentials.env, ...stageFiles(target, dir, credentials.files) };
      return createContainerExecutionEnv({
        container: plan.container,
        cwd: posix.join(pathContext.runtimeWorkspaceRoot, office),
        env: Object.keys(env).length > 0 ? env : undefined,
        ensureReady: this.buildEnsureReadyCallback(plan, context.address.conversationId),
        markUsed: () => this.provisioner?.markUsed(plan.resourceKey),
      });
    };
    const jobEnv = () =>
      executionEnv(
        office,
        selectRunCredentials({ vault: this.vaultManager, sharedKey, sender: undefined }),
        SHARED_CREDENTIALS_DIR,
      );
    if (!sender || !run.personal) {
      const env = executionEnv(office, run, SHARED_CREDENTIALS_DIR);
      return { env, jobEnv, pathContext, projection, selectedCredentials: run.selected, release };
    }
    const dir = randomUUID();
    const containerKey = personalContainerKey(office, sender.owner);
    staged.push(join(this.workspace.stateDir, RUN_CREDENTIALS_DIR, containerKey, dir));
    try {
      const env = executionEnv(containerKey, run, dir);
      return { env, jobEnv, pathContext, projection, selectedCredentials: run.selected, release };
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

  private plan(containerKey: string, projection: WorkspaceProjection): ExecutionPlan {
    const runCredentials = join(this.workspace.stateDir, RUN_CREDENTIALS_DIR, containerKey);
    mkdirSync(runCredentials, { recursive: true, mode: 0o700 });
    return {
      credentialKey: containerKey,
      resourceKey: containerKey,
      container: DockerContainerManager.containerName(containerKey),
      mounts: [
        ...projection.mounts,
        { source: runCredentials, target: RUN_CREDENTIALS_TARGET, readOnly: true },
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
