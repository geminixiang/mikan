import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { copyStableSqlite } from "../infrastructure/sqlite-snapshot.js";
import { descriptorDirectory } from "../infrastructure/directory-descriptor.js";
import {
  officeStateSubRoot,
  OFFICE_LOG_FILENAME,
  OFFICE_SESSIONS_FILENAME,
  isOfficeKey,
} from "./index.js";
import type { Office, OfficeScheduleScan, OfficeKey } from "./types.js";
import { basename, dirname, join } from "node:path";

function checkedDirectory(fd: number, expectIdentity?: string) {
  const stat = fstatSync(fd, { bigint: true });
  const identity = `${stat.dev}:${stat.ino}`;
  if (
    (expectIdentity !== undefined && expectIdentity !== identity) ||
    !stat.isDirectory() ||
    stat.uid !== BigInt(process.getuid!()) ||
    (stat.mode & 0o022n) !== 0n
  )
    throw new Error("Unsafe office directory");
  return { pinned: descriptorDirectory(fd), identity };
}
function openDirectory(path: string) {
  return openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
}
function underDirectory<T>(
  path: string,
  expectIdentity: string | undefined,
  consume: (pinned: string, identity: string) => T,
  open = openDirectory,
): T {
  const fd = open(path);
  try {
    const { pinned, identity } = checkedDirectory(fd, expectIdentity);
    return consume(pinned, identity);
  } finally {
    closeSync(fd);
  }
}
function pinEventDirectory(eventsDir: string, rootIdentity?: string) {
  const office = dirname(eventsDir),
    family = dirname(office),
    root = dirname(family);
  const levels = [basename(family), basename(office), basename(eventsDir)];
  return enterRegisteredDirectory((consume) => underDirectory(root, rootIdentity, consume), levels);
}
function enterRegisteredDirectory(
  enterRoot: <T>(consume: (root: string) => T) => T,
  levels: readonly string[],
) {
  const identities: (string | undefined)[] = [];
  return function enter<T>(
    consume: (dir: string) => T,
    create = false,
    openLeaf = openDirectory,
  ): T {
    function descend(parent: string, index: number): T {
      if (index === levels.length) return consume(parent);
      const child = join(parent, levels[index]!);
      if (create) mkdirSync(child, { recursive: true, mode: 0o700 });
      return underDirectory(
        child,
        identities[index],
        (pinned, id) => {
          identities[index] = id;
          return descend(pinned, index + 1);
        },
        index === levels.length - 1 ? openLeaf : openDirectory,
      );
    }
    return enterRoot((root) => descend(root, 0));
  };
}
class ScheduleLeafReadDenied {
  constructor(readonly error: unknown) {}
}
class UnsafeScheduleRecord extends Error {
  constructor(readonly reason: string) {
    super("Unsafe schedule record");
  }
}
function readScheduleLeaf<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "EACCES")
      throw new ScheduleLeafReadDenied(error);
    throw error;
  }
}
export function readOfficeSchedules(
  eventsDir: string,
  rootIdentity: string,
): OfficeScheduleScan<{ filename: string; file: ReturnType<typeof bindFile> }> {
  const enter = pinEventDirectory(eventsDir, rootIdentity);
  try {
    const scanDirectory = (dir: string) => {
      const records = [];
      const unsafe = [];
      let accessDenied = false;
      const entries = readScheduleLeaf(() => readdirSync(dir, { withFileTypes: true }));
      for (const entry of entries) {
        if (!entry.name.endsWith(".json")) continue;
        const path = join(eventsDir, entry.name);
        if (entry.isSymbolicLink()) unsafe.push({ path, reason: "symbolic link" });
        if (!entry.isFile()) continue;
        try {
          records.push({ filename: entry.name, file: bindFile(enter, entry.name) });
        } catch (error) {
          if ((error as NodeJS.ErrnoException | null)?.code === "EACCES") accessDenied = true;
          if (error instanceof UnsafeScheduleRecord) unsafe.push({ path, reason: error.reason });
        }
      }
      return { records, accessDenied, unsafe };
    };
    return enter(scanDirectory, false, (path) => readScheduleLeaf(() => openDirectory(path)));
  } catch (error) {
    if (error instanceof ScheduleLeafReadDenied) return { leafReadDenied: error.error };
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { records: [], accessDenied: false, unsafe: [] };
    throw error;
  }
}
export function scheduleDirectory(eventsDir: string, rootIdentity: string) {
  return recordsIn(pinEventDirectory(eventsDir, rootIdentity));
}
function recordsIn(enter: ReturnType<typeof pinEventDirectory>) {
  function read(name: string) {
    return bindFile(enter, name);
  }
  return {
    read,
    list() {
      try {
        return enter((dir) =>
          readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
            .map((entry) => entry.name),
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
    },
    publish(name: string, write: () => void) {
      enter(write, true);
      return read(name);
    },
  };
}
export function pinEventRecordRoot(fd: number) {
  let closed = false;
  function close() {
    if (!closed) {
      closed = true;
      closeSync(fd);
    }
  }
  try {
    checkedDirectory(fd);
  } catch (error) {
    close();
    throw error;
  }
  function enterRoot<T>(consume: (root: string) => T) {
    if (closed) throw new Error("Event installation closed");
    return consume(checkedDirectory(fd).pinned);
  }
  return {
    close,
    bind(office: Office) {
      const levels = officeStateSubRoot(office.key).split("/");
      if (levels.some((part) => !part || part === "." || part === ".."))
        throw new Error("Invalid office record root");
      return bindEventFiles(
        office,
        recordsIn(enterRegisteredDirectory(enterRoot, [...levels, "events"])),
      );
    },
  };
}
function bindEventFiles(office: Office, files: ReturnType<typeof recordsIn>) {
  return Object.freeze({
    address: office.address,
    list: files.list,
    read: files.read,
    publish(name: string, content: string, previous?: string) {
      const writer = office.bindScheduleRecord(name);
      return files.publish(name, () => {
        if (!previous) {
          writer.create(content);
          return;
        }
        if (files.read(name).identity !== previous)
          throw new Error("Schedule registration changed");
        writer.replace(content);
      });
    },
  });
}
function bindFile(under: ReturnType<typeof pinEventDirectory>, filename: string) {
  if (basename(filename) !== filename || !filename.endsWith(".json"))
    throw new Error("Invalid event filename");
  const enter = <T>(consume: (file: string) => T) => under((dir) => consume(join(dir, filename)));
  return enter((named) => {
    const fd = openSync(named, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (
        !before.isFile() ||
        before.uid !== BigInt(process.getuid!()) ||
        (before.mode & 0o022n) !== 0n ||
        before.nlink !== 1n
      )
        throw new UnsafeScheduleRecord(
          `mode ${(before.mode & 0o7777n).toString(8)}, uid ${before.uid}, links ${before.nlink}`,
        );
      const content = readFileSync(fd, "utf8");
      const matches = (path: string) => {
        const current = lstatSync(path, { bigint: true });
        return (
          current.dev === before.dev &&
          current.ino === before.ino &&
          current.ctimeNs === before.ctimeNs
        );
      };
      if (!matches(named)) throw new Error("Schedule record changed");
      return Object.freeze({
        content,
        size: Number(before.size),
        mtimeMs: Number(before.mtimeNs) / 1e6,
        registeredTime: new Date(Number(before.mtimeMs)).toISOString(),
        identity: `${before.dev}:${before.ino}:${before.ctimeNs}`,
        current() {
          try {
            return enter(matches);
          } catch {
            return false;
          }
        },
        retire() {
          try {
            enter((path) => {
              if (matches(path)) unlinkSync(path);
            });
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
        },
      });
    } finally {
      closeSync(fd);
    }
  });
}

function enterOfficeState(stateDir: string, identity: string, key: OfficeKey) {
  if (!isOfficeKey(key)) throw Error("Invalid office key");
  return enterRegisteredDirectory(
    (consume) => underDirectory(stateDir, identity, consume),
    officeStateSubRoot(key).split("/"),
  );
}
export function copyRegisteredSessions(
  stateDir: string,
  identity: string,
  key: OfficeKey,
  target: string,
) {
  const enter = enterOfficeState(stateDir, identity, key);
  let entered = false;
  try {
    return enter((dir) => {
      entered = true;
      return copyStableSqlite(join(dir, OFFICE_SESSIONS_FILENAME), target);
    });
  } catch (error) {
    if (!entered && error instanceof Error && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}
export function historyFootprint(stateDir: string, identity: string, key: OfficeKey) {
  const enter = enterOfficeState(stateDir, identity, key);
  try {
    return enter((dir) => {
      const size = (leaf: string) => {
        const stat = lstatSync(join(dir, leaf), { throwIfNoEntry: false });
        if (!stat) return undefined;
        if (
          !stat.isFile() ||
          stat.nlink !== 1 ||
          stat.uid !== process.getuid?.() ||
          stat.mode & 0o022 ||
          !Number.isSafeInteger(stat.size)
        )
          throw Error("Unsafe history file");
        return stat.size;
      };
      const chat = size(OFFICE_LOG_FILENAME);
      const db = size(OFFICE_SESSIONS_FILENAME);
      const sidecars = ["-wal", "-shm", "-journal"].reduce(
        (sum, suffix) => sum + (size(OFFICE_SESSIONS_FILENAME + suffix) ?? 0),
        0,
      );
      const total = (chat ?? 0) + (db ?? 0) + sidecars;
      if (!Number.isSafeInteger(total)) throw Error("History size exceeds safe integer range");
      return { chat, db, sidecars, total };
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return { chat: undefined, db: undefined, sidecars: 0, total: 0 };
    return undefined;
  }
}
