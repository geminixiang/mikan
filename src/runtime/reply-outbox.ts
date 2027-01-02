import { NoticeRefused } from "../adapters/types.js";
import { Type } from "typebox";
import { parseJsonSchemaValue } from "../file-guards.js";
import { logWarning } from "../log.js";
import type { NativeDelivery, NativeRecovery, NativeDestination } from "../adapters/types.js";
import type { PrivateStream, ReplyLookup } from "./types.js";
import { ComputerProvisioningFailure } from "../sandbox/provisioning-failure.js";
import type { DatabaseSync, SQLTagStore } from "node:sqlite";

const FinalButtonsSchema = Type.Array(Type.String({ maxLength: 128 }), { maxItems: 2 });

type Reply = NativeDelivery["reply"];
type Confirm = NonNullable<Parameters<Reply>[1]>;
import { replyText } from "./recovery-notices.js";
import { deliveryOrder } from "./delivery-order.js";
import { fileOutbox } from "./file-outbox.js";
import type { FileTarget, FileTransport, DeliveryAuthority } from "./types.js";
interface StoredDestination extends Pick<
  NativeDestination,
  "peer" | "reply" | "confirmLogin" | "editPreview"
> {
  stream?: Pick<PrivateStream, "stop">;
}
interface DestinationLookup
  extends
    FileTransport,
    ReplyLookup<StoredDestination>,
    Pick<NativeRecovery, "retired" | "deliverSharedFailure"> {}
interface OutboundReply extends Omit<FileTarget, "kind" | "occurrence"> {
  occurrence: string;
}
interface FinalPresentation {
  parts: readonly string[];
  buttons: readonly string[];
}
export function enqueueReply(
  db: DatabaseSync,
  id: string,
  target: OutboundReply,
  text: string,
  present?: () => FinalPresentation | undefined,
) {
  db.prepare("INSERT INTO replies VALUES(?,?,?,?,?,?,?,?)").run(
    ...deliveryValues(id, target, text),
  );
  const presentation = present?.();
  if (!presentation) return;
  const { parts, buttons } = presentation;
  const insert = db.prepare(
    "INSERT INTO private_reply_parts(reply,part,version,text,suggestions) VALUES(?,?,1,?,?)",
  );
  parts.forEach((part, index) =>
    insert.run(id, index, part, JSON.stringify(index === parts.length - 1 ? buttons : [])),
  );
}
function deliveryValues(id: string, target: OutboundReply, text: string) {
  const { platform, installation, office, peer, thread, occurrence } = target;
  return [id, platform, installation, office, peer, thread, occurrence, text];
}
interface NoticePort {
  next():
    | {
        id: string;
        text: string;
        destination: OutboundReply;
        current(): boolean;
        login?: {
          account: string | undefined;
          service: string;
          version: string;
          claim(): boolean;
          posted(message: string): void;
        };
      }
    | undefined;
  ack(id: string): void;
}
async function originalReply(locate: () => ReturnType<DestinationLookup["locate"]>, peer: unknown) {
  const destination = await locate();
  return destination?.peer === peer ? destination?.reply : undefined;
}
function deliveryRetries() {
  type Retry = () => Promise<void>;
  const timers = new Map<Retry, NodeJS.Timeout>();
  const routes = new Set<Retry>();
  let closed = false;
  function schedule(retry: Retry) {
    if (closed || timers.has(retry)) return;
    const timer = setTimeout(() => {
      timers.delete(retry);
      void retry();
    }, 30_000);
    timers.set(retry, timer);
    timer.unref();
  }
  return {
    closed: () => closed,
    register(retry: Retry) {
      if (!closed) routes.add(retry);
      return () => schedule(retry);
    },
    scheduleAll() {
      for (const retry of routes) schedule(retry);
    },
    close() {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      routes.clear();
    },
  };
}
export function enrollmentNoticeDelivery(destinations: readonly DestinationLookup[]) {
  const route = (platform: string, installation: string) =>
    destinations.find(
      (native) => native.platform === platform && native.installation === installation,
    );
  return (port: NoticePort) => {
    const { register, closed, close } = deliveryRetries();
    const retryLater = register(retry);
    let busy = false;
    function ifStillCurrent(
      notice: { current(): boolean },
      posted: (message: string) => void,
      message: string,
    ) {
      if (!closed() && notice.current()) posted(message);
    }
    async function retry() {
      if (closed() || busy) return;
      busy = true;
      try {
        for (;;) {
          if (closed()) return;
          const notice = port.next();
          if (!notice) break;
          const { platform, installation, office, thread, occurrence, peer } = notice.destination;
          try {
            const native = route(platform, installation);
            const target = native && (await native.locate(office, thread, occurrence));
            if (closed()) return;
            if (!notice.current()) {
              port.ack(notice.id);
              continue;
            }
            if (!target || target.peer !== peer || native?.retired?.()) {
              retryLater();
              continue;
            }
            if (closed()) return;
            if (notice.login && target.confirmLogin && notice.login.claim()) {
              const { account, version, service, posted } = notice.login;
              const message = await target.confirmLogin(account, version, notice.text, service);
              ifStillCurrent(notice, posted, message);
            } else await target.reply(notice.text);
            if (!closed()) port.ack(notice.id);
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
      close,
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
function acknowledgeReply(sql: SQLTagStore, id: string, message?: string) {
  if (message)
    void sql.run`UPDATE reply_forks SET message=${message} WHERE outbox=${id} AND message IS NULL`;
  else void sql.run`DELETE FROM reply_forks WHERE outbox=${id} AND message IS NULL`;
  void sql.run`DELETE FROM private_streams WHERE work IN (SELECT work FROM private_previews WHERE reply=${id})`;
  void sql.run`DELETE FROM private_reply_parts WHERE reply=${id}`;
  void sql.run`DELETE FROM private_previews WHERE reply=${id}`;
  void sql.run`DELETE FROM replies WHERE id=${id}`;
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
  { closed, scheduleAll }: ReturnType<typeof deliveryRetries>,
) {
  const rejectStaging = `INSERT INTO replies(id,platform,installation,office,peer,thread,occurrence,text)
    SELECT id,platform,installation,office,peer,thread,occurrence,text FROM public_staging`;
  transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS public_staging${replyColumns};
      CREATE TABLE IF NOT EXISTS reply_outbox_features(name TEXT PRIMARY KEY)`);
    const firstOpen = db
      .prepare("INSERT OR IGNORE INTO reply_outbox_features VALUES('public-notice-attempts')")
      .run();
    if (firstOpen.changes)
      db.prepare(
        "INSERT OR IGNORE INTO legacy_notice_attempts(id) SELECT id FROM replies WHERE id GLOB ?",
      ).run(`${publicFailurePrefix}*`);
    db.exec(rejectStaging);
    db.exec("DELETE FROM public_staging");
  });
  return (delivery: string, target: OutboundReply, notice: string) => {
    const id = publicFailureId(delivery, "native-route-only");
    db.prepare("INSERT INTO public_staging VALUES(?,?,?,?,?,?,?,?)").run(
      ...deliveryValues(id, target, notice),
    );
    const update = (text: string) =>
      db.prepare("UPDATE public_staging SET text=? WHERE id=?").run(text, id).changes === 1;
    return (phase: "dispatching" | "accepted" | "failed" | "maintenance") => {
      if (closed()) return false;
      if (phase === "dispatching")
        return update(
          "I couldn't verify whether this request started. Do not repeat it. Ask the operator to check what happened.",
        );
      const settled = transaction(() => {
        if (phase === "maintenance") update(ComputerProvisioningFailure.notice);
        if (phase !== "accepted") db.prepare(rejectStaging + " WHERE id=?").run(id);
        return db.prepare("DELETE FROM public_staging WHERE id=?").run(id).changes === 1;
      });
      if (settled && phase !== "accepted") scheduleAll();
      return settled;
    };
  };
}
interface StoredReplyOptions {
  native: DestinationLookup | undefined;
  id: string;
  row: Record<string, unknown>;
  retryLater: () => void;
  sql: SQLTagStore;
  live?: Reply;
  closed(): boolean;
  current(): boolean;
}
async function closePreviewStream(
  { sql, id, closed, native }: StoredReplyOptions,
  stream: Pick<PrivateStream, "stop"> | undefined,
  preview: string,
) {
  const row = sql.get`SELECT s.work,s.phase FROM private_streams s
    JOIN private_previews p ON p.work=s.work WHERE p.reply=${id}`;
  if (!row || row.phase === "closed") return;
  if (!stream || native?.retired?.()) throw Error("Unconfirmed stream close");
  void sql.run`UPDATE private_streams SET phase='closing' WHERE work=${row.work!} AND phase='open'`;
  await stream.stop(preview);
  if (!closed()) void sql.run`UPDATE private_streams SET phase='closed' WHERE work=${row.work!}`;
}
function loadPresentation(sql: SQLTagStore, id: string) {
  const parts = sql.all`SELECT part,text,intent,message,version,suggestions FROM private_reply_parts
        WHERE reply=${id} ORDER BY part`;
  if (parts.some((p) => p.version !== 1)) throw Error("Unknown final presentation version");
  const last = parts.at(-1);
  const buttons = parseJsonSchemaValue(
    String(last?.suggestions ?? "[]"),
    FinalButtonsSchema,
    () => "Invalid final presentation",
  );
  return { parts, last, buttons };
}
interface ReplyPresentation extends StoredReplyOptions {
  preview: string | undefined;
  planned: boolean;
  publicStart: boolean;
}
async function resolveStoredReply(options: ReplyPresentation) {
  const { native, id, row, retryLater, sql, live, closed, preview, planned } = options;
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
  const { office, thread, occurrence, peer } = row;
  if (options.publicStart) return sharedFailureReply(native, peer, office, thread, occurrence);
  const locate = () => native.locate(office, thread, occurrence);
  if (preview || planned) {
    const dest = await locate();
    if (!dest || (preview && !dest.editPreview) || dest.peer !== row.peer) {
      retryLater();
      return;
    }

    const edit = dest.editPreview;
    return async (text: string, confirm?: Confirm) => {
      if (preview) await closePreviewStream(options, dest.stream, preview);
      if (!options.current()) return;
      const { parts, last, buttons } = loadPresentation(sql, id);
      let firstMessage = preview;
      if (preview && edit)
        await edit(
          preview,
          parts.length ? String(parts[0]!.text) : text,
          parts.length <= 1 ? buttons : [],
        );
      for (const part of parts.slice(preview ? 1 : 0)) {
        if (closed()) return;
        const showButtons = buttons.length && part.part === last?.part;
        let message = typeof part.message === "string" ? part.message : undefined;
        if (message !== undefined && !showButtons) {
          firstMessage ??= message;
          continue;
        }
        const next = await locate();
        if (!options.current()) return;
        if (next?.peer !== peer || !next) throw Error("Unavailable continuation destination");
        if (!message) {
          if (native.retired?.()) throw Error("Private reply transport retired");
          if (
            !sql.run`UPDATE private_reply_parts SET intent=1 WHERE reply=${id} AND part=${part.part!} AND intent=0`
              .changes
          )
            throw Error("Unconfirmed continuation; replacement refused");
          const receipt = await sendForConfirmation(next.reply, String(part.text), office);
          if (closed()) return;
          if (receipt.status !== "confirmed") throw Error("Unconfirmed continuation");
          message = receipt.message;
          void sql.run`UPDATE private_reply_parts SET message=${message} WHERE reply=${id} AND part=${part.part!}`;
        }
        firstMessage ??= message;
        if (showButtons) {
          const bound = await locate();
          if (!options.current()) return;
          if (!bound?.editPreview || bound.peer !== peer) throw Error("Unavailable button target");
          await bound.editPreview(message, String(part.text), buttons);
        }
      }
      if (firstMessage) confirm?.({ channel: String(row.office), message: firstMessage });
    };
  }
  const reply = await originalReply(locate, peer);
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
const unknownNotice = "Setup notice unconfirmed; automatic resend suppressed.";
function reportUnconfirmedDeliveries(db: DatabaseSync) {
  try {
    const pending = db
      .prepare(
        "SELECT DISTINCT (a.id GLOB ?) AS notice FROM legacy_notice_attempts a JOIN replies r ON r.id=a.id WHERE a.id NOT GLOB 'legacy-file:*'",
      )
      .all(`${publicFailurePrefix}*`);
    for (const row of pending) logWarning(row.notice ? unknownNotice : unknownDelivery);
  } catch {
    logWarning("Could not check for unconfirmed deliveries.");
  }
}
async function deliverStoredReply(options: StoredReplyOptions, transaction: Transaction) {
  const { closed, row, sql, id } = options;
  if (!options.current() || typeof row.text !== "string") return;
  const attempt = sql.get`SELECT message FROM private_previews WHERE reply=${id}`;
  if (attempt && typeof attempt.message !== "string") return;
  const preview = typeof attempt?.message === "string" ? attempt.message : undefined;
  const planned = sql.get`SELECT max(intent = 1 AND message IS NULL) AS unconfirmed
    FROM private_reply_parts WHERE reply=${id} GROUP BY reply`;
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
  if (!options.current() || !reply || (publicStart && options.native?.retired?.())) return;
  const text = replyText(sql.db, id, row.text);
  const claim = privateText || reconciliation || publicStart;
  if (claim && !sql.run`INSERT OR IGNORE INTO legacy_notice_attempts VALUES(${id})`.changes) return;
  try {
    const receipt = await sendForConfirmation(reply, text, row.office, privateText);
    if (receipt.status === "refused" && !closed()) {
      void sql.run`DELETE FROM legacy_notice_attempts WHERE id=${id}`;
      return options.retryLater();
    }
    if (privateText && (receipt.status !== "confirmed" || closed()))
      return logWarning(unknownDelivery);
    if (options.current())
      transaction(() => {
        acknowledgeReply(sql, id, receipt.status === "confirmed" ? receipt.message : undefined);
        if (claim) void sql.run`DELETE FROM legacy_notice_attempts WHERE id=${id}`;
      });
  } catch (error) {
    if (publicStart) {
      if (error instanceof NoticeRefused && !closed()) {
        void sql.run`DELETE FROM legacy_notice_attempts WHERE id=${id}`;
        throw error;
      }
      return logWarning(unknownNotice);
    }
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
}
export function openReplyOutbox(
  db: DatabaseSync,
  transaction: Transaction,
  admissions: () => Iterable<{ work: string; target: FileTarget }>,
  authorized: DeliveryAuthority = () => true,
) {
  initializeReplyOutbox(db);
  const sql = db.createTagStore();
  const retries = deliveryRetries();
  const { closed, close, scheduleAll } = retries;
  const order = deliveryOrder();
  const files = fileOutbox(db, closed, {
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
  const stagePublic = publicStaging(db, transaction, retries);
  reportUnconfirmedDeliveries(db);
  return {
    stagePublic,
    async file(...args: Parameters<typeof files.enqueue>) {
      try {
        await files.enqueue(...args);
      } catch (error) {
        scheduleAll();
        throw error;
      }
    },
    close,
    connect(native: DestinationLookup | undefined) {
      if (native) files.connect(native);
      const retryLater = native ? retries.register(retry) : () => {};
      const route = { native, retryLater, sql, closed };
      async function send(id: string, live?: Reply) {
        if (closed()) return;
        const row = db.prepare(`SELECT * FROM replies WHERE id=? AND ${unattempted}`).get(id);
        if (!row) return;
        const options = {
          ...route,
          id,
          row,
          live,
          current: () => !closed() && authorized(row),
        };
        await order
          .run(id, row, () => deliverStoredReply(options, transaction))
          .catch(native ? retryLater : scheduleAll);
      }
      async function retry() {
        if (closed() || !native) return;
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
          if (closed()) return;
          logWarning("Failed to read pending deliveries");
          retryLater();
        }
      }
      return { send, retry, present: order.sequence };
    },
  };
}
