import type { DatabaseSync } from "node:sqlite";
export interface NoticeDestination {
  platform: string;
  installation: string;
  office: string;
  peer: string;
  thread: string | null;
  occurrence: string;
}
export function enrollmentNotices(db: DatabaseSync, current: () => boolean) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS replies(id TEXT PRIMARY KEY,platform TEXT NOT NULL,installation TEXT NOT NULL,office TEXT NOT NULL,peer TEXT NOT NULL,thread TEXT,occurrence TEXT NOT NULL,text TEXT NOT NULL)`,
  );
  const next = db.prepare(
    "SELECT rowid AS position,* FROM replies WHERE rowid>? ORDER BY rowid LIMIT 1",
  );
  const remove = db.prepare("DELETE FROM replies WHERE id=?");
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
        destination: Object.freeze({ platform, installation, office, peer, thread, occurrence }),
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
        "INSERT INTO replies(id,platform,installation,office,peer,thread,occurrence,text) VALUES(?,?,?,?,?,?,?,?)",
      ).run(id, d.platform, d.installation, d.office, d.peer, d.thread, d.occurrence, text);
    },
  };
}
