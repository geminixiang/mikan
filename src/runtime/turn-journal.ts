import type { NoticeRegistration, Notice, QueueOutcome, ReceiptRun } from "./types.js";
import { enqueueReply, openReplyOutbox } from "./reply-outbox.js";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

type OfficeScope = Pick<
  ReceiptRun,
  "chat" | "officeView" | "workspaceProjection" | "sessionStorage"
>;
type EnterOffice = <T>(
  record: BoundHostRecord,
  consume: (scope: OfficeScope) => T,
) => Promise<Awaited<T>>;
type OfficeRecordFacts = HostFacts & { sessionKey: string; resetKey?: string };
type ConnectOffice = (
  lookup: (record: BoundHostRecord) => OfficeRecordFacts | undefined,
) => EnterOffice;
import type { BoundHostRecord, HostFacts } from "../identity/types.js";

const nonempty = Type.String({ minLength: 1 });
const anchorSchema = Type.Object(
  {
    platform: nonempty,
    installation: nonempty,
    privateOfficeId: nonempty,
    privatePeerId: nonempty,
    ownerUserId: nonempty,
    occurrenceId: nonempty,
    replyThreadId: Type.Union([nonempty, Type.Null()]),
    inputRef: nonempty,
    encodedCause: nonempty,
    version: Type.Literal(1),
    sessionInstanceId: nonempty,
    workId: nonempty,
  },
  { additionalProperties: false },
);
type Anchor = Readonly<Static<typeof anchorSchema>>;
type Receipt = Omit<Anchor, "version" | "sessionInstanceId" | "workId" | "inputRef">;

function openPrivate(path: string) {
  const fd = openSync(
    path,
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0)
      throw new Error("Expected a private Run journal");
    return new DatabaseSync(path, { timeout: 0 });
  } finally {
    closeSync(fd);
  }
}

const schema = `
  CREATE TABLE IF NOT EXISTS pending_notices(id TEXT PRIMARY KEY, platform TEXT NOT NULL, registration TEXT NOT NULL, notice TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS accepted_notices(id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS public_occurrences(id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS sessions(route TEXT PRIMARY KEY, instance TEXT UNIQUE NOT NULL);
  CREATE TABLE IF NOT EXISTS inputs(ref TEXT PRIMARY KEY, work TEXT UNIQUE NOT NULL, content TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS receipts(occurrence TEXT PRIMARY KEY, work TEXT UNIQUE NOT NULL, route TEXT NOT NULL, instance TEXT NOT NULL, original TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS turns(work TEXT PRIMARY KEY, anchor TEXT NOT NULL, holder TEXT NOT NULL, fence INTEGER NOT NULL, settled INTEGER);
  CREATE TABLE IF NOT EXISTS pi_sessions(work TEXT PRIMARY KEY, instance TEXT NOT NULL, conversation INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS effects(work TEXT NOT NULL, step INTEGER NOT NULL, ordinal INTEGER NOT NULL, digest TEXT NOT NULL, upstreamKey TEXT UNIQUE NOT NULL, outcome TEXT NOT NULL, PRIMARY KEY(work,step,ordinal));`;

const currentRows = `FROM turns t JOIN receipts r ON r.work=t.work AND t.anchor=r.original
  JOIN sessions s ON s.route=r.route AND s.instance=r.instance
  JOIN inputs i ON i.work=r.work AND i.ref=json_extract(r.original,'$.inputRef')
  WHERE t.settled IS NULL AND json_extract(t.anchor,'$.workId')=t.work
  AND json_extract(t.anchor,'$.sessionInstanceId')=s.instance`;

export function startTurnJournal(path: string, connectOffice: ConnectOffice) {
  const lease = openPrivate(`${path}.lease`);
  let db: DatabaseSync;
  try {
    lease.exec("BEGIN EXCLUSIVE");
    db = openPrivate(path);
  } catch (error) {
    lease.close();
    throw error;
  }
  try {
    db.exec(schema);
  } catch (error) {
    db.close();
    lease.close();
    throw error;
  }
  const epoch = randomUUID();
  let closed = false;
  function transaction<T>(body: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = body();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const records = new WeakMap<BoundHostRecord, () => OfficeRecordFacts | undefined>();
  const bind = bindTurn(
    { db, epoch, isClosed: () => closed, transaction },
    records,
    connectOffice((record) => records.get(record)?.()),
  );
  const outbox = openReplyOutbox(db);
  return journalOperations({
    connectOutbox: outbox.connect,
    facts: (record) => records.get(record)?.(),
    db,
    epoch,
    lease,
    isClosed: () => closed,
    markClosed: () => {
      closed = true;
      outbox.close();
    },
    transaction,
    bind,
  });
}

interface JournalContext {
  db: DatabaseSync;
  epoch: string;
  isClosed(): boolean;
  transaction<T>(body: () => T): T;
}

function replyDestination(anchor: Anchor) {
  return {
    platform: anchor.platform,
    installation: anchor.installation,
    office: anchor.privateOfficeId,
    peer: anchor.privatePeerId,
    thread: anchor.replyThreadId,
    occurrence: anchor.occurrenceId,
  };
}
function bindTurn(
  { db, epoch, isClosed, transaction }: JournalContext,
  records: WeakMap<BoundHostRecord, () => OfficeRecordFacts | undefined>,
  enter: EnterOffice,
) {
  return (anchor: Anchor, fence: number, resetKey?: string) => {
    const work = anchor.workId;
    const replyId = randomUUID();
    const current = () =>
      !isClosed() &&
      !!db
        .prepare(`SELECT 1 ${currentRows} AND t.work=? AND t.holder=? AND t.fence=?`)
        .get(work, epoch, fence);
    const record = Object.freeze({}) as BoundHostRecord;
    records.set(record, () => {
      const platform = anchor.platform;
      if (!current() || (platform !== "slack" && platform !== "discord" && platform !== "telegram"))
        return undefined;
      return {
        office: { platform, conversationId: anchor.privateOfficeId },
        installation: anchor.installation,
        owner: anchor.ownerUserId,
        peer: anchor.privatePeerId,
        occurrence: anchor.occurrenceId,
        work,
        sessionKey: anchor.replyThreadId
          ? `${anchor.privateOfficeId}:${anchor.replyThreadId}`
          : anchor.privateOfficeId,
        stored: anchor.encodedCause,
        resetKey,
      };
    });
    return Object.freeze({
      record,
      withOffice: <T>(consume: (scope: OfficeScope) => T) => enter(record, consume),
      anchor: Object.freeze(anchor),
      current,
      attachEngine(instance: string, conversation: number) {
        if (!instance || !Number.isSafeInteger(conversation) || conversation < 0 || !current())
          return false;
        return transaction(() => {
          if (!current()) return false;
          db.prepare("INSERT OR IGNORE INTO pi_sessions VALUES(?,?,?)").run(
            work,
            instance,
            conversation,
          );
          return !!db
            .prepare("SELECT 1 FROM pi_sessions WHERE work=? AND instance=? AND conversation=?")
            .get(work, instance, conversation);
        });
      },
      engineMatches(instance: string, conversation: number) {
        return (
          current() &&
          !!db
            .prepare("SELECT 1 FROM pi_sessions WHERE work=? AND instance=? AND conversation=?")
            .get(work, instance, conversation)
        );
      },
      resetSession() {
        return (
          !isClosed() &&
          transaction(
            () =>
              current() &&
              db
                .prepare("UPDATE sessions SET instance=? WHERE instance=?")
                .run(randomUUID(), anchor.sessionInstanceId).changes === 1,
          )
        );
      },
      replyId,
      settle(text?: string) {
        return (
          !isClosed() &&
          transaction(() => {
            if (
              !current() ||
              db
                .prepare(
                  "UPDATE turns SET settled=? WHERE work=? AND holder=? AND fence=? AND settled IS NULL",
                )
                .run(Date.now(), work, epoch, fence).changes !== 1
            )
              return false;
            if (text !== undefined) enqueueReply(db, replyId, replyDestination(anchor), text);
            return true;
          })
        );
      },
      ...mutationClaims({ db, transaction, isClosed, current, work }),
    });
  };
}

function mutationClaims({
  db,
  transaction,
  isClosed,
  current,
  work,
}: Pick<JournalContext, "db" | "transaction" | "isClosed"> & { current(): boolean; work: string }) {
  return {
    claimMutation(step: number, ordinal: number, digest: string) {
      if (
        isClosed() ||
        !Number.isSafeInteger(step) ||
        step < 0 ||
        !Number.isSafeInteger(ordinal) ||
        ordinal < 0 ||
        !digest
      )
        return "refused";
      return transaction(() => {
        if (!current()) return "refused";
        const row = db
          .prepare("SELECT digest,outcome FROM effects WHERE work=? AND step=? AND ordinal=?")
          .get(work, step, ordinal);
        if (row) {
          if (row.digest !== digest) return "refused";
          if (row.outcome === "acknowledged") return "acknowledged";
          db.prepare(
            "UPDATE effects SET outcome='unknown' WHERE work=? AND step=? AND ordinal=? AND outcome='claimed'",
          ).run(work, step, ordinal);
          return "unknown";
        }
        if (
          db
            .prepare(
              "SELECT 1 FROM effects WHERE work=? AND digest=? AND outcome IN ('claimed','unknown')",
            )
            .get(work, digest)
        )
          return "unknown";
        db.prepare("INSERT INTO effects VALUES(?,?,?,?,?,'claimed')").run(
          work,
          step,
          ordinal,
          digest,
          randomUUID(),
        );
        return "claimed";
      });
    },
    acknowledge(step: number, ordinal: number, digest: string) {
      return (
        !isClosed() &&
        transaction(
          () =>
            current() &&
            db
              .prepare(
                "UPDATE effects SET outcome='acknowledged' WHERE work=? AND step=? AND ordinal=? AND digest=? AND outcome='claimed'",
              )
              .run(work, step, ordinal, digest).changes === 1,
        )
      );
    },
  };
}

interface JournalOperations extends JournalContext {
  connectOutbox: ReturnType<typeof openReplyOutbox>["connect"];
  facts(record: BoundHostRecord): HostFacts | undefined;
  lease: DatabaseSync;
  markClosed(): void;
  bind: ReturnType<typeof bindTurn>;
}

function recoverRecords({
  db,
  epoch,
  transaction,
  bind,
  isClosed,
}: Pick<JournalOperations, "db" | "epoch" | "transaction" | "bind" | "isClosed">) {
  return function recover(platform?: string, installation?: string) {
    if (isClosed()) return [];
    return transaction(() =>
      db
        .prepare(
          `SELECT t.work,t.anchor,t.fence,t.holder ${currentRows} AND t.holder<>? AND (? IS NULL OR json_extract(t.anchor,'$.platform')=?) AND (? IS NULL OR json_extract(t.anchor,'$.installation')=?)`,
        )
        .all(epoch, platform ?? null, platform ?? null, installation ?? null, installation ?? null)
        .flatMap((row) => {
          if (typeof row.anchor !== "string" || typeof row.fence !== "number") return [];
          const anchor: unknown = JSON.parse(row.anchor);
          if (!Value.Check(anchorSchema, anchor) || anchor.privatePeerId !== anchor.ownerUserId)
            return [];
          const fence = row.fence + 1;
          const changed = db
            .prepare(
              "UPDATE turns SET holder=?, fence=? WHERE work=? AND holder=? AND fence=? AND settled IS NULL",
            )
            .run(epoch, fence, row.work!, row.holder!, row.fence);
          return changed.changes === 1 ? [bind(anchor, fence)] : [];
        }),
    );
  };
}

const noticeKind = Type.Union([Type.Literal("scheduled"), Type.Literal("job-completed")]);
const registrationSchema = Type.Object({
  address: Type.Object({
    platform: Type.Union([
      Type.Literal("slack"),
      Type.Literal("github"),
      Type.Literal("discord"),
      Type.Literal("telegram"),
    ]),
    conversationId: nonempty,
  }),
  sessionKey: nonempty,
  thread: Type.Optional(nonempty),
  fireId: nonempty,
  occurrence: nonempty,
  kind: noticeKind,
});
const noticeSchema = Type.Object({ kind: noticeKind, text: Type.String() });
function noticeAdmissions({
  db,
  transaction,
  isClosed,
}: Pick<JournalOperations, "db" | "transaction" | "isClosed">) {
  return {
    deferNotice(id: string, facts: NoticeRegistration, notice: Notice) {
      if (isClosed()) throw Error("Run journal closed");
      if (db.prepare("SELECT 1 FROM accepted_notices WHERE id=?").get(id)) return false;
      db.prepare("INSERT OR IGNORE INTO pending_notices VALUES(?,?,?,?)").run(
        id,
        facts.address.platform,
        JSON.stringify(facts),
        JSON.stringify(notice),
      );
      return true;
    },
    pendingNotices(platform: string) {
      return db
        .prepare("SELECT registration,notice FROM pending_notices WHERE platform=? ORDER BY rowid")
        .all(platform)
        .map((row) => {
          const facts: unknown = JSON.parse(String(row.registration)),
            notice: unknown = JSON.parse(String(row.notice));
          if (
            !Value.Check(registrationSchema, facts) ||
            !Value.Check(noticeSchema, notice) ||
            facts.kind !== notice.kind ||
            facts.address.platform !== platform
          )
            throw Error("Invalid pending Run notice");
          return { facts: { ...facts, thread: facts.thread }, notice };
        });
    },
    admitNotice(id: string, offer: () => QueueOutcome): QueueOutcome {
      if (isClosed()) return "closed";
      return transaction(() => {
        if (db.prepare("SELECT 1 FROM accepted_notices WHERE id=?").get(id)) return "accepted";
        const outcome = offer();
        if (outcome === "accepted") {
          db.prepare("INSERT INTO accepted_notices VALUES(?)").run(id);
          db.prepare("DELETE FROM pending_notices WHERE id=?").run(id);
        }
        return outcome;
      });
    },
  };
}

function admittedResetKey(text: string, anchor: Anchor) {
  if (text.trim() !== "/new") return undefined;
  return anchor.replyThreadId
    ? `${anchor.privateOfficeId}:${anchor.replyThreadId}`
    : anchor.privateOfficeId;
}

function journalOperations({
  connectOutbox,
  facts,
  db,
  epoch,
  lease,
  isClosed,
  markClosed,
  transaction,
  bind,
}: JournalOperations) {
  return Object.freeze({
    connectOutbox,
    facts,
    ...noticeAdmissions({ db, transaction, isClosed }),
    claimPublic(id: string) {
      return (
        !isClosed() &&
        db.prepare("INSERT OR IGNORE INTO public_occurrences VALUES(?)").run(id).changes === 1
      );
    },
    recorded(platform: string, installation: string, office: string, occurrence: string) {
      return (
        !isClosed() &&
        !!db
          .prepare("SELECT 1 FROM receipts WHERE occurrence=?")
          .get(JSON.stringify([platform, installation, office, occurrence]))
      );
    },
    start(
      receipt: Receipt,
      input: Readonly<{ text: string; attachments: readonly Readonly<{ name: string }>[] }> = {
        text: "",
        attachments: [],
      },
    ) {
      if (isClosed()) return undefined;
      return transaction(() => {
        const dm = [receipt.platform, receipt.installation, receipt.privateOfficeId];
        const route = JSON.stringify([...dm, receipt.privatePeerId, receipt.replyThreadId]);
        const occurrence = JSON.stringify([...dm, receipt.occurrenceId]);
        if (db.prepare("SELECT 1 FROM receipts WHERE occurrence=?").get(occurrence))
          return undefined;
        db.prepare("INSERT OR IGNORE INTO sessions VALUES(?,?)").run(route, randomUUID());
        const instance = db
          .prepare("SELECT instance FROM sessions WHERE route=?")
          .get(route)?.instance;
        if (typeof instance !== "string") throw new Error("No Run session registration");
        const workId = randomUUID();
        const inputRef = randomUUID();
        db.prepare("INSERT INTO inputs VALUES(?,?,?)").run(inputRef, workId, JSON.stringify(input));
        const anchor = {
          ...receipt,
          inputRef,
          version: 1 as const,
          sessionInstanceId: instance,
          workId,
        };
        if (!Value.Check(anchorSchema, anchor) || anchor.privatePeerId !== anchor.ownerUserId)
          throw new Error("Invalid Run receipt");
        const original = JSON.stringify(anchor);
        db.prepare("INSERT INTO receipts VALUES(?,?,?,?,?)").run(
          occurrence,
          workId,
          route,
          instance,
          original,
        );
        db.prepare("INSERT INTO turns VALUES(?,?,?,0,NULL)").run(workId, original, epoch);
        return bind(anchor, 0, admittedResetKey(input.text, anchor));
      });
    },
    retireEngine(instance: string) {
      if (isClosed()) return;
      transaction(() => {
        db.prepare(
          "UPDATE turns SET settled=? WHERE settled IS NULL AND work IN (SELECT work FROM pi_sessions WHERE instance=?)",
        ).run(Date.now(), instance);
        db.prepare(
          "DELETE FROM sessions WHERE instance IN (SELECT r.instance FROM receipts r JOIN pi_sessions p ON p.work=r.work WHERE p.instance=?)",
        ).run(instance);
      });
    },
    recover: recoverRecords({ db, epoch, transaction, bind, isClosed }),
    close() {
      if (isClosed()) return;
      markClosed();
      try {
        db.close();
      } finally {
        lease.close();
      }
    },
  });
}
