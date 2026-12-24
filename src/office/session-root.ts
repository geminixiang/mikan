import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { descriptorDirectory } from "../infrastructure/directory-descriptor.js";
import { officeStateDir } from "./index.js";
import type { OfficeAddress } from "./types.js";

function ensureSessionDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

export function pinSessionRoot(stateDir: string, office: OfficeAddress) {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Cannot verify session storage owner");
  const held: { path: string; fd: number }[] = [];
  const close = () => {
    for (const { fd } of held.splice(0)) closeSync(fd);
  };
  const check = () => {
    for (const { path, fd } of held) {
      const pinned = fstatSync(fd);
      const actual = lstatSync(path);
      if (
        pinned.uid !== uid ||
        pinned.mode & 0o022 ||
        !actual.isDirectory() ||
        actual.dev !== pinned.dev ||
        actual.ino !== pinned.ino
      )
        throw new Error("Session storage root changed");
    }
  };
  try {
    const root = officeStateDir(stateDir, office);
    const family = dirname(root);
    for (const path of [stateDir, family, root]) {
      if (path !== stateDir) ensureSessionDirectory(path);
      held.push({
        path,
        fd: openSync(path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW),
      });
      check();
    }
    const officeDir = held.at(-1);
    if (!officeDir) throw Error("Missing office state directory");
    const database = join(root, "sessions.db");
    let expected = lstatSync(database, { throwIfNoEntry: false });
    return {
      check,
      identity: held
        .map(({ fd }) => {
          const { dev, ino } = fstatSync(fd, { bigint: true });
          return `${dev}:${ino}`;
        })
        .join("/"),
      directory: descriptorDirectory(officeDir.fd),
      existingDatabase(allowCreate: boolean) {
        check();
        let exists = false;
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
          const path = database + suffix;
          const stat = lstatSync(path, { throwIfNoEntry: false });
          if (!suffix && expected && (stat?.dev !== expected.dev || stat.ino !== expected.ino))
            throw new Error("Session storage file changed");
          if (!stat) continue;
          if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.mode & 0o077)
            throw new Error("Unsafe session storage file");
          if (!suffix) {
            exists = true;
            expected ??= stat;
          }
        }
        return exists || allowCreate ? database : undefined;
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
