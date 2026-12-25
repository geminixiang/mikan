import { Type } from "typebox";
import { parseJsonSchemaValue } from "../file-guards.js";
import { logWarning } from "../log.js";
import type { PrivateStream } from "./types.js";
import { ComputerProvisioningFailure } from "../sandbox/provisioning-failure.js";
import type { DatabaseSync } from "node:sqlite";

const FinalButtonsSchema = Type.Array(Type.String({ maxLength: 128 }), { maxItems: 2 });

type Confirm = (ref: { channel: string; message: string }) => void;
type Reply = (text: string, confirm?: Confirm, refused?: () => void) => Promise<void>;
import { replyText } from "./recovery-notices.js";
import { deliveryOrder } from "./delivery-order.js";
import { fileOutbox } from "./file-outbox.js";
import type { FileTarget, FileTransport, DeliveryAuthority } from "./types.js";
interface DestinationLookup extends FileTransport {
  retired?(): boolean;
  deliverSharedFailure?(
    office: string,
    thread: string | null,
    occurrence: string,
    text: string,
    topic?: "telegram-topic",
  ): Promise<void>;

  platform: string;
  installation: string;
  locate(
    office: string,
    thread: string | null,
    occurrence: string,
  ): Promise<
    | {
        peer: string;
        confirmGitHub?(account: string, version: string, fallback: string): Promise<string>;
        reply: Reply;
        stream?: Pick<PrivateStream, "stop">;
        editPreview?: (
          message: string,
          text: string,
          suggestions?: readonly string[],
        ) => Promise<void>;
      }
    | undefined
  >;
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
interface NoticePort {
  next():
    | {
        id: string;
        text: string;
        destination: OutboundReply;
        current(): boolean;
        github?: {
          account: string;
          version: string;
          claim(): boolean;
          posted(message: string): void;
        };
      }
    | undefined;
  ack(id: string): void;
}
async function originalReply(
  native: DestinationLookup,
  office: string,
  thread: string | null,
  occurrence: string,
  peer: unknown,
) {
  const destination = await native.locate(office, thread, occurrence);
  return destination?.peer === peer ? destination?.reply : undefined;
}
export function enrollmentNoticeDelivery(destinations: readonly DestinationLookup[]) {
  const route = (platform: string, installation: string) =>
    destinations.find(
      (native) => native.platform === platform && native.installation === installation,
    );
  return (port: NoticePort) => {
    let timer: NodeJS.Timeout | undefined,
      closed = false,
      busy = false;
    function ifStillCurrent(
      notice: { current(): boolean },
      posted: (message: string) => void,
      message: string,
    ) {
      if (!closed && notice.current()) posted(message);
    }
    function retryLater() {
      if (closed || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void retry();
      }, 30000);
      timer.unref();
    }
    async function retry() {
      if (closed || busy) return;
      busy = true;
      try {
        for (;;) {
          if (closed) return;
          const notice = port.next();
          if (!notice) break;
          const { platform, installation, office, thread, occurrence, peer } = notice.destination;
          try {
            const native = route(platform, installation);
            const target = native && (await native.locate(office, thread, occurrence));
            if (closed) return;
            if (!notice.current()) {
              port.ack(notice.id);
              continue;
            }
            if (!target || target.peer !== peer || native?.retired?.()) {
              retryLater();
              continue;
            }
            if (closed) return;
            if (notice.github && target.confirmGitHub && notice.github.claim()) {
              const { account, version, posted } = notice.github;
              const message = await target.confirmGitHub(account, version, notice.text);
              ifStillCurrent(notice, posted, message);
            } else await target.reply(notice.text);
            if (!closed) port.ack(notice.id);
          } catch {
            retryLater();
          }
        }
      } catch {
        retryLater();
      } finally {
        busy = false;
      }
    }
    return {
      hasRoute: (platform: string, installation: string) => !!route(platform, installation),
      retry,
      close() {
        closed = true;
        clearTimeout(timer);
      },
    };
  };
}
function sharedFailureReply(
  native: DestinationLookup,
  peer: unknown,
  office: string,
  thread: string | null,
  occurrence: string,
): Reply | undefined {
  const deliver = native.deliverSharedFailure;
  if (!deliver) return;
  if (native.platform === "telegram" && thread !== null && peer === "telegram-topic")
    return (text) => deliver(office, thread, occurrence, text, peer);
  if (native.platform === "discord" && thread !== null) {
    if (peer === "discord-parent-message") return (text) => deliver(office, null, thread, text);
    if (peer !== "discord-thread") return;
  } else if (peer !== "shared") return;
  return (text) => deliver(office, thread, occurrence, text);
}
function acknowledgeReply(db: DatabaseSync, id: string, message?: string) {
  if (message)
    db.prepare("UPDATE reply_forks SET message=? WHERE outbox=? AND message IS NULL").run(
      message,
      id,
    );
  else db.prepare("DELETE FROM reply_forks WHERE outbox=? AND message IS NULL").run(id);
  db.prepare(
    "DELETE FROM private_streams WHERE work IN (SELECT work FROM private_previews WHERE reply=?)",
  ).run(id);
  db.prepare("DELETE FROM private_reply_parts WHERE reply=?").run(id);
  db.prepare("DELETE FROM private_previews WHERE reply=?").run(id);
  db.prepare("DELETE FROM replies WHERE id=?").run(id);
}
type Transaction = <T>(write: () => T) => T;
const replyColumns =
  "(id TEXT PRIMARY KEY,platform TEXT NOT NULL,installation TEXT NOT NULL,office TEXT NOT NULL,peer TEXT NOT NULL,thread TEXT,occurrence TEXT NOT NULL,text TEXT NOT NULL)";
const publicFailurePrefix = "public-start:";
export function publicFailureId(delivery: string, retry?: "native-route-only") {
  return publicFailurePrefix + (retry === "native-route-only" ? "native-only:" : "") + delivery;
}
function publicStaging(
  db: DatabaseSync,
  transaction: Transaction,
  closed: () => boolean,
  retries: Set<() => void>,
) {
  const rejectStaging = `INSERT INTO replies(id,platform,installation,office,peer,thread,occurrence,text)
    SELECT id,platform,installation,office,peer,thread,occurrence,text FROM public_staging`;
  transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS public_staging${replyColumns}`);
    db.exec(rejectStaging);
    db.exec("DELETE FROM public_staging");
  });
  return (delivery: string, target: OutboundReply, notice: string) => {
    const id = publicFailureId(delivery, "native-route-only");
    db.prepare("INSERT INTO public_staging VALUES(?,?,?,?,?,?,?,?)").run(
      id,
      target.platform,
      target.installation,
      target.office,
      target.peer,
      target.thread,
      target.occurrence,
      notice,
    );
    return (phase: "dispatching" | "accepted" | "failed" | "maintenance") => {
      if (closed()) return false;
      if (phase === "dispatching")
        return (
          db
            .prepare("UPDATE public_staging SET text=? WHERE id=?")
            .run(
              "I couldn't verify whether this request started. Do not repeat it. Ask the operator to check what happened.",
              id,
            ).changes === 1
        );
      const settled = transaction(() => {
        if (phase === "maintenance")
          db.prepare("UPDATE public_staging SET text=? WHERE id=?").run(
            ComputerProvisioningFailure.notice,
            id,
          );
        if (phase !== "accepted") db.prepare(rejectStaging + " WHERE id=?").run(id);
        return db.prepare("DELETE FROM public_staging WHERE id=?").run(id).changes === 1;
      });
      if (settled && phase !== "accepted") for (const schedule of retries) schedule();
      return settled;
    };
  };
}
interface StoredReplyRoute {
  [column: string]: unknown;
}
interface StoredReplyOptions {
  native: DestinationLookup | undefined;
  id: string;
  row: StoredReplyRoute;
  retryLater: () => void;
  db: DatabaseSync;
  live?: Reply;
  closed(): boolean;
  authorized(): boolean;
}
async function closePreviewStream(
  { db, id, closed, native }: StoredReplyOptions,
  stream: Pick<PrivateStream, "stop"> | undefined,
  preview: string,
) {
  const row = db
    .prepare(
      "SELECT s.work,s.phase FROM private_streams s JOIN private_previews p ON p.work=s.work WHERE p.reply=?",
    )
    .get(id);
  if (!row || row.phase === "closed") return;
  if (
    !stream ||
    native?.retired?.() ||
    !db
      .prepare("UPDATE private_streams SET phase='closing' WHERE work=? AND phase='open'")
      .run(row.work!).changes
  )
    throw Error("Unconfirmed stream close");
  await stream.stop(preview);
  if (!closed())
    db.prepare("UPDATE private_streams SET phase='closed' WHERE work=?").run(row.work!);
}
function finalButtons(stored: unknown): string[] {
  return parseJsonSchemaValue(
    String(stored ?? "[]"),
    FinalButtonsSchema,
    () => "Invalid final presentation",
  );
}
interface ReplyPresentation extends StoredReplyOptions {
  preview: string | undefined;
  planned: boolean;
  publicStart: boolean;
}
async function resolveStoredReply(options: ReplyPresentation) {
  const { native, id, row, retryLater, db, live, closed, preview, planned } = options;
  if (live && !preview && !planned && !id.startsWith("legacy-file:")) return live;
  if (
    !native ||
    native.platform !== row.platform ||
    native.installation !== row.installation ||
    typeof row.office !== "string" ||
    (row.thread !== null && typeof row.thread !== "string") ||
    typeof row.occurrence !== "string"
  )
    return;
  if (options.publicStart)
    return sharedFailureReply(native, row.peer, row.office, row.thread, row.occurrence);
  if (preview || planned) {
    const dest = await native.locate(row.office, row.thread, row.occurrence);
    if (!dest || (preview && !dest.editPreview) || dest.peer !== row.peer) {
      retryLater();
      return;
    }
    const { office, thread, occurrence, peer } = row;
    const edit = dest.editPreview;
    return async (text: string, confirm?: Confirm) => {
      if (preview) await closePreviewStream(options, dest.stream, preview);
      if (closed() || !options.authorized()) return;
      const parts = db
        .prepare(
          "SELECT part,text,intent,message,version,suggestions FROM private_reply_parts WHERE reply=? ORDER BY part",
        )
        .all(id);
      if (parts.some((p) => p.version !== 1)) throw Error("Unknown final presentation version");
      const buttons = finalButtons(parts.at(-1)?.suggestions);
      let firstMessage = preview;
      if (preview && edit)
        await edit(
          preview,
          parts.length ? String(parts[0]!.text) : text,
          parts.length <= 1 ? buttons : [],
        );
      for (const part of parts.slice(preview ? 1 : 0)) {
        if (closed()) return;
        if (
          typeof part.message === "string" &&
          (!buttons.length || part.part !== parts.at(-1)?.part)
        ) {
          firstMessage ??= part.message;
          continue;
        }
        const next = await native.locate(office, thread, occurrence);
        if (closed() || !options.authorized()) return;
        if (next?.peer !== peer || !next) throw Error("Unavailable continuation destination");
        let message = typeof part.message === "string" ? part.message : undefined;
        if (!message) {
          if (native.retired?.()) throw Error("Private reply transport retired");
          if (
            !db
              .prepare(
                "UPDATE private_reply_parts SET intent=1 WHERE reply=? AND part=? AND intent=0",
              )
              .run(id, part.part!).changes
          )
            throw Error("Unconfirmed continuation; replacement refused");
          const receipt = await sendForConfirmation(next.reply, String(part.text), office);
          if (closed()) return;
          if (receipt.status !== "confirmed") throw Error("Unconfirmed continuation");
          message = receipt.message;
          db.prepare("UPDATE private_reply_parts SET message=? WHERE reply=? AND part=?").run(
            message,
            id,
            part.part!,
          );
        }
        firstMessage ??= message;
        if (buttons.length && part.part === parts.at(-1)?.part) {
          const bound = await native.locate(office, thread, occurrence);
          if (closed() || !options.authorized()) return;
          if (!bound?.editPreview || bound.peer !== peer) throw Error("Unavailable button target");
          await bound.editPreview(message, String(part.text), buttons);
        }
      }
      if (firstMessage) confirm?.({ channel: String(row.office), message: firstMessage });
    };
  }
  const reply = await originalReply(native, row.office, row.thread, row.occurrence, row.peer);
  if (!reply) retryLater();
  return reply;
}
type DeliveryReceipt = { status: "confirmed"; message: string } | { status: "refused" | "unknown" };

async function sendForConfirmation(reply: Reply, text: string, office: unknown, once = false) {
  let receipt: DeliveryReceipt | undefined;
  function record(result: DeliveryReceipt) {
    receipt = receipt ? { status: "unknown" } : result;
  }
  const confirm: Confirm = ({ channel, message }) => {
    if (channel !== office || typeof message !== "string" || !message.trim())
      return record({ status: "unknown" });
    record({ status: "confirmed", message });
  };
  if (once) await reply(text, confirm, () => record({ status: "refused" }));
  else await reply(text, confirm);
  return receipt ?? ({ status: "unknown" } as const);
}
const unattempted = "NOT EXISTS (SELECT 1 FROM legacy_notice_attempts a WHERE a.id=replies.id)";
const unknownDelivery = "Private delivery unconfirmed; automatic resend suppressed.";
function reportUnconfirmedDeliveries(db: DatabaseSync) {
  try {
    const pending = db
      .prepare(
        "SELECT 1 FROM legacy_notice_attempts a JOIN replies r ON r.id=a.id WHERE r.platform IN ('slack','telegram') AND a.id NOT GLOB 'legacy-file:*' LIMIT 1",
      )
      .get();
    if (pending) logWarning(unknownDelivery);
  } catch {
    logWarning("Could not check for unconfirmed private deliveries.");
  }
}
async function deliverStoredReply(options: StoredReplyOptions, transaction: Transaction) {
  const { closed, row, db, id } = options;
  if (closed() || !options.authorized() || typeof row.text !== "string") return;
  const attempt = db.prepare("SELECT message FROM private_previews WHERE reply=?").get(id);
  if (attempt && typeof attempt.message !== "string") return;
  const preview = typeof attempt?.message === "string" ? attempt.message : undefined;
  const planned = db
    .prepare(
      "SELECT max(intent = 1 AND message IS NULL) AS unconfirmed FROM private_reply_parts WHERE reply=? GROUP BY reply",
    )
    .get(id);
  if (planned?.unconfirmed === 1) return;
  const reconciliation = id.startsWith("legacy-file:");
  const publicStart = id.startsWith(publicFailurePrefix);
  const privateText =
    !attempt &&
    !planned &&
    !reconciliation &&
    !publicStart &&
    (row.platform === "slack" || row.platform === "telegram");
  const reply = await resolveStoredReply({ ...options, preview, planned: !!planned, publicStart });
  if (closed() || !options.authorized() || !reply) return;
  const text = replyText(db, id, row.text);
  const claim = privateText || reconciliation;
  if (
    claim &&
    !db.prepare("INSERT OR IGNORE INTO legacy_notice_attempts VALUES(?)").run(id).changes
  )
    return;
  try {
    const receipt = await sendForConfirmation(reply, text, row.office, privateText);
    if (receipt.status === "refused" && !closed()) {
      db.prepare("DELETE FROM legacy_notice_attempts WHERE id=?").run(id);
      return options.retryLater();
    }
    if (privateText && (receipt.status !== "confirmed" || closed()))
      return logWarning(unknownDelivery);
    if (!closed() && options.authorized())
      transaction(() => {
        acknowledgeReply(db, id, receipt.status === "confirmed" ? receipt.message : undefined);
        if (claim) db.prepare("DELETE FROM legacy_notice_attempts WHERE id=?").run(id);
      });
  } catch (error) {
    if (!privateText) throw error;
    logWarning(unknownDelivery);
  }
}
function initializeReplyOutbox(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS replies${replyColumns};
    CREATE TABLE IF NOT EXISTS private_streams(work TEXT PRIMARY KEY,phase TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS private_reply_parts(reply TEXT NOT NULL,part INTEGER NOT NULL,version INTEGER NOT NULL,text TEXT NOT NULL,suggestions TEXT NOT NULL,intent INTEGER NOT NULL DEFAULT 0,message TEXT,PRIMARY KEY(reply,part));
    CREATE TABLE IF NOT EXISTS private_previews(work TEXT PRIMARY KEY, message TEXT, reply TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS legacy_notice_attempts(id TEXT PRIMARY KEY)`);
  reportUnconfirmedDeliveries(db);
}
export function openReplyOutbox(
  db: DatabaseSync,
  transaction: Transaction,
  admissions: () => Iterable<{ work: string; target: FileTarget }>,
  authorized: DeliveryAuthority = () => true,
) {
  initializeReplyOutbox(db);
  let closed = false;
  const order = deliveryOrder();
  const files = fileOutbox(db, () => closed, {
    order,
    admissions,
    authorized,
    notice(id, target) {
      if (target.occurrence === null) throw Error("Missing original occurrence");
      enqueueReply(
        db,
        `legacy-file:${id}`,
        { ...target, occurrence: target.occurrence },
        "I could not confirm the earlier file delivery. I did not resend it; please check the original conversation.",
      );
    },
  });
  const timers = new Set<NodeJS.Timeout>();
  const retries = new Set<() => void>();
  return {
    stagePublic: publicStaging(db, transaction, () => closed, retries),
    async file(...args: Parameters<typeof files.enqueue>) {
      try {
        await files.enqueue(...args);
      } catch (error) {
        for (const schedule of retries) schedule();
        throw error;
      }
    },
    close() {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      retries.clear();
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
      async function send(id: string, live?: Reply) {
        if (closed) return;
        const row = db.prepare(`SELECT * FROM replies WHERE id=? AND ${unattempted}`).get(id);
        if (!row) return;
        const options = {
          native,
          id,
          row,
          retryLater,
          db,
          live,
          closed: () => closed,
          authorized: () => authorized(row),
        };
        await order
          .run(id, row, () => deliverStoredReply(options, transaction))
          .catch(() => {
            if (native) retryLater();
            else for (const schedule of retries) schedule();
          });
      }
      async function retry() {
        if (closed || !native) return;
        try {
          const rows = db
            .prepare(
              `SELECT id FROM replies WHERE platform=? AND installation=? AND ${unattempted} ORDER BY rowid`,
            )
            .all(native.platform, native.installation);
          await Promise.all([
            ...rows.filter((row) => !order.has(String(row.id))).map((row) => send(String(row.id))),
            files.retry(native, retryLater),
          ]);
        } catch {
          if (closed) return;
          logWarning("Failed to read pending deliveries");
          retryLater();
        }
      }
      if (native) {
        files.connect(native);
        retries.add(retryLater);
      }
      return { send, retry, present: order.sequence };
    },
  };
}
