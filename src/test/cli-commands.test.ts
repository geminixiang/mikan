import { afterEach, describe, expect, test, vi } from "vitest";
import * as prompts from "@clack/prompts";
import {
  chmodSync,
  linkSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GithubClient } from "../adapters/github/client.js";
import { pinOperatorInstallation } from "../env-manifest.js";
import { operatorOffices, openGithubOperator } from "../office/operator-view.js";
import * as stateFiles from "../cli/state-files.js";
import { runLocalOfficeCommand, runOfficeCommand } from "../cli/office.js";
import { officeKey, createOfficeAddress } from "../office/index.js";
import { officeInstallations } from "../office/installations.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createWorkspace, pinTestStateFiles, writableRegistry } from "./workspace-fixture.js";
vi.mock("@clack/prompts", () => ({ confirm: vi.fn() }));
const roots: string[] = [];
const rebind = (dir: string) =>
  runOfficeCommand(["rebind-github"], operatorOffices(dir, pinOperatorInstallation), {
    token: "transport-test",
    open: () => openGithubOperator(dir, pinOperatorInstallation, pinTestStateFiles(dir)),
  });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "mikan-cli-migrate-"));
  roots.push(root);
  return root;
}

function homeStateDir(root: string): string {
  vi.stubEnv("HOME", root);
  return join(root, ".mikan");
}

test.each(["approve", "ID changed", "renamed", "decline", "office added"])(
  "GitHub bulk rebind: %s",
  async (decision) => {
    const root = tempRoot();
    const stateDir = homeStateDir(root);
    mkdirSync(stateDir, { mode: 0o700 });
    vi.stubEnv("GITHUB_AGENT_TOKEN", "transport-test");
    const workspace = createWorkspace({ root, stateDir });
    const accept = (installation: string, conversation: string) => {
      const registry = officeInstallations(workspace, installSessionStorage);
      return registry.nativeIngress(() => ({
        platform: "github",
        kind: "shared" as const,
        conversation,
        installation,
        nativeId: "verified",
      }))({});
    };
    const offices = ["GH_acme_widget_1", "GH_acme_widget_2"];

    const dir = join(stateDir, "office-registry.json");
    const row = (conversationId: string) => ({
      platform: "github",
      conversationId,
      recordedAt: "2026-01-01",
      login: "prior",
    });
    writeFileSync(dir, JSON.stringify({ version: 1, offices: offices.map(row) }), { mode: 0o600 });
    for (const office of offices) expect(accept("2", office)).toBeUndefined();
    const user = vi
      .spyOn(GithubClient.prototype, "getAuthenticatedUser")
      .mockResolvedValueOnce({ login: "next", id: 2 })
      .mockResolvedValue({
        login: decision === "renamed" ? "renamed" : "next",
        id: decision === "ID changed" ? 3 : 2,
      });
    const confirm = vi
      .mocked(prompts.confirm)
      .mockReset()
      .mockImplementation(async ({ message }) => {
        for (const name of ["prior", "next", ...offices]) expect(message).toContain(name);
        if (decision === "office added") {
          writeFileSync(
            dir,
            JSON.stringify({ version: 1, offices: [...offices, "GH_acme_widget_3"].map(row) }),
          );
        }
        return decision !== "decline";
      });
    const result = await rebind(stateDir);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(user).toHaveBeenCalledTimes(decision === "decline" ? 1 : 2);
    const approved = decision === "approve" || decision === "renamed";
    expect(result === 0).toBe(approved);
    for (const office of offices) {
      expect(Boolean(accept("2", office))).toBe(approved);
      expect(accept("prior", office)).toBeUndefined();
    }
  },
);

test("a refused operator installation releases the registry pin", async () => {
  const stateDir = tempRoot();
  const alias = join(tempRoot(), "linked");
  symlinkSync(stateDir, alias);
  const registry = stateFiles.pinRegistryFiles(alias);
  const close = vi.spyOn(registry, "close");
  vi.spyOn(stateFiles, "pinRegistryFiles").mockReturnValueOnce(registry);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await runLocalOfficeCommand(alias, ["rebind-github"], undefined)).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("symbolic link"));
    expect(close).toHaveBeenCalledOnce();
  } finally {
    registry.close();
  }
});

test("a different UID cannot start a GitHub rebind or fetch a login", async () => {
  const stateDir = homeStateDir(tempRoot());
  mkdirSync(stateDir, { mode: 0o700 });
  vi.stubEnv("GITHUB_AGENT_TOKEN", "transport-test");
  const user = vi
    .spyOn(GithubClient.prototype, "getAuthenticatedUser")
    .mockResolvedValue({ login: "next", id: 2 });
  vi.spyOn(process, "getuid").mockReturnValue(-1);
  expect(await rebind(stateDir)).not.toBe(0);
  expect(user).not.toHaveBeenCalled();
});

describe("mikan office list", () => {
  test("prints each office key with its platform and conversation id", async () => {
    const stateDir = homeStateDir(tempRoot());
    const address = createOfficeAddress("slack", "C0123456789");
    writableRegistry(stateDir).recordOffice(address);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});

    const view = operatorOffices(stateDir, pinOperatorInstallation);
    expect(await runOfficeCommand(["list"], view)).toBe(0);
    expect(output).toHaveBeenCalledWith(`  ${officeKey(address)}  slack  C0123456789`);
  });

  test("refuses to enumerate an installation owned by another UID", async () => {
    const stateDir = homeStateDir(tempRoot());
    writableRegistry(stateDir).recordOffice(createOfficeAddress("slack", "other-office"));
    const root = pinOperatorInstallation(stateDir, "settings.json");
    const view = operatorOffices(stateDir, () => root);
    vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runOfficeCommand(["list"], view)).rejects.toThrow(/operator installation/i);
    expect(output).not.toHaveBeenCalled();
  });

  test.each([["claim", "C123", "slack"], ["list", "extra"], ["rebind-github", "typed-login"], []])(
    "rejects removed or invalid subcommands: %j",
    async (...args) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(
        await runOfficeCommand(
          args,
          operatorOffices("unused", () => {
            throw Error("unexpected lookup");
          }),
        ),
      ).not.toBe(0);
    },
  );
});

test("office list reads a registry above the onboarding marker limit", async () => {
  const state = homeStateDir(tempRoot());
  mkdirSync(state, { mode: 0o700 });
  const offices = Array.from({ length: 900 }, (_, i) => ({
    platform: "slack",
    conversationId: `C${i}`,
    recordedAt: "2026-01-01T00:00:00Z",
  }));
  const bytes = JSON.stringify({ version: 1, offices });
  expect(bytes.length).toBeGreaterThan(65536);
  writeFileSync(join(state, "office-registry.json"), bytes, { mode: 0o600 });
  expect(await operatorOffices(state, pinOperatorInstallation).list()).toHaveLength(900);
});

test("storage lists only registered conversations, largest first, without opening databases or creating files", async () => {
  const stateDir = homeStateDir(tempRoot());
  const workspace = createWorkspace({ root: join(stateDir, "workspace"), stateDir });
  const own = workspace.office(createOfficeAddress("slack", "C1"));
  own.ensure();
  const same = workspace.office(createOfficeAddress("discord", "C1"));
  same.ensure();
  const empty = workspace.office(createOfficeAddress("slack", "C2"));
  writableRegistry(stateDir).recordOffice(empty.address);
  writeFileSync(own.logPath, "private-chat", { mode: 0o600 });
  writeFileSync(own.sessionsPath, "not-sqlite", { mode: 0o600 });
  for (const suffix of ["-wal", "-shm", "-journal"])
    writeFileSync(own.sessionsPath + suffix, "AB", { mode: 0o600 });
  writeFileSync(same.logPath, "", { mode: 0o600 });
  const foreign = workspace.office(createOfficeAddress("slack", "C3"));
  mkdirSync(foreign.stateDir);
  writeFileSync(foreign.logPath, "unregistered");
  const before = readdirSync(stateDir, { recursive: true });
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(
    await runOfficeCommand(["storage"], operatorOffices(stateDir, pinOperatorInstallation)),
  ).toBe(0);
  const lines = output.mock.calls.map(([text]) => text);
  expect(lines.slice(1, 4)).toEqual([
    `12\t10\t6\t28\t${own.key}`,
    `0\t-\t0\t0\t${same.key}`,
    `-\t-\t0\t0\t${empty.key}`,
  ]);
  expect(lines.at(-1)).toContain("3 registered offices; 28 observed bytes; 0 unavailable");
  expect(lines.join(" ")).not.toMatch(/private-chat|not-sqlite|unregistered/);
  expect(readdirSync(stateDir, { recursive: true })).toEqual(before);
  expect(readFileSync(own.sessionsPath, "utf8")).toBe("not-sqlite");
});
test.each(["link", "hardlink", "directory", "writable", "ancestor"])(
  "storage marks an unsafe %s unavailable, not empty, and preserves other rows",
  async (kind) => {
    const stateDir = homeStateDir(tempRoot());
    const workspace = createWorkspace({ root: join(stateDir, "workspace"), stateDir });
    const one = workspace.office(createOfficeAddress("slack", "C1"));
    one.ensure();
    const two = workspace.office(createOfficeAddress("slack", "C2"));
    two.ensure();
    writeFileSync(two.logPath, "valid", { mode: 0o600 });
    if (kind === "ancestor") {
      rmSync(one.stateDir, { recursive: true });
      symlinkSync(two.stateDir, one.stateDir);
    } else if (kind === "link") symlinkSync(two.logPath, one.logPath);
    else if (kind === "hardlink") {
      const host = join(stateDir, "outside");
      writeFileSync(host, "data");
      linkSync(host, one.logPath);
    } else if (kind === "writable") chmodSync(one.stateDir, 0o777);
    else mkdirSync(one.sessionsPath + "-wal");
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(
      await runOfficeCommand(["storage"], operatorOffices(stateDir, pinOperatorInstallation)),
    ).toBe(1);
    expect(output).toHaveBeenCalledWith(`?\t?\t?\t?\t${one.key}`);
    expect(output).toHaveBeenCalledWith(`5\t-\t0\t5\t${two.key}`);
  },
);

test("changing the registry during storage inspection cannot publish a partial inventory", async () => {
  const stateDir = homeStateDir(tempRoot());
  const registry = writableRegistry(stateDir);
  registry.recordOffice(createOfficeAddress("slack", "C1"));
  const view = operatorOffices(stateDir, (state, settings) => {
    const root = pinOperatorInstallation(state, settings);
    return {
      ...root,
      identity() {
        registry.recordOffice(createOfficeAddress("slack", "C2"));
        return root.identity();
      },
    };
  });
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  await expect(runOfficeCommand(["storage"], view)).rejects.toThrow(/registry changed/);
  expect(output).not.toHaveBeenCalled();
});
