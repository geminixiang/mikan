import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const executionEnvs = vi.hoisted(() => [] as Array<Record<string, string> | undefined>);
vi.mock("../sandbox/container.js", () => ({
  createContainerExecutionEnv: (options: { env?: Record<string, string> }) => {
    executionEnvs.push(options.env);
    return {};
  },
}));

const { ActorExecutionResolver } = await import("../harness/execution-resolver.js");
const { createGlobalSettingsFile } = await import("../settings/index.js");
const { FileVaultManager, sharedVaultKey } = await import("../vault/index.js");
const { loginEnv, loginKey, personalCredential } = await import("../vault/personal-credentials.js");
const GITHUB = personalCredential((entry) => entry.id === "github")!;
const { createOfficeAddress, createWorkspace, officeKey } = await import("../office/index.js");

const SECRET = "oauth-client-secret";
const DM = createOfficeAddress("slack", "D1");
const CHANNEL = createOfficeAddress("slack", "C1");

describe("ActorExecutionResolver personal credentials", () => {
  let stateDir: string;
  const previousSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "mikan-resolver-github-"));
    mkdirSync(join(stateDir, "workspace"), { recursive: true });
    createGlobalSettingsFile(stateDir);
    process.env.GITHUB_OAUTH_CLIENT_SECRET = SECRET;
    executionEnvs.length = 0;
  });

  afterEach(() => {
    if (previousSecret === undefined) delete process.env.GITHUB_OAUTH_CLIENT_SECRET;
    else process.env.GITHUB_OAUTH_CLIENT_SECRET = previousSecret;
    rmSync(stateDir, { recursive: true, force: true });
  });

  function resolver() {
    const workspace = createWorkspace({ root: join(stateDir, "workspace"), stateDir });
    return new ActorExecutionResolver(new FileVaultManager(stateDir), undefined, workspace);
  }

  function linkDm(owner: string, token: string): void {
    const vaultKey = officeKey(DM);
    new FileVaultManager(stateDir).upsertEnv(vaultKey, {
      GH_TOKEN: token,
      GITHUB_OAUTH_ACCESS_TOKEN: token,
      ...loginEnv(GITHUB, loginKey(GITHUB, SECRET)!, { owner, vaultKey, token }),
    });
  }

  function useSharedProfile(env: Record<string, string>): void {
    new FileVaultManager(stateDir).upsertEnv(sharedVaultKey("team")!, env);
    const path = join(stateDir, "settings.json");
    const settings = JSON.parse(readFileSync(path, "utf-8")) as { sandbox: object };
    writeFileSync(
      path,
      JSON.stringify({ ...settings, sandbox: { ...settings.sandbox, defaultSharedVault: "team" } }),
    );
  }

  test("a linked sender's token reaches a channel that has no vault of its own", async () => {
    linkDm("slack/U1", "personal-token");

    const decision = await resolver().resolve({
      userId: "U1",
      address: CHANNEL,
      senderDirectConversationId: "D1",
    });

    expect(decision.credentialIdentities).toEqual({ github: "sender" });
    expect(executionEnvs.at(-1)).toEqual({
      GH_TOKEN: "personal-token",
      GITHUB_TOKEN: "personal-token",
    });
  });

  test("another sender in the channel gets the shared token, not the linked person's", async () => {
    linkDm("slack/U1", "personal-token");
    useSharedProfile({ GH_TOKEN: "shared-read-only" });

    const decision = await resolver().resolve({
      userId: "U2",
      address: CHANNEL,
      senderDirectConversationId: "D1",
    });

    expect(decision.credentialIdentities).toEqual({ github: "shared" });
    expect(executionEnvs.at(-1)).toEqual({
      GH_TOKEN: "shared-read-only",
      GITHUB_TOKEN: "shared-read-only",
    });
  });

  test("a run without a human sender in a linked DM gets the shared token", async () => {
    linkDm("slack/U1", "personal-token");
    useSharedProfile({ GH_TOKEN: "shared-read-only" });

    const decision = await resolver().resolve({ userId: "U1", address: DM });

    expect(decision.credentialIdentities).toEqual({ github: "shared" });
    expect(JSON.stringify(executionEnvs.at(-1))).not.toContain("personal-token");
  });

  test("an open-trigger conversation gets no shared token", async () => {
    useSharedProfile({ GH_TOKEN: "shared-read-only" });

    const decision = await resolver().resolve({
      userId: "U2",
      address: CHANNEL,
      trustModel: "open-trigger",
    });

    expect(decision.credentialIdentities).toEqual({ github: "none" });
    expect(executionEnvs.at(-1)).toBeUndefined();
  });
});

test("an operator's host-side change to the shared profile reaches every office's next run", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "mikan-resolver-rotation-"));
  try {
    mkdirSync(join(stateDir, "workspace"), { recursive: true });
    createGlobalSettingsFile(stateDir);
    const settingsPath = join(stateDir, "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as { sandbox: object };
    writeFileSync(
      settingsPath,
      JSON.stringify({ ...settings, sandbox: { ...settings.sandbox, defaultSharedVault: "team" } }),
    );
    const profileDir = join(stateDir, "vaults", "shared", "team");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, "env"), "GH_TOKEN=before-rotation\n");
    const workspace = createWorkspace({ root: join(stateDir, "workspace"), stateDir });
    const resolver = new ActorExecutionResolver(
      new FileVaultManager(stateDir),
      undefined,
      workspace,
    );
    await resolver.resolve({ userId: "U1", address: createOfficeAddress("slack", "C1") });

    writeFileSync(join(profileDir, "env"), "GH_TOKEN=after-rotation\n");
    await resolver.resolve({ userId: "U2", address: createOfficeAddress("slack", "C2") });
    await resolver.resolve({ userId: "U1", address: createOfficeAddress("slack", "C1") });

    expect(executionEnvs.slice(-2).map((env) => env?.GH_TOKEN)).toEqual([
      "after-rotation",
      "after-rotation",
    ]);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
