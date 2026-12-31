import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { assertStateMigrated, beginOnboarding } from "../env-manifest.js";
import { listRegisteredOffices, officeKey } from "../office/index.js";
import { createWorkspace } from "./workspace-fixture.js";

const beforeMkdir = vi.hoisted(() => vi.fn<(path: unknown) => void>());
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    mkdirSync(...args: Parameters<typeof fs.mkdirSync>) {
      beforeMkdir(args[0]);
      return fs.mkdirSync(...args);
    },
  };
});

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
  beforeMkdir.mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "mikan-state-migrated-"));
  chmodSync(root, 0o700);
  roots.push(root);
  return root;
}

interface Install {
  stateDir: string;
  workspace: string;
}

function paths(root = tempRoot()): Install {
  const stateDir = join(root, ".mikan");
  return { stateDir, workspace: join(stateDir, "workspace") };
}

function legacyInstall(ids: readonly string[] = RELEASED): Install {
  const install = paths();
  mkdirSync(install.workspace, { recursive: true, mode: 0o700 });
  const applied = ids.map((id) => ({ id, appliedAt: "2026-11-01T00:00:00.000Z" }));
  writeFileSync(join(install.stateDir, "migrations.json"), JSON.stringify({ applied }), {
    mode: 0o600,
  });
  return install;
}

function freshInstall(): Install {
  return freshInstallAt(paths());
}

function freshInstallAt(install: Install): Install {
  const onboarding = beginOnboarding(install.stateDir, install.workspace);
  onboarding.recordFreshBaseline();
  onboarding.release();
  return install;
}

const admit = ({ stateDir, workspace }: Install) =>
  assertStateMigrated(stateDir, workspace, () => listRegisteredOffices(stateDir).map(officeKey));

function legacyInstallWithConversation(conversationId: string): Install {
  const install = legacyInstall();
  createWorkspace({ root: install.workspace, stateDir: install.stateDir })
    .office({ platform: "slack", conversationId })
    .ensure();
  return install;
}

describe("startup admits only state it can prove was migrated", () => {
  test("no state directory: points to mikan onboard", () => {
    const install = paths();

    expect(() => admit(install)).toThrow("run `mikan onboard` first");
    expect(existsSync(install.stateDir)).toBe(false);
  });

  test("existing state without a migration record: points to the 1.8.x upgrade", () => {
    const install = paths();
    mkdirSync(install.stateDir, { mode: 0o700 });

    expect(() => admit(install)).toThrow(UPGRADE);
  });

  test("a record missing one released step: points to the 1.8.x upgrade", () => {
    expect(() => admit(legacyInstall(RELEASED.slice(0, -1)))).toThrow(UPGRADE);
  });

  test("a malformed record refuses to start", () => {
    const install = legacyInstall();
    writeFileSync(join(install.stateDir, "migrations.json"), "{");

    expect(() => admit(install)).toThrow(/Invalid migration record/);
  });

  test("a complete 1.8.x record starts, retired extra IDs included", () => {
    expect(() => admit(legacyInstall(["0002-retired", ...RELEASED]))).not.toThrow();
  });

  test("a fresh 2.0 baseline starts with the workspace onboarding created", () => {
    expect(() => admit(freshInstall())).not.toThrow();
  });
});

describe("startup reads the record without following or trusting the filesystem", () => {
  test("a record that links to another installation's record is refused", () => {
    const other = legacyInstall();
    const install = paths();
    mkdirSync(install.stateDir, { mode: 0o700 });
    symlinkSync(join(other.stateDir, "migrations.json"), join(install.stateDir, "migrations.json"));

    expect(() => admit(install)).toThrow(/symbolic link/);
  });

  test("a state directory that is a link is refused", () => {
    const other = legacyInstall();
    const install = paths();
    symlinkSync(other.stateDir, install.stateDir);

    expect(() => admit(install)).toThrow(/not a symbolic link/);
  });

  test("a record readable by other users is refused", () => {
    const install = legacyInstall();
    chmodSync(join(install.stateDir, "migrations.json"), 0o644);

    expect(() => admit(install)).toThrow(/not private/);
  });

  test("a record that is not a regular file is refused", () => {
    const install = paths();
    mkdirSync(join(install.stateDir, "migrations.json"), { recursive: true, mode: 0o700 });

    expect(() => admit(install)).toThrow(/regular file/);
  });

  test("an oversized record is refused", () => {
    const install = legacyInstall();
    writeFileSync(join(install.stateDir, "migrations.json"), " ".repeat(64 * 1024 + 1));

    expect(() => admit(install)).toThrow(/at most/);
  });

  test("a state directory swapped after admission stops startup before intake", () => {
    const install = legacyInstall();
    const fence = admit(install);
    expect(() => fence.assertUnchanged()).not.toThrow();

    renameSync(install.stateDir, `${install.stateDir}.old`);
    legacyInstall();
    mkdirSync(install.stateDir, { mode: 0o700 });

    expect(() => fence.assertUnchanged()).toThrow(/replaced/);
  });
});

describe("a state and workspace pair must belong to one installation", () => {
  test.each([[42], [""], [null], [{ id: "x" }]])(
    "a fresh record whose installation ID is %j refuses startup instead of skipping the workspace check",
    (installation) => {
      const install = freshInstall();
      const path = join(install.stateDir, "migrations.json");
      const record = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...record, installation }), { mode: 0o600 });

      expect(() => admit(install)).toThrow(/Invalid installation ID/);
    },
  );

  test("guards against operator mistakes, not a same-user adversary racing onboarding or startup", () => {
    const install = freshInstall();
    const elsewhere = join(tempRoot(), "workspace");
    mkdirSync(elsewhere, { mode: 0o700 });

    expect(() => admit({ ...install, workspace: elsewhere })).toThrow(/does not belong/);
  });

  test("a migrated 1.8 state cannot adopt another installation's marked workspace", () => {
    const legacy = legacyInstall();
    const fresh = freshInstall();
    expect(() => admit({ ...legacy, workspace: fresh.workspace })).toThrow(/does not belong/);
    expect(() => admit(legacy)).not.toThrow();
    expect(() => admit(fresh)).not.toThrow();
  });

  test("a missing legacy workspace cannot silently become an empty replacement", () => {
    const install = legacyInstall();
    rmSync(install.workspace, { recursive: true });
    expect(() => admit(install)).toThrow(/directory/);
    expect(existsSync(install.workspace)).toBe(false);
  });

  test("a migrated 1.8 state refuses an existing empty directory in place of its workspace", () => {
    const install = legacyInstallWithConversation("C123");
    const empty = join(tempRoot(), "workspace");
    mkdirSync(empty, { mode: 0o700 });

    expect(() => admit({ ...install, workspace: empty })).toThrow(/does not belong/);
    expect(readdirSync(empty)).toEqual([]);
    expect(() => admit(install)).not.toThrow();
  });

  test("a migrated 1.8 state refuses another 1.8 installation's unmarked workspace", () => {
    const install = legacyInstallWithConversation("C123");
    const other = legacyInstallWithConversation("C999");

    expect(() => admit({ ...install, workspace: other.workspace })).toThrow(/does not belong/);
    expect(() => admit(other)).not.toThrow();
  });

  test("a migrated 1.8 workspace is admitted while any registered conversation directory remains", () => {
    const install = legacyInstallWithConversation("C123");
    const removed = createWorkspace({ root: install.workspace, stateDir: install.stateDir }).office(
      {
        platform: "slack",
        conversationId: "C456",
      },
    );
    removed.ensure();
    rmSync(removed.dir, { recursive: true });

    expect(() => admit(install)).not.toThrow();
  });

  test("a legacy workspace swapped after admission stops intake", () => {
    const install = legacyInstall();
    const fence = admit(install);
    renameSync(install.workspace, install.workspace + "-old");
    mkdirSync(install.workspace, { mode: 0o700 });
    expect(() => fence.assertUnchanged()).toThrow(/replaced/);
  });

  test("a fresh baseline paired with a legacy workspace is refused", () => {
    const install = freshInstall();
    const legacyWorkspace = join(tempRoot(), "workspace");
    mkdirSync(join(legacyWorkspace, "C123"), { recursive: true });

    expect(() => admit({ ...install, workspace: legacyWorkspace })).toThrow(/does not belong/);
  });

  test("a fresh baseline paired with another fresh installation's workspace is refused", () => {
    const install = freshInstall();
    const other = freshInstall();

    expect(() => admit({ ...install, workspace: other.workspace })).toThrow(/does not belong/);
  });

  test("onboarding into an existing workspace records no baseline", () => {
    const install = paths();
    mkdirSync(join(install.workspace, "C123"), { recursive: true, mode: 0o700 });
    rmSync(install.stateDir, { recursive: true, force: true });
    const workspace = join(tempRoot(), "workspace");
    mkdirSync(workspace, { mode: 0o700 });
    const onboarding = beginOnboarding(install.stateDir, workspace);
    onboarding.recordFreshBaseline();
    onboarding.release();

    expect(() => admit({ ...install, workspace })).toThrow(UPGRADE);
  });
});

describe("only a state directory this onboarding created gets the baseline", () => {
  test("the baseline names every released step as a fresh 2.0 baseline", () => {
    const install = freshInstall();

    const record = JSON.parse(readFileSync(join(install.stateDir, "migrations.json"), "utf8"));
    expect(record.applied.map((entry: { id: string }) => entry.id)).toEqual(RELEASED);
    expect(
      record.applied.every((entry: { note: string }) => entry.note === "baseline: fresh 2.0.0"),
    ).toBe(true);
  });

  test.each([
    ["empty", () => {}],
    ["holding settings", (dir: string) => writeFileSync(join(dir, "settings.json"), "{}")],
    ["holding vaults", (dir: string) => mkdirSync(join(dir, "vaults"))],
    ["holding offices", (dir: string) => writeFileSync(join(dir, "office-registry.json"), "{}")],
  ])("a directory that already existed, %s, never gets one", (_case, populate) => {
    const install = paths();
    mkdirSync(install.stateDir, { mode: 0o700 });
    populate(install.stateDir);
    const onboarding = beginOnboarding(install.stateDir, install.workspace);
    onboarding.recordFreshBaseline();
    onboarding.release();

    expect(existsSync(join(install.stateDir, "migrations.json"))).toBe(false);
    expect(() => admit(install)).toThrow(UPGRADE);
  });

  test("onboarding can still configure a migrated pair without rewriting its record", () => {
    const { stateDir, workspace } = legacyInstall();
    const record = join(stateDir, "migrations.json");
    const before = readFileSync(record);
    const setup = beginOnboarding(stateDir, workspace, () => []);
    setup.recordFreshBaseline();
    setup.release();
    expect(readFileSync(record)).toEqual(before);
    expect(readdirSync(workspace)).toEqual([]);
  });

  test("a concurrent first run cannot acquire the lock after mkdir and before initialization", () => {
    const { stateDir, workspace } = paths();
    mkdirSync(stateDir, { mode: 0o700 });
    expect(() => beginOnboarding(stateDir, workspace, () => [])).toThrow(UPGRADE);
    expect(readdirSync(stateDir)).toEqual([]);
  });

  test("onboarding rejects an unmarked pair with no matching registered conversations", () => {
    const { stateDir } = legacyInstallWithConversation("C123");
    const { workspace } = legacyInstallWithConversation("C456");
    expect(() =>
      beginOnboarding(stateDir, workspace, () => listRegisteredOffices(stateDir).map(officeKey)),
    ).toThrow(/does not belong/);
    expect(existsSync(join(stateDir, ".onboarding.lock"))).toBe(false);
  });

  test.each(["EACCES", "competing directory"])(
    "a custom workspace failure leaves state available for retry: %s",
    async (cause) => {
      const install = paths();
      const work = join(tempRoot(), "work");
      const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
      beforeMkdir.mockImplementation((path) => {
        if (path !== work) return;
        if (cause === "EACCES") throw Object.assign(Error("EACCES"), { code: "EACCES" });
        fs.mkdirSync(work, { mode: 0o700 });
        writeFileSync(join(work, "keep"), "existing");
      });
      expect(() => beginOnboarding(install.stateDir, work, () => [])).toThrow(
        /EACCES|already exists/,
      );
      if (cause !== "EACCES") expect(readdirSync(work)).toEqual(["keep"]);
      expect(existsSync(install.stateDir)).toBe(false);
      const retry = beginOnboarding(install.stateDir, install.workspace, () => []);
      retry.recordFreshBaseline();
      retry.release();
      admit(install).close();
    },
  );

  test("concurrent wizards with different workspaces leave the losing directory untouched", () => {
    const winner = paths();
    const other = join(tempRoot(), "custom");
    beforeMkdir.mockImplementation((path) => {
      if (path !== winner.stateDir) return;
      beforeMkdir.mockReset();
      freshInstallAt(winner);
    });
    expect(() => beginOnboarding(winner.stateDir, other, () => [])).toThrow(/Another installation/);
    expect(readdirSync(other)).toEqual([]);
    admit(winner).close();
    expect(() => admit({ stateDir: winner.stateDir, workspace: other })).toThrow(/does not belong/);
  });

  test("a replaced state cannot acquire the validated installation's lock", () => {
    const { stateDir, workspace } = legacyInstall();
    expect(() =>
      beginOnboarding(stateDir, workspace, () => {
        renameSync(stateDir, stateDir + "-old");
        mkdirSync(stateDir, { mode: 0o700 });
        return [];
      }),
    ).toThrow(/replaced|removed/);
    expect(readdirSync(stateDir)).toEqual([]);
  });

  test("a second onboarding of the same directory is refused while the first runs", () => {
    const install = paths();
    const first = beginOnboarding(install.stateDir, install.workspace);

    expect(() => beginOnboarding(install.stateDir, install.workspace)).toThrow(
      /Another onboarding/,
    );
    first.release();
  });

  test("startup refuses while onboarding runs, and admits the result afterwards", () => {
    const install = paths();
    const onboarding = beginOnboarding(install.stateDir, install.workspace);
    expect(() => admit(install)).toThrow(/Onboarding is in progress/);

    onboarding.recordFreshBaseline();
    expect(() => admit(install)).toThrow(/Onboarding is in progress/);

    onboarding.release();
    expect(() => admit(install)).not.toThrow();
  });

  test("a state directory replaced during the wizard gets nothing", () => {
    const install = paths();
    const onboarding = beginOnboarding(install.stateDir, install.workspace);
    renameSync(install.stateDir, `${install.stateDir}.moved`);
    mkdirSync(install.workspace, { recursive: true, mode: 0o700 });

    expect(() => onboarding.recordFreshBaseline()).toThrow(/replaced|removed/);
    expect(existsSync(join(install.stateDir, "migrations.json"))).toBe(false);
  });

  test("a record published by someone else during the wizard is never replaced", () => {
    const install = paths();
    const onboarding = beginOnboarding(install.stateDir, install.workspace);
    const competing = JSON.stringify({ applied: [{ id: RELEASED[0], appliedAt: "x" }] });
    writeFileSync(join(install.stateDir, "migrations.json"), competing, { mode: 0o600 });

    expect(() => onboarding.recordFreshBaseline()).toThrow(/EEXIST/);
    onboarding.release();
    expect(readFileSync(join(install.stateDir, "migrations.json"), "utf8")).toBe(competing);
    expect(() => admit(install)).toThrow(UPGRADE);
  });
});

describe("every ancestor of the state and workspace roots must be trusted", () => {
  function underParent(mode: number): string {
    const parent = join(tempRoot(), "shared");
    mkdirSync(parent, { mode: 0o700 });
    chmodSync(parent, mode);
    return parent;
  }

  test.each([
    ["group-writable", 0o770],
    ["world-writable", 0o777],
  ])("a state root under a %s parent without the sticky bit is refused", (_case, mode) => {
    const parent = underParent(0o700);
    const install = {
      stateDir: join(parent, ".mikan"),
      workspace: join(parent, ".mikan", "workspace"),
    };
    freshInstallAt(install);
    chmodSync(parent, mode);

    expect(() => admit(install)).toThrow(parent);
  });

  test("a workspace under a group-writable parent without the sticky bit is refused", () => {
    const install = legacyInstall();
    const parent = underParent(0o770);
    const workspace = join(parent, "workspace");
    mkdirSync(workspace, { mode: 0o700 });

    expect(() => admit({ ...install, workspace })).toThrow(parent);
  });

  test("a world-writable parent with the sticky bit is accepted", () => {
    const parent = underParent(0o1777);
    const install = {
      stateDir: join(parent, ".mikan"),
      workspace: join(parent, ".mikan", "workspace"),
    };
    freshInstallAt(install);

    expect(() => admit(install)).not.toThrow();
  });

  test("onboarding under an untrusted parent creates nothing and names the parent", () => {
    const parent = underParent(0o777);
    const stateDir = join(parent, ".mikan");

    expect(() => beginOnboarding(stateDir, join(stateDir, "workspace"))).toThrow(parent);
    expect(existsSync(stateDir)).toBe(false);
  });

  test("onboarding refuses an explicit workspace under an untrusted parent", () => {
    const install = paths();
    const parent = underParent(0o770);

    expect(() => beginOnboarding(install.stateDir, join(parent, "workspace"))).toThrow(parent);
    expect(existsSync(join(parent, "workspace"))).toBe(false);
  });
});
