import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const { ActorExecutionResolver, RUN_CREDENTIALS_DIR } =
  await import("../harness/execution-resolver.js");
const { createGlobalSettingsFile } = await import("../settings/index.js");
const { FileVaultManager } = await import("../vault/index.js");
const { CREDENTIAL_FAMILIES, writePersonalCredentials } = await import("../vault/credentials.js");
const { createOfficeAddress, createWorkspace, officeKey } = await import("../office/index.js");

const CHANNEL = createOfficeAddress("slack", "C1");
const DM = createOfficeAddress("slack", "D1");
const GOOGLE_CLOUD = CREDENTIAL_FAMILIES.find((family) => family.id === "google_cloud_sdk")!;

describe("ActorExecutionResolver credentials", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "mikan-resolver-credentials-"));
    mkdirSync(join(stateDir, "workspace"), { recursive: true });
    createGlobalSettingsFile(stateDir);
    const path = join(stateDir, "settings.json");
    const settings = JSON.parse(readFileSync(path, "utf-8")) as { sandbox: object };
    writeFileSync(
      path,
      JSON.stringify({ ...settings, sandbox: { ...settings.sandbox, defaultSharedVault: "team" } }),
    );
    const shared = join(stateDir, "vaults", "shared", "team");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "env"), "GH_TOKEN=shared-gh\n");
    writeFileSync(join(shared, "gcloud-adc.json"), '{"shared":true}');
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-host-only");
    executionEnvs.length = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(stateDir, { recursive: true, force: true });
  });

  const resolver = () =>
    new ActorExecutionResolver(
      new FileVaultManager(stateDir),
      undefined,
      createWorkspace({ root: join(stateDir, "workspace"), stateDir }),
    );

  test("a linked sender's credential file exists only for the run, under the run directory", async () => {
    writePersonalCredentials(new FileVaultManager(stateDir), {
      vaultKey: officeKey(DM),
      owner: "slack/U1",
      family: GOOGLE_CLOUD,
      env: {},
      files: { "gcloud-adc.json": '{"own":true}' },
    });

    const decision = await resolver().resolve({
      userId: "U1",
      address: CHANNEL,
      senderDirectConversationId: "D1",
    });
    const env = executionEnvs.at(-1)!;
    const guestPath = env.GOOGLE_APPLICATION_CREDENTIALS!;
    const hostPath = join(
      stateDir,
      RUN_CREDENTIALS_DIR,
      officeKey(CHANNEL),
      guestPath.replace("/run/mikan/credentials/", ""),
    );

    expect(decision.credentialSources).toEqual({ GitHub: "shared", "Google Cloud": "sender" });
    expect(env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE).toBe(guestPath);
    expect(env.GH_TOKEN).toBe("shared-gh");
    expect(readFileSync(hostPath, "utf-8")).toBe('{"own":true}');
    decision.release();
    expect(existsSync(hostPath)).toBe(false);
  });

  test("a run without a known sender gets the shared entries, and an open-trigger run gets none", async () => {
    const shared = await resolver().resolve({ userId: "U2", address: CHANNEL });
    const open = await resolver().resolve({
      userId: "U2",
      address: DM,
      trustModel: "open-trigger",
    });

    expect(shared.credentialSources).toEqual({ GitHub: "shared", "Google Cloud": "shared" });
    expect(open.credentialSources).toEqual({});
    expect(executionEnvs.at(-1)).toBeUndefined();
  });
});
