import * as prompts from "@clack/prompts";
import { GithubClient } from "../adapters/github/client.js";
import { DatabaseSync } from "node:sqlite";
import { localGithubRebind, publicOfficeSnapshots } from "../office/public-snapshots.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runOfficeCommand as runOffice } from "../cli/office.js";
import {
  createOfficeAddress,
  createWorkspace,
  officeKey,
  OfficeRegistry,
} from "../office/index.js";

vi.mock("@clack/prompts", () => ({ confirm: vi.fn() }));
const roots: string[] = [];
const runOfficeCommand = (argv: string[]) =>
  runOffice(argv, { token: "transport-test", prepare: localGithubRebind });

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

    const dir = join(stateDir, "office-installations");
    mkdirSync(dir, { mode: 0o700 });
    for (const office of offices) {
      const legacy = createOfficeAddress("github", office);
      writeFileSync(
        join(dir, officeKey(legacy)),
        JSON.stringify({ office: legacy, installation: "prior", kind: "shared" }),
        { mode: 0o600 },
      );
    }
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
          const db = new DatabaseSync(join(dir, "github.sqlite"));
          try {
            db.prepare("INSERT INTO bindings(conversation,login) VALUES (?,?)").run(
              "GH_acme_widget_3",
              "prior",
            );
          } finally {
            db.close();
          }
        }
        return decision !== "decline";
      });
    const result = await runOfficeCommand(["rebind-github"]);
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
  expect(await runOfficeCommand(["rebind-github"])).not.toBe(0);
  expect(user).not.toHaveBeenCalled();
});

describe("mikan office list", () => {
  test("prints each office key with its platform and conversation id", async () => {
    const stateDir = homeStateDir(tempRoot());
    const address = createOfficeAddress("slack", "C0123456789");
    new OfficeRegistry(stateDir).recordOffice(address);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(await runOfficeCommand(["list"])).toBe(0);
    expect(output).toHaveBeenCalledWith(`  ${officeKey(address)}  slack  C0123456789`);
  });

  test.each([["claim", "C123", "slack"], ["list", "extra"], ["rebind-github", "typed-login"], []])(
    "rejects removed or invalid subcommands: %j",
    async (...args) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await runOfficeCommand(args)).not.toBe(0);
    },
  );
});
