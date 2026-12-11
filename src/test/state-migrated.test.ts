import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { assertStateMigrated, claimFreshStateDir, recordFreshBaseline } from "../env-manifest.js";

const RELEASED = [
  "0001-office-layout",
  "0003-conversation-settings",
  "0005-workspace-events",
  "0006-sandbox-containers",
  "0007-models-json",
  "0008-office-sessions",
  "0009-sessions-sqlite",
  "0012-legacy-office-files",
  "0013-session-usage",
  "0014-office-log-repair",
  "0015-host-owned-office-state",
];
const UPGRADE = "upgrade to 1.8.x, run `mikan migrate`, then follow UPGRADE-2.0.0";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "mikan-state-migrated-"));
  roots.push(root);
  return root;
}

function writeRecord(stateDir: string, ids: readonly string[]): void {
  mkdirSync(stateDir, { recursive: true });
  const applied = ids.map((id) => ({ id, appliedAt: "2026-11-01T00:00:00.000Z" }));
  writeFileSync(join(stateDir, "migrations.json"), JSON.stringify({ applied }));
}

describe("startup refuses state 2.0 cannot read", () => {
  test("no state directory: points to mikan onboard", () => {
    const stateDir = join(tempRoot(), ".mikan");

    expect(() => assertStateMigrated(stateDir)).toThrow("run `mikan onboard` first");
    expect(existsSync(stateDir)).toBe(false);
  });

  test("existing state without a migration record: points to the 1.8.x upgrade", () => {
    const stateDir = tempRoot();
    writeFileSync(join(stateDir, "settings.json"), "{}");

    expect(() => assertStateMigrated(stateDir)).toThrow(UPGRADE);
  });

  test("an empty existing directory is not proof of a fresh install", () => {
    expect(() => assertStateMigrated(tempRoot())).toThrow(UPGRADE);
  });

  test("a record missing one released step: points to the 1.8.x upgrade", () => {
    const stateDir = tempRoot();
    writeRecord(stateDir, RELEASED.slice(0, -1));

    expect(() => assertStateMigrated(stateDir)).toThrow(UPGRADE);
  });

  test("a malformed record refuses to start", () => {
    const stateDir = tempRoot();
    writeFileSync(join(stateDir, "migrations.json"), "{");

    expect(() => assertStateMigrated(stateDir)).toThrow(/Invalid migration record/);
  });

  test("a 1.8.x record with every released step starts, retired extra IDs included", () => {
    const stateDir = tempRoot();
    writeRecord(stateDir, ["0002-retired", ...RELEASED]);

    expect(() => assertStateMigrated(stateDir)).not.toThrow();
  });
});

describe("a fresh 2.0 install records the baseline only for a directory it created", () => {
  test("an absent directory is created and gets the baseline", () => {
    const stateDir = join(tempRoot(), ".mikan");
    const claim = claimFreshStateDir(stateDir);
    expect(claim).toBeDefined();
    expect(existsSync(stateDir)).toBe(true);

    recordFreshBaseline(claim!);

    const record = JSON.parse(readFileSync(join(stateDir, "migrations.json"), "utf8"));
    expect(record.applied.map((entry: { id: string }) => entry.id)).toEqual(RELEASED);
    expect(
      record.applied.every((entry: { note: string }) => entry.note === "baseline: fresh 2.0.0"),
    ).toBe(true);
    expect(() => assertStateMigrated(stateDir)).not.toThrow();
  });

  test("an existing empty directory is claimed", () => {
    expect(claimFreshStateDir(tempRoot())).toBeDefined();
  });

  test.each([
    ["settings", (dir: string) => writeFileSync(join(dir, "settings.json"), "{}")],
    ["vaults", (dir: string) => mkdirSync(join(dir, "vaults"))],
    ["offices", (dir: string) => writeFileSync(join(dir, "office-registry.json"), "{}")],
  ])("a directory that already holds %s is never claimed", (_case, populate) => {
    const stateDir = tempRoot();
    populate(stateDir);

    expect(claimFreshStateDir(stateDir)).toBeUndefined();
    expect(() => assertStateMigrated(stateDir)).toThrow(UPGRADE);
  });

  test("a claim is spent once and cannot be forged", () => {
    const claim = claimFreshStateDir(join(tempRoot(), ".mikan"))!;
    recordFreshBaseline(claim);

    expect(() => recordFreshBaseline(claim)).toThrow();
    expect(() => recordFreshBaseline({ ...claim })).toThrow();
  });
});
