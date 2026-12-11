import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ActorExecutionResolver, RUN_CREDENTIALS_DIR } from "../harness/execution-resolver.js";
import type { DockerContainerManager } from "../sandbox/provisioner.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FileVaultManager, parseEnvFile, sharedVaultKey } from "../vault/index.js";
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
    mkdirSync(vaultsDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true });
  });

  test("is enabled only when the vaults dir exists", () => {
    expect(new FileVaultManager(tmpDir).isEnabled()).toBe(true);
    rmSync(vaultsDir, { recursive: true });
    expect(new FileVaultManager(tmpDir).isEnabled()).toBe(false);
  });

  test("resolves env and reads credential files, and nothing outside the vaults dir", () => {
    const userDir = join(vaultsDir, "U123");
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, "env"), "OPENAI_API_KEY=sk-test\n");
    writeFileSync(join(userDir, "gws.json"), "{}");
    mkdirSync(join(tmpDir, "outside"), { recursive: true });
    writeFileSync(join(tmpDir, "outside", "env"), "TOKEN=outside\n");
    const mgr = new FileVaultManager(tmpDir);

    expect(mgr.resolve("U123")).toEqual({ env: { OPENAI_API_KEY: "sk-test" } });
    expect(mgr.readFile("U123", "gws.json")).toBe("{}");
    expect(mgr.resolve("UNKNOWN")).toBeUndefined();
    for (const key of [".", "..", "../outside", "/tmp/outside", "nested\\outside", "bad\nkey"]) {
      expect(mgr.resolve(key)).toBeUndefined();
    }
  });

  test("writes private files, merges and removes env keys, and refuses unsafe paths", () => {
    const mgr = new FileVaultManager(tmpDir);
    mgr.upsertEnv("U123", { OPENAI_API_KEY: "sk-old", OLD: "x" });
    mgr.upsertEnv("U123", { GITHUB_TOKEN: "ghp_123", OPENAI_API_KEY: "sk-new" }, ["OLD"]);
    mgr.upsertFile("U123", "gws.json", "{}");

    expect(readFileSync(join(vaultsDir, "U123", "env"), "utf-8")).toBe(
      "GITHUB_TOKEN=ghp_123\nOPENAI_API_KEY=sk-new\n",
    );
    for (const path of [vaultsDir, join(vaultsDir, "U123"), join(vaultsDir, "U123", "env")]) {
      expect(mode(path) & 0o077).toBe(0);
    }
    expect(mode(join(vaultsDir, "U123", "gws.json")) & 0o077).toBe(0);
    mgr.deleteFile("U123", "gws.json");
    expect(mgr.readFile("U123", "gws.json")).toBeUndefined();
    expect(() => mgr.upsertEnv("../outside", { TOKEN: "x" })).toThrow("vault: invalid vault key");
    expect(() => mgr.upsertFile("U123", "../escape", "x")).toThrow(/invalid secret file path/);
    expect(() => mgr.upsertFile("U123", "env", "x")).toThrow(/invalid secret file path/);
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

  test("sharedVaultKey validates shared profile names", () => {
    expect(sharedVaultKey("team-tools")).toBe("shared/team-tools");
    expect(sharedVaultKey("../escape")).toBeUndefined();
  });
});

describe("ActorExecutionResolver image mode", () => {
  let tmpDir: string;

  const workspace = () => createWorkspace({ root: tmpDir, stateDir: tmpDir });

  beforeEach(() => {
    tmpDir = join(tmpdir(), `mikan-image-vault-test-${Date.now()}-${Math.random()}`);
    mkdirSync(join(tmpDir, "vaults"), { recursive: true });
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

  test.each([
    ["a conversation", undefined],
    ["a retired full override", JSON.stringify({ sandbox: { image: { workspaceMount: "full" } } })],
  ])(
    "provisions %s with the uniform office mounts and the run credential directory",
    async (_case, settings) => {
      if (settings) {
        mkdirSync(join(tmpDir, D123_OFFICE), { recursive: true });
        writeFileSync(join(tmpDir, D123_OFFICE, "settings.json"), `${settings}\n`);
      }
      const provision = vi
        .fn<DockerContainerManager["provision"]>()
        .mockRejectedValue(new Error("provisioning stops the call before docker runs"));
      const resolver = new ActorExecutionResolver(
        new FileVaultManager(tmpDir),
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
          {
            source: join(tmpDir, RUN_CREDENTIALS_DIR, D123_OFFICE),
            target: "/run/mikan/credentials",
            readOnly: true,
          },
        ],
      });
      expect(decision.env.id).toBe(`container:mikan-sandbox-${D123_OFFICE}`);
      expect(decision.env.cwd).toBe(`/workspace/${D123_OFFICE}`);
    },
  );
});
