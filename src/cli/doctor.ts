import { copyStableSqlite } from "../infrastructure/sqlite-snapshot.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
export function doctor(root: string) {
  const file = join(root, "run-journal.sqlite");
  let scratch: string | undefined;
  try {
    scratch = mkdtempSync(join(tmpdir(), "mikan-doctor-"));
    const snapshot = join(scratch, "journal");
    if (!copyStableSqlite(file, snapshot)) throw Error("No journal");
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
