import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ActorExecutionResolver } from "../harness/execution-resolver.js";
import { DockerContainerManager } from "../sandbox/provisioner.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FileVaultManager, parseEnvFile, sharedVaultKey } from "../vault/index.js";
import { createGlobalSettingsFile } from "../settings/index.js";
import { createOfficeAddress, createWorkspace, officeKey } from "../office/index.js";

const D123_OFFICE = officeKey(createOfficeAddress("slack", "D123"));

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

describe("parseEnvFile", () => {
  test("parses key value lines and ignores comments", () => {
    expect(parseEnvFile("# comment\nFOO=bar\nEMPTY=\nURL=https://e.test?a=1&b=2\n")).toEqual({
      EMPTY: "",
      FOO: "bar",
      URL: "https://e.test?a=1&b=2",
    });
  });

  test("strips matching single and double quotes", () => {
    expect(parseEnvFile("A=\"hello world\"\nB='ok'")).toEqual({ A: "hello world", B: "ok" });
  });

  test("skips lines without '=' or without a key, keeps mismatched quotes", () => {
    expect(parseEnvFile("NOEQUALS\n=value\nA='mismatched\"\nB=b")).toEqual({
      A: "'mismatched\"",
      B: "b",
    });
  });

  test("handles CRLF line endings", () => {
    expect(parseEnvFile("A=1\r\nB=2\r\n")).toEqual({ A: "1", B: "2" });
  });
});

describe("FileVaultManager", () => {
  let tmpDir: string;
  let vaultsDir: string;

  beforeEach(() => {
    tmpDir = join(tmpdir(), `mikan-vault-test-${Date.now()}-${Math.random()}`);
    vaultsDir = join(tmpDir, "vaults");
    mkdirSync(tmpDir, { recursive: true });
    createGlobalSettingsFile(tmpDir);
    mkdirSync(vaultsDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
  });

  test("is enabled when vaults dir exists", () => {
    expect(new FileVaultManager(tmpDir).isEnabled()).toBe(true);
  });

  test("is not enabled when vaults dir is missing", () => {
    rmSync(vaultsDir, { recursive: true });
    expect(new FileVaultManager(tmpDir).isEnabled()).toBe(false);
  });

  test("resolves a vault from directory contents", () => {
    const userDir = join(vaultsDir, "U123");
    mkdirSync(join(userDir, ".ssh"), { recursive: true });
    writeFileSync(join(userDir, "env"), "OPENAI_API_KEY=sk-test\n");

    const vault = new FileVaultManager(tmpDir).resolve("U123");

    expect(vault).toEqual({
      env: { OPENAI_API_KEY: "sk-test" },
      mounts: [{ source: join(userDir, ".ssh"), target: "/root/.ssh" }],
    });
  });

  test("rejects traversal keys on read paths", () => {
    const outsidePath = join(tmpDir, "outside");
    mkdirSync(outsidePath, { recursive: true });
    writeFileSync(join(outsidePath, "env"), "TOKEN=outside\n");
    const mgr = new FileVaultManager(tmpDir);

    for (const key of [
      ".",
      "..",
      "../outside",
      "/tmp/outside",
      "nested/../../outside",
      "nested\\\\outside",
      "bad\nkey",
    ]) {
      expect(mgr.hasEntry(key)).toBe(false);
      expect(mgr.resolve(key)).toBeUndefined();
    }
  });

  test("returns undefined for users without a vault directory", () => {
    expect(new FileVaultManager(tmpDir).resolve("UNKNOWN")).toBeUndefined();
  });

  test("rejects traversal keys on write paths", () => {
    const mgr = new FileVaultManager(tmpDir);

    expect(() => mgr.upsertEnv("../outside", { TOKEN: "written" })).toThrow(
      "vault: invalid vault key",
    );
    expect(() => mgr.upsertFile("/tmp/outside", "creds.json", "written")).toThrow(
      "vault: invalid vault key",
    );
    expect(existsSync(join(tmpDir, "outside", "env"))).toBe(false);
  });

  test("upsertEnv creates private files and merges values", () => {
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertEnv("U123", { OPENAI_API_KEY: "sk-old" });
    mgr.upsertEnv("U123", { GITHUB_TOKEN: "ghp_123", OPENAI_API_KEY: "sk-new" });

    expect(mgr.resolve("U123")?.env).toEqual({
      GITHUB_TOKEN: "ghp_123",
      OPENAI_API_KEY: "sk-new",
    });
    expect(readFileSync(join(vaultsDir, "U123", "env"), "utf-8")).toBe(
      "GITHUB_TOKEN=ghp_123\nOPENAI_API_KEY=sk-new\n",
    );
    expect(mode(vaultsDir) & 0o077).toBe(0);
    expect(mode(join(vaultsDir, "U123")) & 0o077).toBe(0);
    expect(mode(join(vaultsDir, "U123", "env")) & 0o077).toBe(0);
  });

  test("deleteEnvKey removes one variable and reports absence", () => {
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertEnv("extensions/agent-pm", { SLACK_BOT_TOKEN: "xoxb-1", OPENAI_API_KEY: "sk-1" });

    expect(mgr.deleteEnvKey("extensions/agent-pm", "SLACK_BOT_TOKEN")).toBe(true);
    expect(mgr.resolve("extensions/agent-pm")?.env).toEqual({ OPENAI_API_KEY: "sk-1" });
    expect(mgr.deleteEnvKey("extensions/agent-pm", "SLACK_BOT_TOKEN")).toBe(false);
    expect(mgr.deleteEnvKey("extensions/never-installed", "TOKEN")).toBe(false);
    expect(() => mgr.deleteEnvKey("../outside", "TOKEN")).toThrow("vault: invalid vault key");
  });

  test("upsertEnv tightens permissions on an existing env file", () => {
    const userDir = join(vaultsDir, "U123");
    mkdirSync(userDir, { recursive: true });
    const envPath = join(userDir, "env");
    writeFileSync(envPath, "OLD=value\n");
    chmodSync(envPath, 0o644);

    new FileVaultManager(tmpDir).upsertEnv("U123", { OPENAI_API_KEY: "sk-test" });

    expect(mode(envPath) & 0o077).toBe(0);
  });

  test("sharedVaultKey validates shared login profile names", () => {
    expect(sharedVaultKey("team-tools")).toBe("shared/team-tools");
    expect(sharedVaultKey("team.prod-1")).toBe("shared/team.prod-1");
    expect(sharedVaultKey("../secret")).toBeUndefined();
    expect(sharedVaultKey("bad/name")).toBeUndefined();
  });

  test("copySharedVaultTo rejects traversal target keys", () => {
    const sharedDir = join(vaultsDir, "shared", "team-tools");
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(join(sharedDir, "env"), "TOKEN=shared\n");
    const mgr = new FileVaultManager(tmpDir);

    expect(() => mgr.copySharedVaultTo("team-tools", "../outside")).toThrow(
      "vault: invalid vault key",
    );
    expect(existsSync(join(tmpDir, "outside", "env"))).toBe(false);
  });

  test("copySharedVaultTo merge-copies shared vault into target with shared values winning", () => {
    const sharedDir = join(vaultsDir, "shared", "team-tools");
    const targetDir = join(vaultsDir, "c123");
    mkdirSync(join(sharedDir, ".config", "gh"), { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(sharedDir, "env"), "A=profile-a\nB=profile-b\n");
    writeFileSync(join(targetDir, "env"), "A=conversation-a\nD=conversation-d\n");
    writeFileSync(join(sharedDir, ".config", "gh", "hosts.yml"), "github.com:\n  token: shared\n");

    const result = new FileVaultManager(tmpDir).copySharedVaultTo("team-tools", "c123");

    expect(result).toEqual({ envKeysCopied: 2, filesCopied: 1 });
    expect(parseEnvFile(readFileSync(join(targetDir, "env"), "utf-8"))).toEqual({
      A: "profile-a",
      B: "profile-b",
      D: "conversation-d",
    });
    expect(readFileSync(join(targetDir, ".config", "gh", "hosts.yml"), "utf-8")).toContain(
      "shared",
    );
  });

  test("shared credential replacement leaves open readers on the old version and publishes private bytes", () => {
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertFile("shared/team-tools", "bundle.bin", "");
    const bytes = Buffer.alloc(150_001, Buffer.from([0, 255, 192, 128]));
    writeFileSync(join(vaultsDir, "shared", "team-tools", "bundle.bin"), bytes);
    mgr.upsertFile("c123", "bundle.bin", "old");
    const path = join(vaultsDir, "c123", "bundle.bin");
    const reader = openSync(path, "r");
    try {
      mgr.copySharedVaultTo("team-tools", "c123");
      expect(readFileSync(reader, "utf8")).toBe("old");
      expect(readFileSync(path)).toEqual(bytes);
      expect(mode(path)).toBe(0o600);
    } finally {
      closeSync(reader);
    }
  });

  test("copySharedVaultTo leaves every GitHub key behind, since runs read the shared token live", () => {
    const sharedDir = join(vaultsDir, "shared", "team-tools");
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(
      join(sharedDir, "env"),
      "GH_TOKEN=shared\nGITHUB_TOKEN=shared\nGITHUB_OAUTH_ACCESS_TOKEN=shared\nSENTRY_ORG=example\n",
    );

    const result = new FileVaultManager(tmpDir).copySharedVaultTo("team-tools", "c123");

    expect(result.envKeysCopied).toBe(1);
    expect(parseEnvFile(readFileSync(join(vaultsDir, "c123", "env"), "utf-8"))).toEqual({
      SENTRY_ORG: "example",
    });
  });

  test("copySharedVaultTo preserves explicit mount targets", () => {
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertFile("shared/team-tools", "custom.json", "secret", "/opt/provider/credentials.json");

    mgr.copySharedVaultTo("team-tools", "U123");

    expect(mgr.resolve("U123")?.mounts).toEqual([
      {
        source: join(vaultsDir, "U123", "custom.json"),
        target: "/opt/provider/credentials.json",
      },
    ]);
  });

  test("lists and deletes shared vaults", () => {
    mkdirSync(join(vaultsDir, "shared", "team-tools"), { recursive: true });
    mkdirSync(join(vaultsDir, "shared", "another"), { recursive: true });
    mkdirSync(join(vaultsDir, "shared", ".hidden"), { recursive: true });
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertFile("shared/team-tools", "custom.json", "secret", "/opt/custom.json");

    expect(mgr.listSharedVaults()).toEqual(["another", "team-tools"]);
    expect(mgr.deleteSharedVault("team-tools")).toBe(true);
    expect(existsSync(join(vaultsDir, "shared", "team-tools"))).toBe(false);
    expect(existsSync(join(tmpDir, "vault-mount-targets", "shared", "team-tools.json"))).toBe(
      false,
    );
  });

  test("upsertFile writes private credential files and persists mount metadata", () => {
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertFile(
      "U123",
      "custom.json",
      '{\n  "type": "authorized_user"\n}\n',
      "/opt/provider/credentials.json",
    );

    const credentialPath = join(vaultsDir, "U123", "custom.json");
    const metadataPath = join(tmpDir, "vault-mount-targets", "U123.json");
    expect(readFileSync(credentialPath, "utf-8")).toBe('{\n  "type": "authorized_user"\n}\n');
    expect(mode(credentialPath) & 0o077).toBe(0);
    expect(mode(metadataPath) & 0o077).toBe(0);
    expect(existsSync(join(vaultsDir, "U123", ".mount-targets.json"))).toBe(false);
    expect(new FileVaultManager(tmpDir).resolve("U123")?.mounts).toEqual([
      { source: credentialPath, target: "/opt/provider/credentials.json" },
    ]);
  });

  test("keeps non-standard OAuth client files on the generic vault mount path", () => {
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertFile("U123", "gws-client.json", "{}");

    expect(mgr.resolve("U123")?.mounts).toEqual([
      {
        source: join(vaultsDir, "U123", "gws-client.json"),
        target: "/root/gws-client.json",
      },
    ]);
  });

  test("uses a nested explicit target without mounting its parent directory", () => {
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertFile("U123", "nested/custom.json", "custom", "/opt/provider/custom.json");
    mgr.upsertFile("U123", "nested/sibling.json", "sibling");

    const mounts = mgr.resolve("U123")?.mounts;
    expect(mounts).toEqual(
      expect.arrayContaining([
        {
          source: join(vaultsDir, "U123", "nested", "custom.json"),
          target: "/opt/provider/custom.json",
        },
        {
          source: join(vaultsDir, "U123", "nested", "sibling.json"),
          target: "/root/nested/sibling.json",
        },
      ]),
    );
    expect(mounts).not.toContainEqual({
      source: join(vaultsDir, "U123", "nested"),
      target: "/root/nested",
    });
  });

  test("a vault file named like mount metadata is an ordinary credential file", () => {
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertFile("U123", ".mount-targets.json", '{"custom.json":"/opt/provider/custom.json"}');
    mgr.upsertFile("U123", "custom.json", "custom");

    expect(mgr.resolve("U123")?.mounts).toEqual(
      expect.arrayContaining([
        {
          source: join(vaultsDir, "U123", ".mount-targets.json"),
          target: "/root/.mount-targets.json",
        },
        { source: join(vaultsDir, "U123", "custom.json"), target: "/root/custom.json" },
      ]),
    );
  });

  test("upsertFile rejects traversal and absolute relative paths", () => {
    const mgr = new FileVaultManager(tmpDir);
    const outsidePath = join(tmpDir, "escape.json");

    for (const relativePath of ["../escape.json", "..", ".", "/etc/passwd", "   "]) {
      expect(() => mgr.upsertFile("U123", relativePath, "secret")).toThrow(
        "vault: invalid relative secret file path",
      );
    }
    expect(existsSync(outsidePath)).toBe(false);
    expect(existsSync(join(vaultsDir, "U123"))).toBe(false);
  });

  test("upsertFile rejects a non-absolute mount target path", () => {
    const mgr = new FileVaultManager(tmpDir);

    expect(() => mgr.upsertFile("U123", "creds.json", "{}", "relative/target")).toThrow(
      "vault: invalid relative secret file path",
    );
    expect(existsSync(join(vaultsDir, "U123", "creds.json"))).toBe(false);
  });

  test("upsertFile atomically replaces existing mounted credential files", () => {
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertFile("U123", "gws.json", "old", "/opt/provider/old.json");
    const credentialPath = join(vaultsDir, "U123", "gws.json");

    mgr.upsertFile("U123", "gws.json", "new", "/opt/provider/new.json");

    expect(readFileSync(credentialPath, "utf-8")).toBe("new");
    expect(mode(credentialPath) & 0o077).toBe(0);
    expect(mgr.resolve("U123")?.mounts).toEqual([
      { source: credentialPath, target: "/opt/provider/new.json" },
    ]);
  });

  test("upsertFile without a target removes an earlier explicit mount target", () => {
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertFile("U123", "gws.json", "old", "/opt/provider/credentials.json");

    mgr.upsertFile("U123", "gws.json", "new");

    expect(mgr.resolve("U123")?.mounts).toEqual([
      {
        source: join(vaultsDir, "U123", "gws.json"),
        target: "/root/.config/gws/credentials.json",
      },
    ]);
    expect(existsSync(join(tmpDir, "vault-mount-targets", "U123.json"))).toBe(false);
  });
});

describe("ActorExecutionResolver image mode", () => {
  let tmpDir: string;
  let vaultsDir: string;

  const workspace = () => createWorkspace({ root: tmpDir, stateDir: tmpDir });

  beforeEach(() => {
    tmpDir = join(tmpdir(), `mikan-image-vault-test-${Date.now()}-${Math.random()}`);
    vaultsDir = join(tmpDir, "vaults");
    mkdirSync(vaultsDir, { recursive: true });
    writeFileSync(
      join(tmpDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "anthropic", model: "claude-sonnet-4-6", thinkingLevel: "off" },
        sandbox: { defaultSharedVault: "" },
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
  });

  test("uses platform-namespaced vault ids for new users", async () => {
    const mgr = new FileVaultManager(tmpDir);
    const resolver = new ActorExecutionResolver(mgr, undefined, workspace());

    const decision = await resolver.resolve({
      userId: "U123",
      address: createOfficeAddress("slack", "D123"),
    });

    expect(decision.env.id).toBe(`container:mikan-sandbox-${D123_OFFICE}`);
    expect(mgr.resolve("d123")).toBeUndefined();
  });

  test("copies the default shared vault for a new image sandbox vault", async () => {
    mkdirSync(join(vaultsDir, "shared", "claw"), { recursive: true });
    writeFileSync(join(vaultsDir, "shared", "claw", "env"), "ANTHROPIC_API_KEY=sk-test\n");
    writeFileSync(
      join(tmpDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "anthropic", model: "claude-sonnet-4-6", thinkingLevel: "off" },
        sandbox: { defaultSharedVault: "claw" },
      }),
    );

    const resolver = new ActorExecutionResolver(
      new FileVaultManager(tmpDir),
      undefined,
      workspace(),
    );
    const decision = await resolver.resolve({
      userId: "U123",
      address: createOfficeAddress("slack", "D123"),
    });

    expect(decision.env.id).toBe(`container:mikan-sandbox-${D123_OFFICE}`);
    expect(
      readFileSync(
        join(vaultsDir, officeKey(createOfficeAddress("slack", "D123")), "env"),
        "utf-8",
      ),
    ).toContain("ANTHROPIC_API_KEY=sk-test");
  });

  test("github conversations never inherit the default shared vault", async () => {
    mkdirSync(join(vaultsDir, "shared", "claw"), { recursive: true });
    writeFileSync(join(vaultsDir, "shared", "claw", "env"), "SENTRY_ORG=ambient\n");
    writeFileSync(
      join(tmpDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "anthropic", model: "claude-sonnet-4-6", thinkingLevel: "off" },
        sandbox: { defaultSharedVault: "claw" },
      }),
    );

    const mgr = new FileVaultManager(tmpDir);
    const resolver = new ActorExecutionResolver(mgr, undefined, workspace());
    await resolver.resolve({
      userId: "alice",
      address: createOfficeAddress("github", "GH_octo_widgets_5"),
      trustModel: "open-trigger",
    });

    expect(mgr.resolve("gh-octo-widgets-5")).toBeUndefined();

    await resolver.resolve({ userId: "U1", address: createOfficeAddress("slack", "D999") });
    expect(
      readFileSync(
        join(vaultsDir, officeKey(createOfficeAddress("slack", "D999")), "env"),
        "utf-8",
      ),
    ).toContain("SENTRY_ORG=ambient");
  });

  test("does not copy the default shared vault over an existing image sandbox vault", async () => {
    const vaultKey = officeKey(createOfficeAddress("slack", "D123"));
    mkdirSync(join(vaultsDir, "shared", "claw"), { recursive: true });
    mkdirSync(join(vaultsDir, vaultKey), { recursive: true });
    writeFileSync(join(vaultsDir, "shared", "claw", "env"), "A=shared\n");
    writeFileSync(join(vaultsDir, vaultKey, "env"), "A=existing\n");
    writeFileSync(
      join(tmpDir, "settings.json"),
      JSON.stringify({
        llm: { provider: "anthropic", model: "claude-sonnet-4-6", thinkingLevel: "off" },
        sandbox: { defaultSharedVault: "claw" },
      }),
    );

    const resolver = new ActorExecutionResolver(
      new FileVaultManager(tmpDir),
      undefined,
      workspace(),
    );
    await resolver.resolve({
      userId: "U123",
      address: createOfficeAddress("slack", "D123"),
    });

    expect(parseEnvFile(readFileSync(join(vaultsDir, vaultKey, "env"), "utf-8"))).toEqual({
      A: "existing",
    });
  });

  test("provisions per-conversation container with inferred vault mounts", async () => {
    const vaultKey = officeKey(createOfficeAddress("slack", "D123"));
    const userDir = join(vaultsDir, vaultKey);
    mkdirSync(join(userDir, ".ssh"), { recursive: true });

    const mgr = new FileVaultManager(tmpDir);
    const provision = vi
      .fn<DockerContainerManager["provision"]>()
      .mockRejectedValue(new Error("provisioning stops the call before docker runs"));
    const resolver = new ActorExecutionResolver(
      mgr,
      { provision, markUsed: () => {} },
      workspace(),
    );

    const decision = await resolver.resolve({
      userId: "U123",
      address: createOfficeAddress("slack", "D123"),
    });
    const ran = await decision.env.exec("pwd", undefined, BACKGROUND_CONTEXT);
    expect(ran.ok ? "ran" : ran.error.message).toContain("provisioning stops the call");

    expect(provision).toHaveBeenCalledWith(D123_OFFICE, {
      conversationId: "D123",
      mounts: [
        { source: join(tmpDir, D123_OFFICE), target: `/workspace/${D123_OFFICE}` },
        { source: join(tmpDir, "MEMORY.md"), target: "/workspace/MEMORY.md", readOnly: true },
        { source: join(tmpDir, "skills"), target: "/workspace/skills", readOnly: true },
        { source: join(vaultsDir, vaultKey, ".ssh"), target: "/root/.ssh" },
      ],
    });
    expect(decision.env.id).toBe(`container:mikan-sandbox-${D123_OFFICE}`);
    expect(decision.env.cwd).toBe(`/workspace/${D123_OFFICE}`);
  });

  test("a retired full override still gets the uniform office mounts", async () => {
    mkdirSync(join(tmpDir, D123_OFFICE), { recursive: true });
    writeFileSync(
      join(tmpDir, D123_OFFICE, "settings.json"),
      JSON.stringify({ sandbox: { image: { workspaceMount: "full" } } }) + "\n",
    );

    const mgr = new FileVaultManager(tmpDir);
    const provision = vi
      .fn<DockerContainerManager["provision"]>()
      .mockRejectedValue(new Error("provisioning stops the call before docker runs"));
    const resolver = new ActorExecutionResolver(
      mgr,
      { provision, markUsed: () => {} },
      workspace(),
    );

    const decision = await resolver.resolve({
      userId: "U123",
      address: createOfficeAddress("slack", "D123"),
    });
    const ran = await decision.env.exec("pwd", undefined, BACKGROUND_CONTEXT);
    expect(ran.ok ? "ran" : ran.error.message).toContain("provisioning stops the call");

    expect(provision).toHaveBeenCalledWith(D123_OFFICE, {
      conversationId: "D123",
      mounts: [
        { source: join(tmpDir, D123_OFFICE), target: `/workspace/${D123_OFFICE}` },
        { source: join(tmpDir, "MEMORY.md"), target: "/workspace/MEMORY.md", readOnly: true },
        { source: join(tmpDir, "skills"), target: "/workspace/skills", readOnly: true },
      ],
    });
    expect(decision.env.id).toBe(`container:mikan-sandbox-${D123_OFFICE}`);
    expect(decision.env.cwd).toBe(`/workspace/${D123_OFFICE}`);
  });
});

describe("the default shared profile", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = join(tmpdir(), `mikan-vault-default-${Date.now()}-${Math.random()}`);
    mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  function useDefault(settings: string): FileVaultManager {
    if (!existsSync(join(stateDir, "settings.json"))) createGlobalSettingsFile(stateDir);
    const vault = new FileVaultManager(stateDir);
    vault.upsertEnv("shared/team", { GH_TOKEN: "shared-read-only" });
    writeFileSync(join(stateDir, "settings.json"), settings);
    return vault;
  }

  test("is read-only through every vault write path", () => {
    createGlobalSettingsFile(stateDir);
    const settings = JSON.parse(readFileSync(join(stateDir, "settings.json"), "utf-8")) as {
      sandbox: object;
    };
    const vault = useDefault(
      JSON.stringify({ ...settings, sandbox: { ...settings.sandbox, defaultSharedVault: "team" } }),
    );
    vault.upsertEnv("shared/other", { GH_TOKEN: "other" });
    const office = officeKey(createOfficeAddress("slack", "D123"));

    expect(vault.canWrite("shared/team")).toBe(false);
    expect(vault.canWrite("shared/other")).toBe(true);
    expect(vault.canWrite(office)).toBe(true);
    expect(() => vault.upsertEnv("shared/team", { GH_TOKEN: "x" })).toThrow(/read-only/);
    expect(() => vault.upsertFile("shared/team", "gws.json", "{}")).toThrow(/read-only/);
    expect(() => vault.deleteEnvKey("shared/team", "GH_TOKEN")).toThrow(/read-only/);
    expect(() => vault.deleteSharedVault("team")).toThrow(/read-only/);
    expect(() => vault.copySharedVaultTo("other", "shared/team")).toThrow(/read-only/);
    expect(vault.resolve("shared/team")?.env).toEqual({ GH_TOKEN: "shared-read-only" });
    expect(vault.copySharedVaultTo("team", office).envKeysCopied).toBe(0);
  });

  test("protects every shared profile while the settings cannot be read", () => {
    const vault = useDefault("{ not json");

    expect(vault.canWrite("shared/other")).toBe(false);
    expect(vault.canWrite(officeKey(createOfficeAddress("slack", "D123")))).toBe(true);
  });
});

describe("the default shared profile on a case-insensitive host", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = join(tmpdir(), `mikan-vault-case-${Date.now()}-${Math.random()}`);
    mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  test("protects every spelling of the default profile's name", () => {
    createGlobalSettingsFile(stateDir);
    const path = join(stateDir, "settings.json");
    const settings = JSON.parse(readFileSync(path, "utf-8")) as { sandbox: object };
    writeFileSync(
      path,
      JSON.stringify({ ...settings, sandbox: { ...settings.sandbox, defaultSharedVault: "Team" } }),
    );
    const vault = new FileVaultManager(stateDir);

    expect(vault.canWrite("shared/team")).toBe(false);
    expect(vault.canWrite("shared/TEAM")).toBe(false);
    expect(vault.canWrite("shared/Team")).toBe(false);
    expect(vault.canWrite("shared/other")).toBe(true);
  });

  test("refuses every shared profile write while there are no settings", () => {
    const vault = new FileVaultManager(stateDir);

    expect(vault.canWrite("shared/other")).toBe(false);
    expect(() => vault.upsertEnv("shared/other", { GH_TOKEN: "x" })).toThrow(/read-only/);
    expect(vault.canWrite(officeKey(createOfficeAddress("slack", "D123")))).toBe(true);
  });
});
