import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const executions = vi.hoisted(
  () => [] as Array<{ container: string; env: Record<string, string> | undefined }>,
);
const failWrites = vi.hoisted(() => ({ after: Infinity, written: [] as string[] }));
vi.mock("../sandbox/container.js", () => ({
  createContainerExecutionEnv: (options: { container: string; env?: Record<string, string> }) => {
    executions.push({ container: options.container, env: options.env });
    return {};
  },
}));
vi.mock("../file-guards.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../file-guards.js")>();
  return {
    ...original,
    atomicWritePrivateFile: (path: string, content: string) => {
      if (path.includes("run-credentials")) {
        if (failWrites.written.length >= failWrites.after) throw new Error("disk full");
        failWrites.written.push(path);
      }
      original.atomicWritePrivateFile(path, content);
    },
  };
});

const { ActorExecutionResolver, RUN_CREDENTIALS_DIR, scrubRunCredentials } =
  await import("../harness/execution-resolver.js");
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
    const leftover = join(stateDir, "vaults", "shared", "team");
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, "env"), "GH_TOKEN=team-token\n");
    writeFileSync(
      join(stateDir, "settings.json"),
      JSON.stringify({ sandbox: { defaultSharedVault: "team" } }),
    );
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-host-only");
    executions.length = 0;
    failWrites.after = Infinity;
    failWrites.written.length = 0;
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

  const link = (id: string, env: Record<string, string> = {}) =>
    writePersonalCredentials(new FileVaultManager(stateDir), {
      vaultKey: officeKey(DM),
      owner: "slack/U1",
      family: family(id),
      env,
      files: Object.fromEntries(
        (family(id).files ?? []).map((file) => [file.relativePath, '{"own":true}']),
      ),
    });

  const hostPath = (container: string, guest: string) =>
    join(
      stateDir,
      RUN_CREDENTIALS_DIR,
      container.replace("mikan-sandbox-", ""),
      guest.replace("/run/mikan/credentials/", ""),
    );

  const sender = { userId: "U1", address: CHANNEL, senderDirectConversationId: "D1" };
  const office = `mikan-sandbox-${officeKey(CHANNEL)}`;

  test("a personal run executes in the sender's own container with only the sender's credentials", async () => {
    link("google_cloud_sdk");

    const decision = await resolver().resolve(sender);
    const [run] = executions;

    expect(decision.selectedCredentials).toEqual([
      { id: "google_cloud_sdk", label: "Google Cloud" },
    ]);
    expect(run!.container).not.toBe(office);
    expect(run!.env).not.toHaveProperty("GH_TOKEN");
    const adc = hostPath(run!.container, run!.env!.GOOGLE_APPLICATION_CREDENTIALS!);
    expect(readFileSync(adc, "utf-8")).toBe('{"own":true}');
    decision.release();
    expect(existsSync(adc)).toBe(false);
  });

  test("background jobs, other senders, and runs without a login get no credentials in the conversation's container", async () => {
    link("github", { GH_TOKEN: "own-gh" });

    const personal = await resolver().resolve(sender);
    personal.jobEnv();
    const other = await resolver().resolve({ userId: "U2", address: CHANNEL });
    await resolver().resolve({
      userId: "U1",
      address: DM,
      trustModel: "open-trigger",
    });
    const [, job, otherRun, openRun] = executions;

    for (const execution of [job, otherRun]) {
      expect(execution).toEqual({ container: office, env: undefined });
    }
    expect(openRun!.env).toBeUndefined();
    expect(other.selectedCredentials).toEqual([]);
    expect(existsSync(join(stateDir, RUN_CREDENTIALS_DIR, officeKey(CHANNEL)))).toBe(false);
    personal.release();
  });

  test("a failed staging removes what it already wrote", async () => {
    link("google_cloud_sdk");
    link("google_workspace_cli");
    failWrites.after = 1;

    await expect(resolver().resolve(sender)).rejects.toThrow("disk full");
    const [root] = readdirSync(join(stateDir, RUN_CREDENTIALS_DIR));
    expect(failWrites.written).toEqual([expect.stringContaining(root!)]);
    expect(existsSync(failWrites.written[0]!)).toBe(false);
    expect(readdirSync(join(stateDir, RUN_CREDENTIALS_DIR, root!))).toEqual([]);
  });

  test("startup scrub removes run files and keeps each container's mounted root", async () => {
    link("google_cloud_sdk");
    await resolver().resolve(sender);
    const [run] = executions;
    const file = hostPath(run!.container, run!.env!.GOOGLE_APPLICATION_CREDENTIALS!);
    const root = join(stateDir, RUN_CREDENTIALS_DIR, run!.container.replace("mikan-sandbox-", ""));
    const inode = statSync(root).ino;

    scrubRunCredentials(stateDir);

    expect(existsSync(file)).toBe(false);
    expect(statSync(root).ino).toBe(inode);
  });
});
