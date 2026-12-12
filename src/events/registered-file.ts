import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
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
export function registeredEventFile(eventsDir: string, filename: string) {
  if (basename(filename) !== filename || !filename.endsWith(".json"))
    throw new Error("Invalid event filename");
  const office = dirname(eventsDir),
    family = dirname(office),
    root = dirname(family);
  const levels = [basename(family), basename(office), basename(eventsDir)];
  const identities: string[] = [];
  function enter<T>(consume: (named: string) => T): T {
    function descend(path: string, index: number): T {
      return underDirectory(path, identities[index], (pinned, id) => {
        identities[index] = id;
        return index === levels.length
          ? consume(join(pinned, filename))
          : descend(join(pinned, levels[index]!), index + 1);
      });
    }
    return descend(root, 0);
  }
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
