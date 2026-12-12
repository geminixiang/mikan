import type { DatabaseSync } from "node:sqlite";
export interface NoticeDestination {
  platform: string;
  installation: string;
  office: string;
  peer: string;
  thread: string | null;
  occurrence: string;
}
function interruptNotices(
  db: DatabaseSync,
  pending: Iterable<{ destination: NoticeDestination }>,
  text: string,
) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE enrollment_notices SET text=?").run(text);
    for (const { destination: d } of pending) {
      const id = JSON.stringify(["interrupt", d.platform, d.installation, d.office, d.occurrence]);
      db.prepare(
        "INSERT OR IGNORE INTO enrollment_notices(id,platform,installation,office,peer,thread,occurrence,text) SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM enrollment_notices WHERE platform=? AND installation=? AND office=? AND occurrence=?)",
      ).run(
        id,
        d.platform,
        d.installation,
        d.office,
        d.peer,
        d.thread,
        d.occurrence,
        text,
        d.platform,
        d.installation,
        d.office,
        d.occurrence,
      );
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export function enrollmentNotices(
  db: DatabaseSync,
  current: () => boolean,
  confirmed: (version: string) => boolean,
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
      return Object.freeze({
        id,
        text,
        current: () =>
          current() &&
          (!text.startsWith("Connected to ") ||
            (id.startsWith("ready:") && confirmed(id.slice(6)))),
        destination: Object.freeze({ platform, installation, office, peer, thread, occurrence }),
      });
    },
    ack(id: string) {
      if (current() && typeof id === "string") remove.run(id);
    },
  });
  return {
    delivery,
    interrupt(pending: Iterable<{ destination: NoticeDestination }>, text: string) {
      interruptNotices(db, pending, text);
      position = 0;
    },
    enqueue(id: string, d: NoticeDestination, text: string) {
      db.prepare(
        "INSERT INTO enrollment_notices(id,platform,installation,office,peer,thread,occurrence,text) VALUES(?,?,?,?,?,?,?,?)",
      ).run(id, d.platform, d.installation, d.office, d.peer, d.thread, d.occurrence, text);
    },
  };
}
