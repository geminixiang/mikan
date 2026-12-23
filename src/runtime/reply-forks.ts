import type { DatabaseSync } from "node:sqlite";
export interface AnswerPin {
  instance: string;
  conversation: number;
  entryId: string;
}
interface ForkBinding {
  computerLink?: string;
  workId: string;
  sessionInstanceId: string;
  platform: string;
  installation: string;
  privateOfficeId: string;
  privatePeerId: string;
  replyThreadId: string | null;
}
export const forkSchema = `CREATE TABLE IF NOT EXISTS reply_forks(outbox TEXT PRIMARY KEY,parent TEXT NOT NULL,instance TEXT NOT NULL,entry TEXT NOT NULL,message TEXT);CREATE INDEX IF NOT EXISTS fork_message ON reply_forks(message);`;
export function replyFork(
  db: DatabaseSync,
  anchor: ForkBinding,
  reply: string,
  current: () => boolean,
  engineMatches: (instance: string, conversation: number) => boolean,
) {
  return {
    pinAnswer(pin: AnswerPin) {
      if (!current() || !pin.entryId || !engineMatches(pin.instance, pin.conversation)) return;
      db.prepare("INSERT OR IGNORE INTO reply_forks VALUES(?,?,?,?,NULL)").run(
        reply,
        anchor.workId,
        pin.instance,
        pin.entryId,
      );
    },
    forkPoint() {
      if (arguments.length || !current() || !anchor.replyThreadId) return undefined;
      const rows = db
        .prepare(
          `SELECT f.instance,f.entry FROM reply_forks f JOIN receipts r ON r.work=f.parent JOIN sessions s ON s.route=r.route AND s.instance=r.instance WHERE f.message=? AND json_extract(r.original,'$.platform')=? AND json_extract(r.original,'$.installation')=? AND json_extract(r.original,'$.privateOfficeId')=? AND json_extract(r.original,'$.privatePeerId')=? AND json_extract(r.original,'$.computerLink') IS ? AND NOT EXISTS(SELECT 1 FROM registered_origins WHERE child=?)`,
        )
        .all(
          anchor.replyThreadId,
          anchor.platform,
          anchor.installation,
          anchor.privateOfficeId,
          anchor.privatePeerId,
          anchor.computerLink ?? null,
          anchor.workId,
        );
      if (rows.length !== 1) return undefined;
      return Object.freeze({
        parentInstance: String(rows[0]!.instance),
        entryId: String(rows[0]!.entry),
      });
    },
  };
}
