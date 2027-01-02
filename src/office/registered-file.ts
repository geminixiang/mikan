import { errorCode } from "../unknown-values.js";
import * as disk from "../infrastructure/directory-descriptor.js";
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { copyStableSqlite } from "../infrastructure/sqlite-snapshot.js";
import { officeFiles } from "./office-files.js";
import {
  officeStateSubRoot,
  OFFICE_LOG_FILENAME,
  OFFICE_SESSIONS_FILENAME,
  isOfficeKey,
  sameOffice,
} from "./index.js";
import type { Office, OfficeAddress, OfficeScheduleScan, OfficeKey, Workspace } from "./types.js";
import { basename, dirname, join } from "node:path";

function checkedDirectory(fd: number, expectIdentity?: string) {
  const stat = fstatSync(fd, { bigint: true });
  const identity = disk.inodeId(stat);
  if (
    (expectIdentity !== undefined && expectIdentity !== identity) ||
    !disk.safeStateDirectory(stat)
  )
    throw new Error("Unsafe office directory");
  return { pinned: disk.descriptorDirectory(fd), identity };
}
function underDirectory<T>(
  path: string,
  expectIdentity: string | undefined,
  consume: (pinned: string, identity: string) => T,
  open = disk.openDirectory,
): T {
  return disk.withDescriptor(open(path), (fd) => {
    const { pinned, identity } = checkedDirectory(fd, expectIdentity);
    return consume(pinned, identity);
  });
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
    openLeaf = disk.openDirectory,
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
        index === levels.length - 1 ? openLeaf : disk.openDirectory,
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
          if (error instanceof UnsafeScheduleRecord) unsafe.push({ path, reason: error.reason });
          else accessDenied = true;
        }
      }
      return { records, accessDenied, unsafe };
    };
    return enter(scanDirectory, false, (path) => readScheduleLeaf(() => disk.openDirectory(path)));
  } catch (error) {
    if (error instanceof ScheduleLeafReadDenied) return { leafReadDenied: error.error };
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { records: [], accessDenied: false, unsafe: [] };
    throw error;
  }
}
export function scheduleDirectory(eventsDir: string, rootIdentity: string, maxBytes?: number) {
  return recordsIn(pinEventDirectory(eventsDir, rootIdentity), maxBytes);
}
function recordsIn(enter: ReturnType<typeof pinEventDirectory>, maxBytes?: number) {
  function read(name: string) {
    return bindFile(enter, name, maxBytes);
  }
  function ifPresent<T>(consume: (dir: string) => T) {
    try {
      return enter(consume);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      return undefined;
    }
  }
  return {
    read,
    pinExisting() {
      ifPresent(() => {});
    },
    list() {
      return (
        ifPresent((dir) =>
          readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
            .map((entry) => entry.name),
        ) ?? []
      );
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
      const files = recordsIn(enterRegisteredDirectory(enterRoot, [...levels, "events"]));
      return Object.freeze({
        address: office.address,
        list: files.list,
        read: files.read,
        publish(name: string, content: string, previous?: string) {
          const write = scheduleRecordWriter(office, name);
          return files.publish(name, () => {
            if (previous && files.read(name).identity !== previous)
              throw new Error("Schedule registration changed");
            write(previous ? "writeAtomic" : "create", content);
          });
        },
      });
    },
  };
}
function scheduleRecordWriter(office: Office, name: string) {
  if (
    !name.endsWith(".json") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    name.includes("\0")
  )
    throw new Error("Invalid schedule record name");
  const ref = "events/" + name;
  return (mode: "create" | "writeAtomic", content: string) =>
    officeFiles(office).state[mode](ref, Buffer.from(content));
}
export function bindSchedulePublication(
  workspace: Workspace,
  registered: (office: OfficeAddress, installation: string) => boolean,
  open: typeof scheduleDirectory,
) {
  const identity = disk.inodeId(lstatSync(workspace.stateDir, { bigint: true }));
  return (
    lookup: (
      record: object,
    ) => { office: OfficeAddress; owner: string; peer: string; installation: string } | undefined,
  ) =>
    (record: object) => {
      const facts = lookup(record);
      if (
        !facts ||
        !facts.owner ||
        facts.owner !== facts.peer ||
        !registered(facts.office, facts.installation)
      )
        throw new Error("No live private schedule registration");
      const office = workspace.office(facts.office);
      office.ensure();
      const files = open(join(office.stateDir, "events"), identity);
      files.pinExisting();
      const verify = () => {
        const live = lookup(record);
        if (
          !live ||
          live.installation !== facts.installation ||
          !registered(office.address, live.installation) ||
          live.owner !== facts.owner ||
          live.peer !== facts.peer ||
          !sameOffice(live.office, office.address)
        )
          throw new Error("Schedule registration expired");
      };
      return Object.freeze({
        address: office.address,
        read(name: string) {
          verify();
          return files.read(name);
        },
        publish(name: string, content: string) {
          verify();
          const write = scheduleRecordWriter(office, name);
          return files.publish(name, () => write("create", content));
        },
      });
    };
}

function bindFile(
  under: ReturnType<typeof pinEventDirectory>,
  filename: string,
  maxBytes?: number,
) {
  if (basename(filename) !== filename || !filename.endsWith(".json"))
    throw new Error("Invalid event filename");
  const enter = <T>(consume: (file: string) => T) => under((dir) => consume(join(dir, filename)));
  return enter((named) =>
    disk.withReader(named, (fd) => {
      const before = fstatSync(fd, { bigint: true });
      if (!disk.safeStateFile(before))
        throw new UnsafeScheduleRecord(
          `mode ${(before.mode & 0o7777n).toString(8)}, uid ${before.uid}, links ${before.nlink}`,
        );
      if (maxBytes !== undefined && before.size > maxBytes) throw Error("Oversized input");
      const content = readFileSync(fd, "utf8");
      const identity = disk.fileVersion(before);
      const matches = (path: string) =>
        disk.fileVersion(lstatSync(path, { bigint: true })) === identity;
      if (!matches(named)) throw new Error("Schedule record changed");
      return Object.freeze({
        content,
        size: Number(before.size),
        mtimeMs: Number(before.mtimeNs) / 1e6,
        registeredTime: new Date(Number(before.mtimeMs)).toISOString(),
        identity,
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
    }),
  );
}

function enterOfficeState(stateDir: string, identity: string, key: OfficeKey) {
  if (!isOfficeKey(key)) throw Error("Invalid office key");
  return enterRegisteredDirectory(
    (consume) => underDirectory(stateDir, identity, consume),
    officeStateSubRoot(key).split("/"),
  );
}
export function copyRunJournal(stateDir: string, identity: string, target: string) {
  return underDirectory(stateDir, identity, (root) =>
    copyStableSqlite(join(root, "run-journal.sqlite"), target),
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
    if (!entered && errorCode(error) === "ENOENT") return false;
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
        if (!disk.safeStateFile(stat) || !Number.isSafeInteger(stat.size))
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
    if (errorCode(error) === "ENOENT")
      return { chat: undefined, db: undefined, sidecars: 0, total: 0 };
    return undefined;
  }
}
