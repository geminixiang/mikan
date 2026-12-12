import { afterEach, describe, expect, test, vi } from "vitest";
import * as prompts from "@clack/prompts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GithubClient } from "../adapters/github/client.js";
import { pinOperatorInstallation } from "../env-manifest.js";
import {
  bindOperatorList,
  openGithubOperator,
  operatorInstallation,
} from "../office/operator-view.js";
import { runOfficeCommand } from "../cli/office.js";
import { officeKey, createOfficeAddress } from "../office/index.js";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createWorkspace, pinTestStateFiles, writableRegistry } from "./workspace-fixture.js";
vi.mock("@clack/prompts", () => ({ confirm: vi.fn() }));
const roots: string[] = [];
const rebind = (dir: string) =>
  runOfficeCommand(["rebind-github"], () => [], {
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
      const registry = publicOfficeSnapshots(workspace, installSessionStorage);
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

    const root = operatorInstallation(stateDir, pinOperatorInstallation);
    try {
      expect(await runOfficeCommand(["list"], bindOperatorList(root.readRegistry))).toBe(0);
    } finally {
      root.close();
    }
    expect(output).toHaveBeenCalledWith(`  ${officeKey(address)}  slack  C0123456789`);
  });

  test("refuses to enumerate an installation owned by another UID", async () => {
    const stateDir = homeStateDir(tempRoot());
    writableRegistry(stateDir).recordOffice(createOfficeAddress("slack", "other-office"));
    const root = operatorInstallation(stateDir, pinOperatorInstallation);
    vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(runOfficeCommand(["list"], bindOperatorList(root.readRegistry))).rejects.toThrow(
        /operator installation/i,
      );
    } finally {
      root.close();
    }
    expect(output).not.toHaveBeenCalled();
  });

  test.each([["claim", "C123", "slack"], ["list", "extra"], ["rebind-github", "typed-login"], []])(
    "rejects removed or invalid subcommands: %j",
    async (...args) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(
        await runOfficeCommand(args, () => {
          throw new Error("unexpected lookup");
        }),
      ).not.toBe(0);
    },
  );
});
