import type { DatabaseSync } from "node:sqlite";

interface DestinationLookup {
  platform: string;
  installation: string;
  locate(
    office: string,
    thread: string | null,
    occurrence: string,
  ): Promise<{ peer: string; reply(text: string): Promise<void> } | undefined>;
}
interface OutboundReply {
  platform: string;
  installation: string;
  office: string;
  peer: string;
  thread: string | null;
  occurrence: string;
}
export function enqueueReply(db: DatabaseSync, id: string, target: OutboundReply, text: string) {
  db.prepare("INSERT INTO replies VALUES(?,?,?,?,?,?,?,?)").run(
    id,
    target.platform,
    target.installation,
    target.office,
    target.peer,
    target.thread,
    target.occurrence,
    text,
  );
}
export function enrollmentNoticeDelivery(destinations: readonly DestinationLookup[]) {
  return (db: DatabaseSync) => {
    const outbox = openReplyOutbox(db);
    const routes = destinations.map((native) => ({ native, delivery: outbox.connect(native) }));
    return {
      close: outbox.close,
      enqueue(id: string, target: OutboundReply, text: string) {
        if (
          !routes.some(
            ({ native }) =>
              native.platform === target.platform && native.installation === target.installation,
          )
        )
          throw new Error("Missing native enrollment notice route");
        enqueueReply(db, id, target, text);
      },
      async retry() {
        await Promise.all(routes.map((route) => route.delivery.retry()));
      },
    };
  };
}
export function openReplyOutbox(db: DatabaseSync) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS replies(id TEXT PRIMARY KEY,platform TEXT NOT NULL,installation TEXT NOT NULL,office TEXT NOT NULL,peer TEXT NOT NULL,thread TEXT,occurrence TEXT NOT NULL,text TEXT NOT NULL)`,
  );
  let closed = false;
  const sending = new Set<string>();
  const timers = new Set<NodeJS.Timeout>();
  return {
    close() {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
    connect(native: DestinationLookup | undefined) {
      let timer: NodeJS.Timeout | undefined;
      function retryLater() {
        if (closed || timer || !native) return;
        timer = setTimeout(() => {
          timers.delete(timer!);
          timer = undefined;
          void retry();
        }, 30_000);
        timers.add(timer);
        timer.unref();
      }
      async function send(id: string, reply?: (text: string) => Promise<void>) {
        if (closed || sending.has(id)) return;
        const row = db.prepare("SELECT * FROM replies WHERE id=?").get(id);
        if (!row || typeof row.text !== "string") return;
        sending.add(id);
        try {
          if (!reply) {
            if (
              !native ||
              native.platform !== row.platform ||
              native.installation !== row.installation ||
              typeof row.office !== "string" ||
              (row.thread !== null && typeof row.thread !== "string") ||
              typeof row.occurrence !== "string"
            )
              return;
            const destination = await native.locate(row.office, row.thread, row.occurrence);
            if (!destination || destination.peer !== row.peer) {
              retryLater();
              return;
            }
            reply = destination.reply;
          }
          if (closed) return;
          await reply(row.text);
          if (!closed) db.prepare("DELETE FROM replies WHERE id=?").run(id);
        } catch {
          retryLater();
        } finally {
          sending.delete(id);
        }
      }
      async function retry() {
        if (closed || !native) return;
        const rows = db
          .prepare("SELECT id FROM replies WHERE platform=? AND installation=? ORDER BY rowid")
          .all(native.platform, native.installation);
        for (const row of rows) if (typeof row.id === "string") await send(row.id);
      }
      return { send, retry };
    },
  };
}
