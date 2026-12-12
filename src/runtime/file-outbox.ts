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

export class LegacyFileReconciliation extends Error {
  constructor() {
    super(
      "Legacy file delivery requires reconciliation. Check the original conversation; do not resend.",
    );
  }
}

interface FileEffect {
  work: string;
  task: number;
}
interface Retirement {
  admissions(): Iterable<{ work: string; target: FileTarget }>;
  notice(id: string, target: FileTarget): void;
}
function destination({
  platform,
  installation,
  office,
  thread,
  peer,
  occurrence,
  kind,
}: FileTarget) {
  return JSON.stringify({ platform, installation, office, thread, peer, occurrence, kind });
}
function prototypeId(
  work: string,
  dest: string,
  filename: string,
  title: unknown,
  content: Uint8Array,
) {
  return createHash("sha256")
    .update(JSON.stringify([work, dest, filename, title]))
    .update(content)
    .digest("hex");
}
function initializeFileRetirement(db: DatabaseSync) {
  // The prototype hashed the work, serialized destination, metadata and bytes, but no task ID.
  if (
    !db
      .prepare("PRAGMA table_info(file_replies)")
      .all()
      .some((col) => col.name === "digest")
  )
    db.exec("ALTER TABLE file_replies ADD COLUMN digest TEXT");
  db.exec(`CREATE TABLE IF NOT EXISTS legacy_file_review AS SELECT * FROM file_replies WHERE 0;
    CREATE UNIQUE INDEX IF NOT EXISTS legacy_file_outcomes ON legacy_file_review(id);
    CREATE TABLE IF NOT EXISTS legacy_file_work(work TEXT NOT NULL,id TEXT NOT NULL,admitted INTEGER NOT NULL,PRIMARY KEY(work,id));`);
}
function atomicRetirement(db: DatabaseSync, body: () => void) {
  db.exec("SAVEPOINT file_retirement");
  try {
    body();
    db.exec("RELEASE file_retirement");
  } catch (error) {
    db.exec("ROLLBACK TO file_retirement; RELEASE file_retirement");
    throw error;
  }
}
function openFileRetirement(db: DatabaseSync, retirement?: Retirement) {
  initializeFileRetirement(db);
  const fence = db.prepare("INSERT OR IGNORE INTO legacy_file_work VALUES(?,?,?)");
  function retire(id: string, work: string, target: FileTarget, status: unknown) {
    if (status === "pending" || status === "unknown") {
      if (!retirement) throw Error("Missing reconciliation outbox");
      retirement.notice(id, target);
      db.prepare("DELETE FROM legacy_file_review WHERE id=?").run(id);
    } else if (status !== "acknowledged") return;
    // Preserve the historical acknowledgement; it cannot identify a modern task.
    db.prepare("DELETE FROM legacy_file_work WHERE id=? AND work<>?").run(id, work);
  }
  function recognizeReplay(
    work: string,
    dest: string,
    filename: string,
    title: unknown,
    content: Uint8Array,
  ) {
    const id = prototypeId(work, dest, filename, title, content);
    const row = db
      .prepare(`SELECT r.status,r.target,r.filename,r.title,w.admitted FROM legacy_file_review r
      LEFT JOIN legacy_file_work w ON w.id=r.id AND w.work=? WHERE r.id=?`)
      .get(work, id);
    if (!row) return;
    atomicRetirement(db, () => {
      // admitted=1 is recorded only for the full route derived from a journaled receipt.
      if (
        retirement &&
        row.admitted === 1 &&
        row.target === dest &&
        row.filename === filename &&
        row.title === (title ?? null)
      )
        retire(id, work, JSON.parse(dest), row.status);
      else fence.run(work, id, 0);
    });
  }
  if (db.prepare("SELECT 1 FROM file_replies WHERE digest IS NULL LIMIT 1").get())
    atomicRetirement(db, () => {
      const admitted = Array.from(retirement?.admissions() ?? []);
      for (const row of db
        .prepare(
          "SELECT id,platform,installation,target,filename,title,content,status FROM file_replies WHERE digest IS NULL",
        )
        .iterate()) {
        const id = String(row.id);
        db.prepare(
          "INSERT INTO legacy_file_review(id,platform,installation,target,filename,title,content,status) SELECT id,platform,installation,target,filename,title,content,status FROM file_replies WHERE id=?",
        ).run(id);
        for (const { work, target } of admitted) {
          const exactRoute =
            destination(target) === row.target &&
            row.platform === target.platform &&
            row.installation === target.installation;
          if (row.content instanceof Uint8Array && typeof row.target === "string") {
            if (prototypeId(work, row.target, String(row.filename), row.title, row.content) !== id)
              continue;
            fence.run(work, id, exactRoute ? 1 : 0);
            if (exactRoute) retire(id, work, target, row.status);
            break;
          }
          // Dispatch erased the bytes. Fence candidate work, but a route match alone cannot authorize a notice.
          if (exactRoute) fence.run(work, id, 1);
        }
      }
      // A newer pending task may already contain a replay of a quarantined outcome.
      // Its payload can identify the work for a fence, not authorize a notice.
      for (const task of db
        .prepare(`SELECT json_extract(id,'$[0]') AS work,target,filename,title,content FROM file_replies
        WHERE digest IS NOT NULL AND status='pending' AND json_valid(id)`)
        .iterate()) {
        if (
          typeof task.work !== "string" ||
          typeof task.target !== "string" ||
          !(task.content instanceof Uint8Array)
        )
          continue;
        recognizeReplay(task.work, task.target, String(task.filename), task.title, task.content);
      }
      db.exec("DELETE FROM file_replies WHERE digest IS NULL");
    });
  // Shared receipts do not supply private admission evidence. A route overlap can
  // fence a candidate work for delivery, never authorize a reconciliation notice.
  const erasedShared = `SELECT id,target FROM legacy_file_review WHERE content IS NULL
    AND json_extract(CASE WHEN json_valid(target) THEN target END,'$.kind')='shared'`;
  db.exec(`INSERT OR IGNORE INTO legacy_file_work(work,id,admitted)
    SELECT json_extract(f.id,'$[0]'),r.id,0 FROM file_replies f JOIN (${erasedShared}) r ON r.target=f.target
    WHERE f.status='pending' AND f.digest IS NOT NULL AND json_valid(f.id) AND json_type(f.id,'$[0]')='text'`);
  const fenceOverlap = db.prepare(`INSERT OR IGNORE INTO legacy_file_work(work,id,admitted)
    SELECT ?,id,0 FROM (${erasedShared}) WHERE target=?`);
  const needsReview = !!db.prepare("SELECT 1 FROM legacy_file_review LIMIT 1").get();
  return (
    work: string,
    dest: string,
    filename: string,
    title: string | undefined,
    content: Uint8Array,
  ) => {
    if (needsReview) {
      fenceOverlap.run(work, dest);
      recognizeReplay(work, dest, filename, title, content);
    }
    if (db.prepare("SELECT 1 FROM legacy_file_work WHERE work=?").get(work))
      throw new LegacyFileReconciliation();
  };
}
export function fileOutbox(db: DatabaseSync, closed: () => boolean, retirement?: Retirement) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS file_replies(id TEXT PRIMARY KEY,platform TEXT NOT NULL,installation TEXT NOT NULL,target TEXT NOT NULL,filename TEXT NOT NULL,title TEXT,content BLOB,digest TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','unknown','acknowledged')));
     CREATE INDEX IF NOT EXISTS pending_file_replies ON file_replies(platform,installation) WHERE status='pending';`,
  );
  const guardReplay = openFileRetirement(db, retirement);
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
          `UPDATE file_replies SET status='unknown',content=NULL WHERE id=? AND status='pending' AND digest IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM legacy_file_work WHERE work=json_extract(file_replies.id,'$[0]'))`,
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
          `SELECT id FROM file_replies WHERE platform=? AND installation=? AND digest IS NOT NULL AND status='pending'
           AND NOT EXISTS (SELECT 1 FROM legacy_file_work WHERE work=json_extract(file_replies.id,'$[0]')) ORDER BY rowid`,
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
      { work, task }: FileEffect,
      target: FileTarget,
      content: Uint8Array,
      filename: string,
      title: string | undefined,
    ) {
      if (!work || !Number.isSafeInteger(task) || task <= 0)
        throw Error("Missing durable file identity");
      validateAttachment(content, filename);
      if (closed()) throw Error("File outbox closed");
      const { platform, installation } = target;
      const dest = destination(target);
      const id = JSON.stringify([work, task]);
      guardReplay(work, dest, filename, title, content);
      const digest = createHash("sha256")
        .update(JSON.stringify([filename, title]))
        .update(content)
        .digest("hex");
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
