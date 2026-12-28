import * as disk from "../infrastructure/directory-descriptor.js";
import { pinPaths } from "./descriptors.js";
import { fstatSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { officeStateDir, OFFICE_SESSIONS_FILENAME } from "./index.js";
import type { OfficeAddress } from "./types.js";

export function pinSessionRoot(stateDir: string, office: OfficeAddress) {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Cannot verify session storage owner");
  return pinPaths((held, close) => {
    const check = () => {
      for (const { path, fd } of held) {
        const pinned = fstatSync(fd);
        const actual = lstatSync(path);
        if (
          !disk.safeStateDirectory(pinned, 0o022, uid) ||
          !actual.isDirectory() ||
          !disk.sameInode(actual, pinned)
        )
          throw new Error("Session storage root changed");
      }
    };
    const root = officeStateDir(stateDir, office);
    const family = dirname(root);
    for (const path of [stateDir, family, root]) {
      if (path !== stateDir) disk.createIfMissing(() => mkdirSync(path, { mode: 0o700 }));
      held.push({ path, fd: disk.openDirectory(path) });
      check();
    }
    const officeDir = held.at(-1);
    if (!officeDir) throw Error("Missing office state directory");
    const database = join(root, OFFICE_SESSIONS_FILENAME);
    let expected = lstatSync(database, { throwIfNoEntry: false });
    return {
      check,
      identity: held.map(({ fd }) => disk.inodeId(fstatSync(fd, { bigint: true }))).join("/"),
      directory: disk.descriptorDirectory(officeDir.fd),
      existingDatabase(allowCreate: boolean) {
        check();
        for (const suffix of ["", "-wal", "-shm", "-journal"]) {
          const path = database + suffix;
          const stat = lstatSync(path, { throwIfNoEntry: false });
          if (!suffix && expected && (!stat || !disk.sameInode(stat, expected)))
            throw new Error("Session storage file changed");
          if (!stat) continue;
          if (!disk.safeStateFile(stat, 0o077, uid)) throw new Error("Unsafe session storage file");
          if (!suffix) expected ??= stat;
        }
        return expected || allowCreate ? database : undefined;
      },
      close,
    };
  });
}
