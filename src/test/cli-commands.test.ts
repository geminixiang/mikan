import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runOfficeCommand } from "../cli/office.js";
import { createOfficeAddress, officeKey, OfficeRegistry } from "../office/index.js";

const roots: string[] = [];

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

describe("mikan office list", () => {
  test("prints each office key with its platform and conversation id", () => {
    const stateDir = homeStateDir(tempRoot());
    const address = createOfficeAddress("slack", "C0123456789");
    new OfficeRegistry(stateDir).recordOffice(address);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(runOfficeCommand(["list"])).toBe(0);
    expect(output).toHaveBeenCalledWith(`  ${officeKey(address)}  slack  C0123456789`);
  });

  test.each([["claim", "C123", "slack"], ["list", "extra"], []])(
    "rejects removed or invalid subcommands: %j",
    (...args) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(runOfficeCommand(args)).not.toBe(0);
    },
  );
});
