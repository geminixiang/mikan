import { lstatSync, copyFileSync, constants, statfsSync } from "node:fs";
import { dirname } from "node:path";
function version(path: string) {
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!s) return undefined;
  if (!s.isFile() || s.nlink !== 1n || s.uid !== BigInt(process.getuid!()) || s.mode & 0o077n)
    throw Error("Unsafe database file");
  return { size: s.size, stamp: [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(":") };
}
export function copyStableSqlite(file: string, snapshot: string) {
  const parts = ["", "-wal", "-journal"];
  const before = parts.map((s) => version(file + s));
  if (!before.some(Boolean)) return false;
  if (!before[0]?.size || before[2]) throw Error("No stable database");
  const space = statfsSync(dirname(snapshot), { bigint: true });
  if (space.bavail * space.bsize < before[0].size + (before[1]?.size ?? 0n))
    throw Error("Not enough space for a private snapshot");
  for (const [i, suffix] of parts.entries())
    if (before[i])
      copyFileSync(
        file + suffix,
        snapshot + suffix,
        constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL,
      );
  if (parts.some((suffix, i) => before[i]?.stamp !== version(file + suffix)?.stamp))
    throw Error("Database changed during snapshot");
  return true;
}
