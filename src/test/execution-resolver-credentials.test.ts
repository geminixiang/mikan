import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const executions = vi.hoisted(
  () => [] as Array<{ container: string; env: Record<string, string> | undefined }>,
);
const failWrites = vi.hoisted(() => ({ after: Infinity }));
vi.mock("../sandbox/container.js", () => ({
  createContainerExecutionEnv: (options: { container: string; env?: Record<string, string> }) => {
    executions.push({ container: options.container, env: options.env });
    return {};
  },
}));
vi.mock("../file-guards.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../file-guards.js")>();
  let writes = 0;
  return {
    ...original,
    atomicWritePrivateFile: (path: string, content: string) => {
      if (path.includes("run-credentials") && ++writes > failWrites.after) {
        throw new Error("disk full");
      }
      original.atomicWritePrivateFile(path, content);
    },
  };
});

const { ActorExecutionResolver, RUN_CREDENTIALS_DIR } =
  await import("../harness/execution-resolver.js");
const { createGlobalSettingsFile } = await import("../settings/index.js");
const { FileVaultManager } = await import("../vault/index.js");
const { CREDENTIAL_FAMILIES, writePersonalCredentials } = await import("../vault/credentials.js");
const { createOfficeAddress, createWorkspace, officeKey } = await import("../office/index.js");

const CHANNEL = createOfficeAddress("slack", "C1");
const DM = createOfficeAddress("slack", "D1");
const family = (id: string) => CREDENTIAL_FAMILIES.find((entry) => entry.id === id)!;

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
    executions.length = 0;
    failWrites.after = Infinity;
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

  const linkGoogle = (...ids: string[]) => {
    for (const id of ids) {
      writePersonalCredentials(new FileVaultManager(stateDir), {
        vaultKey: officeKey(DM),
        owner: "slack/U1",
        family: family(id),
        env: {},
        files: Object.fromEntries(
          family(id).files!.map((file) => [file.relativePath, '{"own":true}']),
        ),
      });
    }
  };

  const hostPath = (container: string, guest: string) =>
    join(
      stateDir,
      RUN_CREDENTIALS_DIR,
      container.replace("mikan-sandbox-", ""),
      guest.replace("/run/mikan/credentials/", ""),
    );

  const sender = { userId: "U1", address: CHANNEL, senderDirectConversationId: "D1" };

  test("a personal run executes in the sender's own container; jobs and other senders use the shared one", async () => {
    linkGoogle("google_cloud_sdk");

    const personal = await resolver().resolve(sender);
    const other = await resolver().resolve({ userId: "U2", address: CHANNEL });
    const [job, run, otherRun] = executions;

    expect(personal.credentialSources).toEqual({ GitHub: "shared", "Google Cloud": "sender" });
    expect(run!.container).not.toBe(job!.container);
    expect(job!.container).toBe(`mikan-sandbox-${officeKey(CHANNEL)}`);
    expect(otherRun!.container).toBe(job!.container);
    expect(
      readFileSync(hostPath(run!.container, run!.env!.GOOGLE_APPLICATION_CREDENTIALS!), "utf-8"),
    ).toBe('{"own":true}');
    expect(job!.env!.GOOGLE_APPLICATION_CREDENTIALS).toBe(
      "/run/mikan/credentials/shared/google_cloud_sdk/gcloud-adc.json",
    );
    expect(
      readFileSync(hostPath(job!.container, job!.env!.GOOGLE_APPLICATION_CREDENTIALS!), "utf-8"),
    ).toBe('{"shared":true}');
    expect(
      JSON.stringify(
        readdirSync(join(stateDir, RUN_CREDENTIALS_DIR, officeKey(CHANNEL)), { recursive: true }),
      ),
    ).not.toContain("own");
    personal.release();
    other.release();
    expect(existsSync(hostPath(run!.container, run!.env!.GOOGLE_APPLICATION_CREDENTIALS!))).toBe(
      false,
    );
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
    expect(executions.at(-1)!.env).toBeUndefined();
  });

  test("a failed staging removes what it already wrote", async () => {
    linkGoogle("google_cloud_sdk", "google_workspace_cli");
    failWrites.after = 2;

    await expect(resolver().resolve(sender)).rejects.toThrow("disk full");
    const personalRoots = readdirSync(join(stateDir, RUN_CREDENTIALS_DIR)).filter(
      (entry) => entry !== officeKey(CHANNEL),
    );
    for (const root of personalRoots) {
      expect(readdirSync(join(stateDir, RUN_CREDENTIALS_DIR, root))).toEqual([]);
    }
  });
});
