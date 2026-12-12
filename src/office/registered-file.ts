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
import type { Office } from "./types.js";
import { basename, dirname, join } from "node:path";

function underDirectory<T>(
  path: string,
  expectIdentity: string | undefined,
  consume: (pinned: string, identity: string) => T,
): T {
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
  try {
    const stat = fstatSync(fd, { bigint: true });
    const identity = `${stat.dev}:${stat.ino}`;
    if (
      (expectIdentity !== undefined && expectIdentity !== identity) ||
      stat.uid !== BigInt(process.getuid!()) ||
      (stat.mode & 0o022n) !== 0n
    )
      throw new Error("Unsafe schedule directory");
    const pinned =
      process.platform === "linux"
        ? `/proc/self/fd/${fd}`
        : process.platform === "darwin"
          ? `/.vol/${stat.dev}/${stat.ino}`
          : undefined;
    if (!pinned) throw new Error("Pinned schedule directories unavailable");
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
  const identities: (string | undefined)[] = [rootIdentity];
  return function enter<T>(consume: (dir: string) => T, create = false): T {
    function descend(path: string, index: number): T {
      return underDirectory(path, identities[index], (pinned, id) => {
        identities[index] = id;
        if (create && index < levels.length)
          mkdirSync(join(pinned, levels[index]!), { recursive: true, mode: 0o700 });
        return index === levels.length
          ? consume(pinned)
          : descend(join(pinned, levels[index]!), index + 1);
      });
    }
    return descend(root, 0);
  };
}
export function readOfficeSchedules(eventsDir: string, rootIdentity: string) {
  const enter = pinEventDirectory(eventsDir, rootIdentity);
  try {
    return enter((dir) =>
      readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".json"))
        .flatMap((e) => {
          try {
            return [{ filename: e.name, file: bindFile(enter, e.name) }];
          } catch {
            return [];
          }
        }),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
export function scheduleDirectory(eventsDir: string, rootIdentity: string) {
  const enter = pinEventDirectory(eventsDir, rootIdentity);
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
export function bindEventFiles(office: Office) {
  const root = lstatSync(office.workspace.stateDir, { bigint: true });
  const files = scheduleDirectory(join(office.stateDir, "events"), `${root.dev}:${root.ino}`);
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
        throw new Error("Unsafe schedule record");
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
