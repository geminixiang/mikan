import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { pinOperatorInstallation } from "../env-manifest.js";
import { operatorInstallation } from "../office/operator-view.js";
import { bindOperatorList } from "../office/operator-view.js";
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

    const root = operatorInstallation(stateDir, pinOperatorInstallation);
    try {
      expect(runOfficeCommand(["list"], bindOperatorList(root.readRegistry))).toBe(0);
    } finally {
      root.close();
    }
    expect(output).toHaveBeenCalledWith(`  ${officeKey(address)}  slack  C0123456789`);
  });

  test("refuses to enumerate an installation owned by another UID", () => {
    const stateDir = homeStateDir(tempRoot());
    new OfficeRegistry(stateDir).recordOffice(createOfficeAddress("slack", "other-office"));
    const root = operatorInstallation(stateDir, pinOperatorInstallation);
    vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => runOfficeCommand(["list"], bindOperatorList(root.readRegistry))).toThrow(
        /operator installation/i,
      );
    } finally {
      root.close();
    }
    expect(output).not.toHaveBeenCalled();
  });

  test.each([["claim", "C123", "slack"], ["list", "extra"], []])(
    "rejects removed or invalid subcommands: %j",
    (...args) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(
        runOfficeCommand(args, () => {
          throw new Error("unexpected lookup");
        }),
      ).not.toBe(0);
    },
  );
});
