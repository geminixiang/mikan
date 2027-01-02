import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  rmdirSync,
  rmSync,
  chmodSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { officeDir } from "../office/index.js";
import { createOfficeAddress, OfficeRegistry } from "../office/index.js";
import { createWorkspace, writableRegistry } from "./workspace-fixture.js";

const beforeOwnerWrite = vi.hoisted(() => vi.fn<() => void>());
const beforeOwnerUnlink = vi.hoisted(() => vi.fn<(path: string) => void>());
const beforeRmdir = vi.hoisted(() => vi.fn<() => void>());
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    unlinkSync(path: string) {
      if (path.endsWith("/owner")) beforeOwnerUnlink(path);
      fs.unlinkSync(path);
    },
    rmdirSync(path: string) {
      if (path.endsWith("/.office-registry.lock")) beforeRmdir();
      fs.rmdirSync(path);
    },
    writeFileSync(...args: Parameters<typeof fs.writeFileSync>) {
      if (typeof args[0] === "string" && args[0].endsWith("/owner")) beforeOwnerWrite();
      fs.writeFileSync(...args);
    },
  };
});

const temporaryDirectories: string[] = [];

function throwRegistryWriteFailure(): never {
  throw new Error("injected registry write failure");
}

function makeFixture(): {
  root: string;
  stateDir: string;
  workspaceRoot: string;
  sourceDir: string;
  rawConversationId: string;
} {
  const root = join(tmpdir(), `mikan-office-registry-${Date.now()}-${Math.random()}`);
  const stateDir = join(root, "state");
  const workspaceRoot = join(root, "workspace");
  const sourceDir = join(workspaceRoot, "C123");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
  temporaryDirectories.push(root);
  return { root, stateDir, workspaceRoot, sourceDir, rawConversationId: "C123" };
}

afterEach(() => {
  beforeOwnerWrite.mockReset();
  beforeOwnerUnlink.mockReset();
  beforeRmdir.mockReset();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("OfficeRegistry", () => {
  test.each(["workspace", "owner", "extra"])(
    "stale lock recovery preserves unrelated %s contents",
    (name) => {
      const { stateDir } = makeFixture();
      const lock = join(stateDir, ".office-registry.lock");
      mkdirSync(lock);
      if (name === "extra") writeFileSync(join(lock, "owner"), "invalid");
      const file = join(lock, name);
      writeFileSync(file, "keep");
      const old = new Date(Date.now() - 120_000);
      utimesSync(lock, old, old);
      expect(() =>
        writableRegistry(stateDir, { lockTimeoutMs: 0 }).recordOffice(
          createOfficeAddress("slack", "C123"),
        ),
      ).toThrow(/registry lock/);
      expect(readFileSync(file, "utf8")).toBe("keep");
      expect(existsSync(join(stateDir, "office-registry.json"))).toBe(false);
    },
  );

  test.each(["0123456789abcdef\n", "0123456789abcdef", "0123", ""])(
    "a legacy lease with suffix %j is reclaimed only when its owner is gone",
    (suffix) => {
      const { stateDir } = makeFixture();
      const lock = join(stateDir, ".office-registry.lock");
      mkdirSync(lock);
      writeFileSync(join(lock, "owner"), `123:${suffix}`);
      const check = vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      try {
        check.mockReturnValueOnce(true);
        const registry = writableRegistry(stateDir, { lockTimeoutMs: 0 });
        const address = createOfficeAddress("slack", "C123");
        expect(() => registry.recordOffice(address)).toThrow(
          /Timed out acquiring office registry lock/,
        );
        registry.recordOffice(address);
        expect(check).toHaveBeenCalledWith(123, 0);
        expect(existsSync(lock)).toBe(false);
      } finally {
        check.mockRestore();
      }
    },
  );

  test("a delayed stale rmdir cannot remove a fresh claim before owner publication", () => {
    const { stateDir } = makeFixture();
    const lock = join(stateDir, ".office-registry.lock");
    mkdirSync(lock);
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    beforeOwnerWrite.mockImplementationOnce(() => {
      if (existsSync(lock)) rmdirSync(lock);
    });
    writableRegistry(stateDir).recordOffice(createOfficeAddress("slack", "C123"));
    expect(beforeOwnerWrite).toHaveBeenCalledOnce();
    expect(writableRegistry(stateDir).getOffices()).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);
  });

  test("two cleaners see the dead owner but the delayed unlink cannot reach the new owner", () => {
    const { stateDir } = makeFixture();
    const owner = join(stateDir, ".office-registry.lock", "owner");
    mkdirSync(join(stateDir, ".office-registry.lock"));
    writeFileSync(owner, "123:0123456789abcdef\n");
    const check = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    beforeOwnerUnlink.mockImplementationOnce((stalePath) => {
      const second = new OfficeRegistry(stateDir, {
        write: (content) => {
          expect(check).toHaveBeenCalledTimes(2);
          const fresh = readFileSync(owner, "utf8");
          expect(() => unlinkSync(stalePath)).toThrow(/ENOENT/);
          expect(readFileSync(owner, "utf8")).toBe(fresh);
          writeFileSync(join(stateDir, "office-registry.json"), content, { mode: 0o600 });
        },
      });
      second.recordOffice(createOfficeAddress("slack", "C456"));
    });
    try {
      const first = writableRegistry(stateDir);
      first.recordOffice(createOfficeAddress("slack", "C123"));
      expect(first.getOffices()).toHaveLength(2);
    } finally {
      check.mockRestore();
    }
  });

  test("a contender publishing just before stale rmdir keeps its fresh owner", () => {
    const { stateDir } = makeFixture();
    const lock = join(stateDir, ".office-registry.lock");
    mkdirSync(lock);
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    const fresh = `${process.pid}:abcdef0123456789\n`;
    beforeRmdir.mockImplementationOnce(() => {
      rmdirSync(lock);
      const staged = join(stateDir, "other");
      mkdirSync(staged);
      writeFileSync(join(staged, "owner"), fresh);
      renameSync(staged, lock);
    });
    const registry = writableRegistry(stateDir, { lockTimeoutMs: 0 });
    expect(() => registry.recordOffice(createOfficeAddress("slack", "C123"))).toThrow(
      /Timed out acquiring office registry lock/,
    );
    expect(readFileSync(join(lock, "owner"), "utf8")).toBe(fresh);
    expect(existsSync(join(stateDir, "office-registry.json"))).toBe(false);
  });

  test("an interrupted legacy claim with an empty owner recovers only after its grace period", () => {
    const { stateDir } = makeFixture();
    const lock = join(stateDir, ".office-registry.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), "");
    const registry = writableRegistry(stateDir, { lockTimeoutMs: 0 });
    const address = createOfficeAddress("slack", "C123");
    expect(() => registry.recordOffice(address)).toThrow(
      /Timed out acquiring office registry lock/,
    );
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    registry.recordOffice(address);
    expect(existsSync(lock)).toBe(false);
  });

  test("an abandoned empty lock can still be reclaimed", () => {
    const { stateDir } = makeFixture();
    const lock = join(stateDir, ".office-registry.lock");
    mkdirSync(lock);
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    writableRegistry(stateDir).recordOffice(createOfficeAddress("slack", "C123"));
    expect(existsSync(lock)).toBe(false);
  });

  test.each(["owner", "extra"])("release reports and preserves foreign %s data", (name) => {
    const { stateDir } = makeFixture();
    const file = join(stateDir, ".office-registry.lock", name);
    const registry = new OfficeRegistry(stateDir, { write: () => writeFileSync(file, "keep") });
    expect(() => registry.recordOffice(createOfficeAddress("slack", "C123"))).toThrow(
      /registry lock/,
    );
    expect(readFileSync(file, "utf8")).toBe("keep");
  });

  test("does not reclaim an old lock while its owner process is alive", () => {
    const fixture = makeFixture();
    const lockDir = join(fixture.stateDir, ".office-registry.lock");
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, "owner"), `${process.pid}:active\n`);
    const old = new Date(Date.now() - 120_000);
    utimesSync(lockDir, old, old);

    expect(() =>
      writableRegistry(fixture.stateDir, { lockTimeoutMs: 50 }).recordOffice(
        createOfficeAddress("slack", "C123"),
      ),
    ).toThrow(/Timed out acquiring office registry lock/);
    expect(existsSync(lockDir)).toBe(true);
  });

  test("failed writes leave memory and disk unchanged", () => {
    const fixture = makeFixture();
    const registry = writableRegistry(fixture.stateDir);
    const before = registry.getOffices();
    const failing = new OfficeRegistry(fixture.stateDir, {
      write: throwRegistryWriteFailure,
    });

    expect(() => failing.recordOffice(createOfficeAddress("slack", "C123"))).toThrow(
      /injected registry write failure/,
    );
    expect(failing.getOffices()).toEqual(before);
    expect(writableRegistry(fixture.stateDir).getOffices()).toEqual(before);
  });

  test("records offices idempotently and separates platforms sharing a raw id", () => {
    const fixture = makeFixture();
    const registry = writableRegistry(fixture.stateDir);
    const discord = createOfficeAddress("discord", "900100");
    const telegram = createOfficeAddress("telegram", "900100");

    const first = registry.recordOffice(discord);
    const again = registry.recordOffice(discord);
    registry.recordOffice(telegram);

    expect(again).toEqual(first);
    expect(registry.getOffices()).toHaveLength(2);
    const reloaded = writableRegistry(fixture.stateDir);
    expect(
      reloaded
        .getOffices()
        .map((record) => record.platform)
        .toSorted(),
    ).toEqual(["discord", "telegram"]);
  });

  test("rejects a registry file with duplicate office records", () => {
    const fixture = makeFixture();
    writableRegistry(fixture.stateDir).recordOffice(createOfficeAddress("slack", "C123"));
    const path = join(fixture.stateDir, "office-registry.json");
    const state = JSON.parse(readFileSync(path, "utf-8")) as { offices: unknown[] };
    state.offices.push(state.offices[0]);
    writeFileSync(path, JSON.stringify(state));

    expect(() => writableRegistry(fixture.stateDir)).toThrow(/Duplicate office record/);
  });

  test("a registry writable by other users cannot authorize recovery", () => {
    const fixture = makeFixture();
    writableRegistry(fixture.stateDir).recordOffice(createOfficeAddress("slack", "C1"));
    chmodSync(join(fixture.stateDir, "office-registry.json"), 0o666);
    expect(() => writableRegistry(fixture.stateDir)).toThrow(/registry/i);
  });
  test("rejects a truncated (torn) registry file instead of starting empty", () => {
    const fixture = makeFixture();
    writableRegistry(fixture.stateDir).recordOffice(createOfficeAddress("slack", "C123"));
    const path = join(fixture.stateDir, "office-registry.json");
    const raw = readFileSync(path, "utf-8");
    writeFileSync(path, raw.slice(0, raw.length / 2));

    expect(() => writableRegistry(fixture.stateDir)).toThrow(/Invalid office registry JSON/);
  });

  test("rejects unknown registry versions and malformed shapes", () => {
    const fixture = makeFixture();
    const path = join(fixture.stateDir, "office-registry.json");

    writeFileSync(path, JSON.stringify({ version: 2, offices: [] }));
    expect(() => writableRegistry(fixture.stateDir)).toThrow(/Invalid office registry at/);

    writeFileSync(path, JSON.stringify({ version: 1, offices: "slack" }));
    expect(() => writableRegistry(fixture.stateDir)).toThrow(/Invalid office registry at/);

    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        offices: [{ platform: "matrix", conversationId: "C1", recordedAt: "2026-01-01" }],
      }),
    );
    expect(() => writableRegistry(fixture.stateDir)).toThrow(/Unsupported platform/);
  });

  test("ignores fields that only prerelease registries wrote", () => {
    const fixture = makeFixture();
    const office = { platform: "slack", conversationId: "C123", recordedAt: "2026-01-01" };
    writeFileSync(
      join(fixture.stateDir, "office-registry.json"),
      JSON.stringify({
        version: 1,
        enabledPlatforms: ["slack"],
        offices: [office],
        migrations: [],
      }),
    );

    expect(writableRegistry(fixture.stateDir).getOffices()).toEqual([office]);
  });

  describe("office.ensure()", () => {
    test("registers the office, creates its directory, and stays idempotent", () => {
      const fixture = makeFixture();
      const office = createWorkspace({
        root: fixture.workspaceRoot,
        stateDir: fixture.stateDir,
      }).office(createOfficeAddress("slack", "C900"));

      const dir = office.ensure();

      expect(dir).toBe(office.dir);
      expect(dir).toBe(officeDir(fixture.workspaceRoot, office.address));
      expect(existsSync(dir)).toBe(true);
      expect(office.ensure()).toBe(dir);
      const registry = writableRegistry(fixture.stateDir);
      expect(registry.getOffices()).toContainEqual(
        expect.objectContaining({ platform: "slack", conversationId: "C900" }),
      );
    });

    test("fails closed when the office path is a symlink", () => {
      const fixture = makeFixture();
      const office = createWorkspace({
        root: fixture.workspaceRoot,
        stateDir: fixture.stateDir,
      }).office(createOfficeAddress("slack", "C901"));
      mkdirSync(fixture.workspaceRoot, { recursive: true });
      symlinkSync(fixture.root, office.dir);

      expect(() => office.ensure()).toThrow(/regular non-symlink directory/);
    });
  });
});
