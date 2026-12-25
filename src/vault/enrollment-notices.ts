import type { githubContinuations } from "./github-continuations.js";
import type { DatabaseSync } from "node:sqlite";
import type { NoticeDestination } from "./types.js";
export function enrollmentNotices(
  db: DatabaseSync,
  current: () => boolean,
  generation: (version: string, phase: "pending" | "confirmed" | "confirmation") => boolean,
  approval: ReturnType<typeof githubContinuations>["approval"],
) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS enrollment_notices(id TEXT PRIMARY KEY,platform TEXT NOT NULL,installation TEXT NOT NULL,office TEXT NOT NULL,peer TEXT NOT NULL,thread TEXT,occurrence TEXT NOT NULL,text TEXT NOT NULL)`,
  );
  const next = db.prepare(
    "SELECT rowid AS position,* FROM enrollment_notices WHERE rowid>? ORDER BY rowid LIMIT 1",
  );
  const remove = db.prepare("DELETE FROM enrollment_notices WHERE id=?");
  let position = 0;
  const delivery = Object.freeze({
    next() {
      if (!current()) return;
      const row = next.get(position);
      if (!row) {
        position = 0;
        return;
      }
      const {
        position: cursor,
        id,
        platform,
        installation,
        office,
        peer,
        thread,
        occurrence,
        text,
      } = row;
      if (
        typeof cursor !== "number" ||
        typeof id !== "string" ||
        typeof platform !== "string" ||
        typeof installation !== "string" ||
        typeof office !== "string" ||
        typeof peer !== "string" ||
        (thread !== null && typeof thread !== "string") ||
        typeof occurrence !== "string" ||
        typeof text !== "string"
      )
        throw new Error("Invalid stored enrollment notice");
      position = cursor;
      const destination = Object.freeze({
        platform,
        installation,
        office,
        peer,
        thread,
        occurrence,
      });
      const version = id.startsWith("github:") ? id.slice(7) : undefined;
      const github = version ? approval(version, destination) : undefined;
      return Object.freeze({
        github,
        id,
        text,
        current: () =>
          current() &&
          (!version ||
            Boolean(
              github && generation(version, "confirmation") && approval(version, destination),
            )) &&
          (!id.startsWith("unsafe:") || generation(id.slice(7), "confirmed")) &&
          (!id.startsWith("ended:") || generation(id.slice(6), "pending")) &&
          (!text.startsWith("Connected to ") ||
            (id.startsWith("ready:") && generation(id.slice(6), "confirmed"))),
        destination,
      });
    },
    ack(id: string) {
      if (current() && typeof id === "string") remove.run(id);
    },
  });
  return {
    delivery,
    enqueue(id: string, d: NoticeDestination, text: string) {
      db.prepare(
        "INSERT INTO enrollment_notices(id,platform,installation,office,peer,thread,occurrence,text) VALUES(?,?,?,?,?,?,?,?)",
      ).run(id, d.platform, d.installation, d.office, d.peer, d.thread, d.occurrence, text);
    },
  };
}
