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
const { createGlobalSettingsFile } = await import("../settings/index.js");
const { FileVaultManager } = await import("../vault/index.js");
const { CREDENTIAL_FAMILIES, familyOfKey, writePersonalCredentials } =
  await import("../vault/credentials.js");
const { createOfficeAddress, createWorkspace, officeKey } = await import("../office/index.js");

const CHANNEL = createOfficeAddress("slack", "C1");
const DM = createOfficeAddress("slack", "D1");
const sourcesOf = (decision: {
  selectedCredentials: readonly { label: string; source: string }[];
}) => Object.fromEntries(decision.selectedCredentials.map((entry) => [entry.label, entry.source]));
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
    personal.jobEnv();
    const other = await resolver().resolve({ userId: "U2", address: CHANNEL });
    const [run, job, otherRun] = executions;

    expect(sourcesOf(personal)).toEqual({ GitHub: "shared", "Google Cloud": "sender" });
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

    expect(sourcesOf(shared)).toEqual({ GitHub: "shared", "Google Cloud": "shared" });
    expect(sourcesOf(open)).toEqual({});
    expect(executions.at(-1)!.env).toBeUndefined();
  });

  test("a failed staging removes what it already wrote", async () => {
    linkGoogle("google_cloud_sdk", "google_workspace_cli");
    failWrites.after = 1;

    await expect(resolver().resolve(sender)).rejects.toThrow("disk full");
    const personalRoots = readdirSync(join(stateDir, RUN_CREDENTIALS_DIR)).filter(
      (entry) => entry !== officeKey(CHANNEL),
    );
    expect(personalRoots).toHaveLength(1);
    expect(failWrites.written).toEqual([expect.stringContaining(personalRoots[0]!)]);
    expect(existsSync(failWrites.written[0]!)).toBe(false);
    expect(readdirSync(join(stateDir, RUN_CREDENTIALS_DIR, personalRoots[0]!))).toEqual([]);
  });

  test("a shared key named like a built-in label cannot hide a personal run", async () => {
    writeFileSync(
      join(stateDir, "vaults", "shared", "team", "env"),
      "GH_TOKEN=shared-gh\nGitHub=shared-ad-hoc\n",
    );
    writePersonalCredentials(new FileVaultManager(stateDir), {
      vaultKey: officeKey(DM),
      owner: "slack/U1",
      family: family("github"),
      env: { GH_TOKEN: "own-gh" },
      files: {},
    });

    const decision = await resolver().resolve(sender);
    decision.jobEnv();
    const [run, job] = executions;

    expect(run!.env!.GH_TOKEN).toBe("own-gh");
    expect(run!.container).not.toBe(job!.container);
    expect(job!.env!.GH_TOKEN).toBe("shared-gh");
    decision.release();
  });

  test("a sender's own key named like a built-in label still runs in the sender's container", async () => {
    writePersonalCredentials(new FileVaultManager(stateDir), {
      vaultKey: officeKey(DM),
      owner: "slack/U1",
      family: familyOfKey("GitHub"),
      env: { GitHub: "own-ad-hoc" },
      files: {},
    });

    const decision = await resolver().resolve(sender);
    const [run] = executions;
    decision.jobEnv();
    const job = executions.at(-1)!;

    expect(decision.selectedCredentials).toContainEqual({
      id: "env:GitHub",
      label: "GitHub",
      source: "sender",
    });
    expect(run!.env!.GitHub).toBe("own-ad-hoc");
    expect(run!.container).not.toBe(job.container);
    expect(job.env!.GitHub).toBeUndefined();
    expect(job.env!.GH_TOKEN).toBe("shared-gh");
    decision.release();
  });

  test("a job reads the shared profile when it starts, and a withdrawn shared file is gone", async () => {
    const decision = await resolver().resolve({ userId: "U2", address: CHANNEL });
    const adc = hostPath(
      executions[0]!.container,
      executions[0]!.env!.GOOGLE_APPLICATION_CREDENTIALS!,
    );
    expect(existsSync(adc)).toBe(true);

    rmSync(join(stateDir, "vaults", "shared", "team", "gcloud-adc.json"));
    writeFileSync(join(stateDir, "vaults", "shared", "team", "env"), "GH_TOKEN=rotated-gh\n");
    decision.jobEnv();
    const job = executions.at(-1)!;

    expect(job.env!.GH_TOKEN).toBe("rotated-gh");
    expect(job.env!.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(existsSync(adc)).toBe(false);
    decision.release();
  });

  test("a failed shared staging leaves no shared files", async () => {
    writeFileSync(join(stateDir, "vaults", "shared", "team", "gws.json"), '{"shared":true}');
    await resolver().resolve({ userId: "U2", address: CHANNEL });
    failWrites.after = failWrites.written.length + 1;

    await expect(resolver().resolve({ userId: "U2", address: CHANNEL })).rejects.toThrow(
      "disk full",
    );
    expect(existsSync(join(stateDir, RUN_CREDENTIALS_DIR, officeKey(CHANNEL), "shared"))).toBe(
      false,
    );
  });

  test("startup scrub removes personal run files and keeps mounted roots and shared files", async () => {
    linkGoogle("google_cloud_sdk");
    (await resolver().resolve(sender)).jobEnv();
    const [run] = executions;
    const job = executions.at(-1)!;
    const personalFile = hostPath(run!.container, run!.env!.GOOGLE_APPLICATION_CREDENTIALS!);
    const sharedFile = hostPath(job.container, job.env!.GOOGLE_APPLICATION_CREDENTIALS!);
    const root = (container: string) =>
      join(stateDir, RUN_CREDENTIALS_DIR, container.replace("mikan-sandbox-", ""));
    const inodes = [run!.container, job.container].map((c) => statSync(root(c)).ino);

    scrubRunCredentials(stateDir);

    expect(existsSync(personalFile)).toBe(false);
    expect(readFileSync(sharedFile, "utf-8")).toBe('{"shared":true}');
    expect([run!.container, job.container].map((c) => statSync(root(c)).ino)).toEqual(inodes);
  });
});
