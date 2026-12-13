import { lstatSync, mkdtempSync, copyFileSync, constants, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
function journalVersion(path: string) {
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!s) return undefined;
  if (!s.isFile() || s.uid !== BigInt(process.getuid!()) || s.mode & 0o077n)
    throw Error("Unsafe journal");
  return [s.dev, s.ino, s.size, s.ctimeNs].join(":");
}
export function doctor(root: string) {
  const file = join(root, "run-journal.sqlite");
  let scratch: string | undefined;
  try {
    const parts = ["", "-wal", "-journal"];
    const before = parts.map((s) => journalVersion(file + s));
    if (!before[0] || before[2]) throw Error("No stable journal");
    scratch = mkdtempSync(join(tmpdir(), "mikan-doctor-"));
    const snapshot = join(scratch, "journal");
    for (const [i, suffix] of parts.entries())
      if (before[i]) copyFileSync(file + suffix, snapshot + suffix, constants.COPYFILE_FICLONE);
    if (parts.some((suffix, i) => before[i] !== journalVersion(file + suffix)))
      throw Error("Journal changed during snapshot");
    const db = new DatabaseSync(snapshot);
    try {
      const rows = db
        .prepare(
          "SELECT platform,conversation,purpose FROM blocked_computers ORDER BY platform,conversation,purpose",
        )
        .all();
      return rows.length
        ? "Blocked offices (last journal record):\n" +
            rows
              .map((r) => "  " + JSON.stringify([r.platform, r.conversation, r.purpose]))
              .join("\n")
        : "Blocked offices: none recorded.";
    } finally {
      db.close();
    }
  } catch {
    return "Blocked offices: no stable readable block journal; status unknown.";
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
