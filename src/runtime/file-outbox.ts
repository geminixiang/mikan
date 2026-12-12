import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FileTarget, FileTransport } from "./types.js";
import { validateAttachment } from "./turn-attachment.js";

export function sharedReplyPeer(platform: string, thread?: string, parentMessageId?: string) {
  if (platform !== "discord") return "shared";
  if (thread) return "discord-thread";
  return parentMessageId ? "discord-parent-message" : "shared";
}
function routeKey(platform: string, installation: string) {
  return JSON.stringify([platform, installation]);
}

export function fileOutbox(db: DatabaseSync, closed: () => boolean) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS file_replies(id TEXT PRIMARY KEY,platform TEXT NOT NULL,installation TEXT NOT NULL,target TEXT NOT NULL,filename TEXT NOT NULL,title TEXT,content BLOB,digest TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','unknown','acknowledged')));
     CREATE INDEX IF NOT EXISTS pending_file_replies ON file_replies(platform,installation) WHERE status='pending';`,
  );
  // Prototype rows cannot be attributed to a work/task: their IDs hashed the payload.
  if (
    !db
      .prepare("PRAGMA table_info(file_replies)")
      .all()
      .some((col) => col.name === "digest")
  )
    db.exec("ALTER TABLE file_replies ADD COLUMN digest TEXT");
  const legacyDeliveries = db
    .prepare("SELECT 1 FROM file_replies WHERE digest IS NULL LIMIT 1")
    .get();
  const routes = new Map<string, FileTransport>();
  async function send(id: string) {
    const row = db.prepare("SELECT * FROM file_replies WHERE id=?").get(id);
    if (!row) throw Error("Missing file delivery");
    if (row.status === "acknowledged") return;
    if (row.status === "unknown") throw Error("Upload outcome unknown; not retrying");
    const route = routes.get(routeKey(String(row.platform), String(row.installation)));
    const upload = await route?.locateFile?.(JSON.parse(String(row.target))).catch(() => undefined);
    if (!upload || closed()) throw Error("File delivery pending: destination unavailable");
    // Commit the uncertainty boundary before calling a non-idempotent transport.
    if (
      !db
        .prepare(
          "UPDATE file_replies SET status='unknown',content=NULL WHERE id=? AND status='pending'",
        )
        .run(id).changes
    ) {
      if (
        db.prepare("SELECT status FROM file_replies WHERE id=?").get(id)?.status === "acknowledged"
      )
        return;
      throw Error("Upload outcome unknown; not retrying");
    }
    try {
      if (!(row.content instanceof Uint8Array)) throw Error();
      await upload(
        row.content,
        String(row.filename),
        row.title === null ? undefined : String(row.title),
      );
      if (closed()) throw Error();
      db.prepare("UPDATE file_replies SET status='acknowledged' WHERE id=?").run(id);
    } catch {
      throw Error("Upload outcome unknown; not retrying");
    }
  }
  return {
    connect(native: FileTransport) {
      routes.set(routeKey(native.platform, native.installation), native);
    },
    async retry(native: FileTransport, later: () => void) {
      const rows = db
        .prepare(
          "SELECT id FROM file_replies WHERE platform=? AND installation=? AND status='pending' ORDER BY rowid",
        )
        .all(native.platform, native.installation);
      for (const row of rows) {
        if (closed()) return;
        try {
          await send(String(row.id));
        } catch {
          later();
        }
      }
    },
    async enqueue(
      work: string,
      target: FileTarget,
      content: Uint8Array,
      filename: string,
      title: string | undefined,
      task: number,
    ) {
      if (!work || !Number.isSafeInteger(task) || task <= 0)
        throw Error("Missing durable file identity");
      validateAttachment(content, filename);
      if (closed()) throw Error("File outbox closed");
      const { platform, installation, office, thread, peer, occurrence, kind } = target;
      const dest = JSON.stringify({
        platform,
        installation,
        office,
        thread,
        peer,
        occurrence,
        kind,
      });
      const id = JSON.stringify([work, task]);
      const digest = createHash("sha256")
        .update(JSON.stringify([filename, title]))
        .update(content)
        .digest("hex");
      if (legacyDeliveries) throw Error("Legacy file deliveries require reconciliation");
      db.prepare(
        "INSERT INTO file_replies(id,platform,installation,target,filename,title,content,digest,status) VALUES(?,?,?,?,?,?,?,?,'pending') ON CONFLICT(id) DO NOTHING",
      ).run(id, platform, installation, dest, filename, title ?? null, content, digest);
      const prior = db.prepare("SELECT target,digest FROM file_replies WHERE id=?").get(id);
      if (prior?.target !== dest || prior.digest !== digest)
        throw Error("File effect changed on replay");
      await send(id);
    },
  };
}
