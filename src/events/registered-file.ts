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
function pinEventDirectory(eventsDir: string, rootIdentity?: string, create = false) {
  const office = dirname(eventsDir),
    family = dirname(office),
    root = dirname(family);
  const levels = [basename(family), basename(office), basename(eventsDir)];
  const identities: (string | undefined)[] = [rootIdentity];
  return function enter<T>(consume: (dir: string) => T): T {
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
export function createRegisteredFile(
  eventsDir: string,
  root: string,
  filename: string,
  publish: (path: string) => void,
) {
  if (basename(filename) !== filename || !filename.endsWith(".json"))
    throw new Error("Invalid schedule filename");
  const enter = pinEventDirectory(eventsDir, root, true);
  enter((dir) => publish(join(dir, filename)));
  return bindFile(pinEventDirectory(eventsDir, root), filename);
}
export function registeredEventFile(eventsDir: string, filename: string) {
  return bindFile(pinEventDirectory(eventsDir), filename);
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
