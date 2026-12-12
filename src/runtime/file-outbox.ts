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
    `CREATE TABLE IF NOT EXISTS file_replies(id TEXT PRIMARY KEY,platform TEXT NOT NULL,installation TEXT NOT NULL,target TEXT NOT NULL,filename TEXT NOT NULL,title TEXT,content BLOB,status TEXT NOT NULL CHECK(status IN ('pending','unknown','acknowledged')));
     CREATE INDEX IF NOT EXISTS pending_file_replies ON file_replies(platform,installation) WHERE status='pending';`,
  );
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
      title?: string,
    ) {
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
      const id = createHash("sha256")
        .update(JSON.stringify([work, dest, filename, title]))
        .update(content)
        .digest("hex");
      db.prepare(
        "INSERT INTO file_replies VALUES(?,?,?,?,?,?,?,'pending') ON CONFLICT(id) DO NOTHING",
      ).run(id, target.platform, target.installation, dest, filename, title ?? null, content);
      await send(id);
    },
  };
}
