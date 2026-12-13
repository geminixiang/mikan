import { AdminCommandReply } from "./admin-command-reply.js";
import type { PrivateReply } from "./types.js";
import type { NoticeRegistration, Notice, QueueOutcome, ReceiptRun } from "./types.js";
import { registeredFileDestination } from "./conversation-runtime.js";
import { incompleteAttachmentNotice } from "./turn-start-error.js";
import { noticeId } from "./registered-notice.js";
import { slackReceiptJournal, slackReceiptSchema } from "./slack-receipt-reads.js";
import { forkSchema, replyFork, type AnswerPin } from "./reply-forks.js";
import { sharedReplyPeer } from "./file-outbox.js";
import { enqueueReply, openReplyOutbox } from "./reply-outbox.js";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import {
  firstDue,
  scheduleLabel,
  advancePeriodic,
  type ScheduleTiming,
  type ScheduleFiles,
} from "./periodic-schedules.js";
import { DatabaseSync } from "node:sqlite";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

type OfficeScope = Pick<
  ReceiptRun,
  "chat" | "officeView" | "workspaceProjection" | "sessionStorage" | "slackBlockKitStore"
>;
type EnterOffice = <T>(
  record: BoundHostRecord,
  consume: (scope: OfficeScope) => T,
) => Promise<Awaited<T>>;
type OfficeRecordFacts = HostFacts & {
  threadId?: string;
  sessionKey: string;
  resetKey?: string;
  forkPoint: ReturnType<typeof replyFork>["forkPoint"];
};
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
    fileInputOnly: Type.Optional(Type.Literal(true)),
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
CREATE TABLE IF NOT EXISTS private_previews(work TEXT PRIMARY KEY, message TEXT, reply TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS blocked_computers(platform TEXT NOT NULL,conversation TEXT NOT NULL,purpose TEXT NOT NULL,PRIMARY KEY(platform,conversation,purpose));
  CREATE TABLE IF NOT EXISTS registered_origins(child TEXT PRIMARY KEY,root TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS personal_jobs(id TEXT PRIMARY KEY, work TEXT NOT NULL, command TEXT NOT NULL, outcome TEXT, child TEXT UNIQUE);
  CREATE TABLE IF NOT EXISTS schedule_bindings(id TEXT PRIMARY KEY,work TEXT NOT NULL,due TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS schedule_fires(id TEXT PRIMARY KEY, schedule TEXT NOT NULL, due TEXT NOT NULL, phase TEXT NOT NULL, child TEXT UNIQUE,label TEXT NOT NULL, UNIQUE(schedule,due));
  CREATE TABLE IF NOT EXISTS personal_failures(work TEXT PRIMARY KEY, reason TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS personal_effects(work TEXT NOT NULL, task INTEGER NOT NULL, action TEXT NOT NULL, generation TEXT NOT NULL, input TEXT NOT NULL, receipt TEXT UNIQUE NOT NULL, state TEXT NOT NULL, PRIMARY KEY(work,task));
  CREATE TABLE IF NOT EXISTS owner_buttons(digest TEXT PRIMARY KEY, work TEXT NOT NULL, message TEXT NOT NULL, action TEXT NOT NULL, expires INTEGER NOT NULL, consumed TEXT UNIQUE);
  CREATE TABLE IF NOT EXISTS public_jobs(id TEXT PRIMARY KEY,target TEXT NOT NULL,command TEXT NOT NULL,finished INTEGER NOT NULL DEFAULT 0);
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

import type { NativeReceiptEvidence as ReadNativeClick } from "./types.js";
type ReadAnswer = (
  storage: ReturnType<OfficeScope["sessionStorage"]>,
  key: string,
  work: string,
) => Promise<AnswerPin | undefined>;
interface JournalBindings {
  planPrivateReply?: (platform: string, text: string, installation: string) => string[];
  disclosePrivateReply?: (text: string, preview: boolean) => string;
  connectSchedules?: (lookup: (record: object) => HostFacts | undefined) => ScheduleFiles;
  publicFileReceipt?: (message: object) => object | undefined;
}
export function startTurnJournal<H>(
  path: string,
  connectOffice: ConnectOffice,
  readNativeClick?: ReadNativeClick<H>,
  readAnswer?: ReadAnswer,
  {
    connectSchedules,
    publicFileReceipt,
    disclosePrivateReply,
    planPrivateReply,
  }: JournalBindings = {},
) {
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
    db.exec(schema + forkSchema + slackReceiptSchema);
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
  const records = new WeakMap<object, () => OfficeRecordFacts | undefined>();
  const schedules = connectSchedules?.((record) => records.get(record)?.());
  let outbox: ReturnType<typeof openReplyOutbox>;
  try {
    outbox = openReplyOutbox(db, transaction, function* () {
      for (const row of db
        .prepare(
          "SELECT r.work,r.original FROM receipts r JOIN turns t ON r.work=t.work AND r.original=t.anchor",
        )
        .iterate()) {
        const anchor: unknown = JSON.parse(String(row.original));
        if (Value.Check(anchorSchema, anchor) && row.work === anchor.workId)
          yield {
            work: anchor.workId,
            target: { ...replyDestination(db, anchor), kind: "direct" as const },
          };
      }
    });
  } catch (error) {
    db.close();
    lease.close();
    throw error;
  }
  const bind = bindTurn(
    {
      db,
      epoch,
      isClosed: () => closed,
      transaction,
      schedules,
      file: outbox.file,
      disclosePrivateReply,
      planPrivateReply,
    },
    records,
    connectOffice((record) => records.get(record)?.()),
    readAnswer,
  );
  return journalOperations({
    readNativeClick,
    schedules,
    publicFileReceipt,
    file: outbox.file,
    connectOutbox: outbox.connect,
    stagePublic: outbox.stagePublic,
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

interface SlackAdmission {
  key: string;
  user: string;
  action: boolean;
}
interface PublicFailureDestination {
  telegramTopic?: number;
  parentMessageId?: string;
  kind: string;
  type: string;
  actor: string;
  platform: string;
  installation: string;
  conversation: string;
  thread?: string;
  occurrence: string;
  nativeId?: string;
  responder: { postNotice?(text: string): Promise<void> };
}
interface JournalContext {
  schedules?: ScheduleFiles;
  db: DatabaseSync;
  epoch: string;
  isClosed(): boolean;
  transaction<T>(body: () => T): T;
}

function replyDestination(db: DatabaseSync, anchor: Anchor) {
  return {
    platform: anchor.platform,
    installation: anchor.installation,
    office: anchor.privateOfficeId,
    peer: anchor.privatePeerId,
    thread: anchor.replyThreadId,
    occurrence: originOccurrence(db, anchor.workId) ?? anchor.occurrenceId,
  };
}
function officeAdmission(
  db: DatabaseSync,
  records: WeakMap<BoundHostRecord, () => OfficeRecordFacts | undefined>,
  anchor: Anchor,
  current: () => boolean,
  { forkPoint, resetKey }: Pick<OfficeRecordFacts, "forkPoint" | "resetKey">,
) {
  const work = anchor.workId;
  const record = Object.freeze({}) as BoundHostRecord;
  records.set(record, () => {
    const platform = anchor.platform;
    if (!current() || (platform !== "slack" && platform !== "discord" && platform !== "telegram"))
      return undefined;
    return {
      office: { platform, conversationId: anchor.privateOfficeId },
      kind: "direct" as const,
      installation: anchor.installation,
      owner: anchor.ownerUserId,
      peer: anchor.privatePeerId,
      occurrence: originOccurrence(db, work) ?? anchor.occurrenceId,
      work,
      threadId: anchor.replyThreadId ?? undefined,
      sessionKey: anchor.replyThreadId
        ? `${anchor.privateOfficeId}:${anchor.replyThreadId}`
        : anchor.privateOfficeId,
      stored: anchor.encodedCause,
      forkPoint,
      resetKey,
    };
  });
  return record;
}
function receiptFileSender(
  db: DatabaseSync,
  anchor: Anchor,
  current: () => boolean,
  file: JournalOperations["file"],
) {
  return async function attachBytes(
    content: Uint8Array,
    filename: string,
    title: string | undefined,
    task: number,
  ) {
    if (arguments.length > 4) throw Error("Unexpected attachment selector");
    if (!current()) throw Error("Inactive file delivery");
    return file(
      { work: anchor.workId, task },
      { ...replyDestination(db, anchor), kind: "direct" },
      content,
      filename,
      title,
    );
  };
}
function stagedBatch(db: DatabaseSync, anchor: Anchor, current: () => boolean) {
  return {
    hasAttachments: () =>
      current() &&
      !!db
        .prepare(
          "SELECT 1 FROM inputs WHERE ref=? AND work=? AND json_array_length(content,'$.attachments')>0",
        )
        .get(anchor.inputRef, anchor.workId),
    finishAttachments: (
      attachments: readonly Readonly<{ name: string; workspaceFile: string }>[],
    ) =>
      current() &&
      db
        .prepare(`UPDATE inputs SET content=json_set(content,'$.attachments',json(?))
      WHERE ref=? AND work=? AND json_type(content,'$.attachments')='null'`)
        .run(JSON.stringify(attachments), anchor.inputRef, anchor.workId).changes === 1,
  };
}
function storeFinalParts(
  db: DatabaseSync,
  reply: string,
  parts: readonly string[],
  buttons: readonly string[],
) {
  const insert = db.prepare(
    "INSERT INTO private_reply_parts(reply,part,version,text,suggestions) VALUES(?,?,1,?,?)",
  );
  parts.forEach((text, index) =>
    insert.run(reply, index, text, JSON.stringify(index === parts.length - 1 ? buttons : [])),
  );
}
function streamProgress(
  db: DatabaseSync,
  work: string,
  current: () => boolean,
  transaction: JournalContext["transaction"],
) {
  return {
    confirmPreview(message: string, stream = false) {
      if (!current()) return;
      transaction(() => {
        if (
          !db
            .prepare("UPDATE private_previews SET message=? WHERE work=? AND message IS NULL")
            .run(message, work).changes
        )
          return;
        if (stream)
          db.prepare("INSERT INTO private_streams(work,phase) VALUES(?,'open')").run(work);
      });
    },
    claimPreviewClose() {
      return (
        current() &&
        db
          .prepare("UPDATE private_streams SET phase='closing' WHERE work=? AND phase='open'")
          .run(work).changes === 1
      );
    },
    confirmPreviewClose() {
      if (current())
        db.prepare(
          "UPDATE private_streams SET phase='closed' WHERE work=? AND phase='closing'",
        ).run(work);
    },
  };
}
function boundReply(
  context: JournalContext & Pick<JournalBindings, "disclosePrivateReply" | "planPrivateReply">,
  anchor: Anchor,
  replyId: string,
  current: () => boolean,
  fence: number,
) {
  const { db, epoch, isClosed, transaction } = context;
  const work = anchor.workId;
  let presentation: { answer: string; buttons: string[] } | undefined;
  return {
    finalSuggestions(answer: string, values: readonly string[]) {
      if (!current() || !context.disclosePrivateReply) return;
      presentation = {
        answer,
        buttons: values
          .slice(0, 2)
          .filter((v) => typeof v === "string" && v.trim() && v.length <= 128 && !/[\r\n]/.test(v))
          .map((v) => context.disclosePrivateReply!(v, false)),
      };
    },
    displayText: (text: string) =>
      current() ? context.disclosePrivateReply?.(text, false) : undefined,
    previewText(text: string) {
      return current() ? context.disclosePrivateReply?.(text, true) : undefined;
    },
    confirmedPreview() {
      const id =
        current() &&
        db.prepare("SELECT message FROM private_previews WHERE work=?").get(work)?.message;
      return typeof id === "string" ? id : undefined;
    },
    previewTarget() {
      if (!current()) return;
      const row = db.prepare("SELECT message FROM private_previews WHERE work=?").get(work);
      if (row) return typeof row.message === "string" ? row.message : undefined;
      return db.prepare("INSERT OR IGNORE INTO private_previews(work) VALUES(?)").run(work)
        .changes === 1
        ? null
        : undefined;
    },
    ...streamProgress(db, work, current, transaction),
    replyId,
    settle(text?: PrivateReply) {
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
          db.prepare(
            "UPDATE schedule_fires SET phase='settled' WHERE child=? AND phase='started'",
          ).run(work);
          db.prepare("UPDATE private_previews SET reply=? WHERE work=?").run(replyId, work);
          const confirmed = db
            .prepare("SELECT message FROM private_previews WHERE reply=?")
            .get(replyId)?.message;
          const final =
            text ??
            (typeof confirmed === "string" ? "This run ended without a final answer." : undefined);
          if (final !== undefined) {
            const disclosed =
              final instanceof AdminCommandReply
                ? final.forSettlement(work)
                : context.disclosePrivateReply
                  ? context.disclosePrivateReply(final, false)
                  : final;
            enqueueReply(db, replyId, replyDestination(db, anchor), disclosed);
            if (context.planPrivateReply || typeof confirmed === "string") {
              const parts = context.planPrivateReply?.(
                anchor.platform,
                disclosed,
                anchor.installation,
              ) ?? [disclosed];
              storeFinalParts(
                db,
                replyId,
                parts,
                presentation?.answer === final ? presentation.buttons : [],
              );
            }
          }
          return true;
        })
      );
    },
  };
}
function bindTurn(
  context: JournalContext &
    Pick<JournalOperations, "file"> &
    Pick<JournalBindings, "disclosePrivateReply" | "planPrivateReply">,
  records: WeakMap<BoundHostRecord, () => OfficeRecordFacts | undefined>,
  enter: EnterOffice,
  readAnswer?: ReadAnswer,
) {
  const { db, epoch, isClosed, transaction, schedules, file } = context;
  return (anchor: Anchor, fence: number, resetKey?: string) => {
    const work = anchor.workId;
    const replyId = randomUUID();
    const current = () =>
      !isClosed() &&
      !!db
        .prepare(`SELECT 1 ${currentRows} AND t.work=? AND t.holder=? AND t.fence=?`)
        .get(work, epoch, fence);
    const engineMatches = (instance: string, conversation: number) =>
      current() &&
      !!db
        .prepare("SELECT 1 FROM pi_sessions WHERE work=? AND instance=? AND conversation=?")
        .get(work, instance, conversation);
    const { forkPoint, pinAnswer } = replyFork(db, anchor, replyId, current, engineMatches);
    const record = officeAdmission(db, records, anchor, current, { forkPoint, resetKey });
    return Object.freeze({
      record,
      withOffice: <T>(consume: (scope: OfficeScope) => T) => enter(record, consume),
      anchor: Object.freeze(anchor),
      ...stagedBatch(db, anchor, current),
      attachBytes: receiptFileSender(db, anchor, current, file),
      registeredInput: () => (current() ? registeredInput(db, anchor) : undefined),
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
          return engineMatches(instance, conversation);
        });
      },
      engineMatches,
      forkPoint,
      async captureAnswer() {
        if (
          arguments.length ||
          !readAnswer ||
          !current() ||
          !db.prepare("SELECT 1 FROM pi_sessions WHERE work=?").get(work)
        )
          return;
        const key = anchor.replyThreadId
          ? `${anchor.privateOfficeId}:${anchor.replyThreadId}`
          : anchor.privateOfficeId;
        const pin = await enter(record, (scope) => readAnswer(scope.sessionStorage(), key, work));
        if (pin) pinAnswer(pin);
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
      ...boundReply(context, anchor, replyId, current, fence),
      ...registrations({ db, work, current, isClosed, transaction }, schedules, record),
      ...operationReceipts({ db, work, current, isClosed, transaction }),
      ...mutationClaims({ db, transaction, isClosed, current, work }),
    });
  };
}

type BoundWorkState = Pick<JournalContext, "db" | "isClosed" | "transaction"> & {
  work: string;
  current(): boolean;
};
function registrations(
  { db, work, current, isClosed }: BoundWorkState,
  files: ScheduleFiles | undefined,
  record: BoundHostRecord,
) {
  function register(timing: ScheduleTiming) {
    if (!files || !current()) return undefined;
    const label = scheduleLabel(timing.text),
      due = firstDue(timing);
    if (!label || !due) return undefined;
    const id = files.register(record, timing);
    if (!current()) return undefined;
    db.prepare("INSERT INTO schedule_bindings VALUES(?,?,?)").run(id, work, due);
    return Object.freeze({ label });
  }
  return {
    rememberButton(message: string, action: string, value: string) {
      if (!current() || !message || !action || !value) return false;
      db.prepare("INSERT INTO owner_buttons VALUES(?,?,?,?,?,NULL)").run(
        buttonDigest(value),
        work,
        message,
        action,
        Date.now() + 300_000,
      );
      return true;
    },
    registerJob(command: string) {
      if (!current() || !command.trim()) return undefined;
      const id = randomUUID();
      db.prepare("INSERT INTO personal_jobs VALUES(?,?,?,NULL,NULL)").run(id, work, command);
      return Object.freeze({
        complete(outcome: { status: "exited" | "stopped" | "unknown"; exitCode?: number }) {
          if (
            arguments.length !== 1 ||
            isClosed() ||
            !outcome ||
            !["exited", "stopped", "unknown"].includes(outcome.status) ||
            !Object.keys(outcome).every((k) => k === "status" || k === "exitCode") ||
            (outcome.exitCode !== undefined &&
              (!Number.isSafeInteger(outcome.exitCode) ||
                outcome.exitCode < 0 ||
                outcome.exitCode > 255))
          )
            return false;
          return (
            db
              .prepare(
                `UPDATE personal_jobs SET outcome=? WHERE id=? AND outcome IS NULL AND EXISTS(SELECT 1 FROM receipts r JOIN sessions s ON s.route=r.route AND s.instance=r.instance WHERE r.work=personal_jobs.work)`,
              )
              .run(JSON.stringify({ status: outcome.status, exitCode: outcome.exitCode }), id)
              .changes === 1
          );
        },
      });
    },
    registerPeriodic(input: { text: string; cron: string; timezone: string }) {
      return register(input);
    },
    registerOnce(input: { text: string; at: string }) {
      return register(input);
    },
  };
}
function operationReceipts({ db, work, current, transaction }: BoundWorkState) {
  type Reason =
    | "blocked"
    | "policy"
    | "provider_miss"
    | "stale"
    | "absent"
    | "login_disabled"
    | "invalid"
    | "unknown";
  function recordPersonalFailure(reason: Reason, action?: string) {
    if (current())
      db.prepare(
        `INSERT INTO personal_failures VALUES(?,?) ON CONFLICT(work) DO UPDATE SET reason=excluded.reason WHERE excluded.reason='unknown'`,
      ).run(work, action && reason !== "unknown" ? `${reason}:${action}` : reason);
  }
  function personalFailure():
    | { reason: Reason | "confirmed" | "claimed"; action?: string }
    | undefined {
    if (!current()) return;
    const effect = (state: string) =>
      !!db
        .prepare("SELECT 1 FROM personal_effects WHERE work=? AND state=? LIMIT 1")
        .get(work, state);
    const stored = db
      .prepare("SELECT reason FROM personal_failures WHERE work=?")
      .get(work)?.reason;
    if (stored === "unknown") return { reason: "unknown" };
    if (effect("claimed")) return { reason: "claimed" };
    if (stored === undefined) return;
    const [reason, action] = typeof stored === "string" ? stored.split(":") : [];
    if (
      reason !== "blocked" &&
      reason !== "policy" &&
      reason !== "provider_miss" &&
      reason !== "stale" &&
      reason !== "absent" &&
      reason !== "login_disabled" &&
      reason !== "invalid"
    )
      return { reason: "unknown" };
    return { reason: effect("acknowledged") ? "confirmed" : reason, action };
  }
  return {
    recordPersonalFailure,
    personalFailure,
    stagePersonalOperation(task: number, action: string, generation: string, input: string) {
      if (!current() || !Number.isSafeInteger(task) || task < 0 || !generation || !action)
        return undefined;
      const receipt = transaction(() => {
        if (
          !current() ||
          db
            .prepare(
              "SELECT 1 FROM personal_effects WHERE work=? AND action=? AND input=? AND state='claimed'",
            )
            .get(work, action, input)
        )
          return undefined;
        db.prepare("INSERT OR IGNORE INTO personal_effects VALUES(?,?,?,?,?,?,'prepared')").run(
          work,
          task,
          action,
          generation,
          input,
          randomUUID(),
        );
        return db
          .prepare(
            "SELECT receipt FROM personal_effects WHERE work=? AND task=? AND action=? AND generation=? AND input=? AND state='prepared'",
          )
          .get(work, task, action, generation, input)?.receipt;
      });
      if (typeof receipt !== "string") return undefined;
      const binding = [receipt, work, task, action, generation, input];
      const match = "receipt=? AND work=? AND task=? AND action=? AND generation=? AND input=?";
      const advance = (before: string, after: string) =>
        current() &&
        db
          .prepare(`UPDATE personal_effects SET state=? WHERE ${match} AND state=?`)
          .run(after, ...binding, before).changes === 1;
      return Object.freeze({
        readGeneration() {
          if (!current()) return undefined;
          const stored = db
            .prepare(`SELECT generation FROM personal_effects WHERE ${match} AND state='prepared'`)
            .get(...binding)?.generation;
          return typeof stored === "string" ? stored : undefined;
        },
        claim: () => !personalFailure() && advance("prepared", "claimed"),
        acknowledge: () => advance("claimed", "acknowledged"),
        refuse: (reason: Reason) =>
          transaction(() => {
            advance("claimed", "refused");
            recordPersonalFailure(reason, action);
          }),
      });
    },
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

interface JournalOperations<H = unknown>
  extends JournalContext, Pick<JournalBindings, "publicFileReceipt"> {
  file: ReturnType<typeof openReplyOutbox>["file"];
  readNativeClick?: ReadNativeClick<H>;
  connectOutbox: ReturnType<typeof openReplyOutbox>["connect"];
  stagePublic: ReturnType<typeof openReplyOutbox>["stagePublic"];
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
          `SELECT t.work,t.anchor,t.fence,t.holder,json_type(i.content,'$.attachments') AS batch ${currentRows} AND t.holder<>? AND (? IS NULL OR json_extract(t.anchor,'$.platform')=?) AND (? IS NULL OR json_extract(t.anchor,'$.installation')=?)`,
        )
        .all(epoch, platform ?? null, platform ?? null, installation ?? null, installation ?? null)
        .flatMap((row) => {
          if (typeof row.anchor !== "string" || typeof row.fence !== "number") return [];
          const anchor: unknown = JSON.parse(row.anchor);
          if (!Value.Check(anchorSchema, anchor) || anchor.privatePeerId !== anchor.ownerUserId)
            return [];
          if (row.batch === "null") {
            db.prepare("UPDATE turns SET settled=? WHERE work=?").run(Date.now(), anchor.workId);
            enqueueReply(
              db,
              randomUUID(),
              replyDestination(db, anchor),
              incompleteAttachmentNotice,
            );
            return [];
          }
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

function buttonDigest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function registeredInput(db: DatabaseSync, anchor: Anchor) {
  const occurrence = originOccurrence(db, anchor.workId);
  if (!occurrence) return undefined;
  const text = db
    .prepare("SELECT json_extract(content,'$.text') AS text FROM inputs WHERE ref=? AND work=?")
    .get(anchor.inputRef, anchor.workId)?.text;
  return typeof text === "string" ? { occurrence, text } : undefined;
}
function originOccurrence(db: DatabaseSync, work: string) {
  const row = db
    .prepare(
      "SELECT json_extract(r.original,'$.occurrenceId') AS occurrence FROM registered_origins g JOIN receipts r ON r.work=g.root WHERE g.child=?",
    )
    .get(work);
  return typeof row?.occurrence === "string" ? row.occurrence : undefined;
}
function insertChild(context: FireContext, a: Anchor, occurrenceId: string, text: string) {
  const work = context.insert(
    {
      platform: a.platform,
      installation: a.installation,
      privateOfficeId: a.privateOfficeId,
      ownerUserId: a.ownerUserId,
      privatePeerId: a.privatePeerId,
      occurrenceId,
      replyThreadId: a.replyThreadId,
      encodedCause: a.encodedCause,
    },
    { text, attachments: [] },
  );
  if (work)
    context.db
      .prepare(
        "INSERT INTO registered_origins VALUES(?,COALESCE((SELECT root FROM registered_origins WHERE child=?),?))",
      )
      .run(work.anchor.workId, a.workId, a.workId);
  return work;
}
type JournalInput = Readonly<{
  text: string;
  attachments: readonly Readonly<{ name: string }>[] | null;
}>;
function turnWriter({ db, epoch, bind }: Pick<JournalOperations, "db" | "epoch" | "bind">) {
  return function insert(
    receipt: Receipt,
    input: JournalInput,
    nativeAdmission = false,
    terminalNotice?: string,
  ) {
    const dm = [receipt.platform, receipt.installation, receipt.privateOfficeId];
    const route = JSON.stringify([...dm, receipt.privatePeerId, receipt.replyThreadId]);
    const occurrence = JSON.stringify([...dm, receipt.occurrenceId]);
    if (db.prepare("SELECT 1 FROM receipts WHERE occurrence=?").get(occurrence)) return undefined;
    db.prepare("INSERT OR IGNORE INTO sessions VALUES(?,?)").run(route, randomUUID());
    const instance = db.prepare("SELECT instance FROM sessions WHERE route=?").get(route)?.instance;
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
    db.prepare("INSERT INTO turns VALUES(?,?,?,0,?)").run(
      workId,
      original,
      epoch,
      terminalNotice === undefined ? null : Date.now(),
    );
    const work = bind(
      anchor,
      0,
      nativeAdmission ? admittedResetKey(input.text, anchor) : undefined,
    );
    if (terminalNotice !== undefined)
      enqueueReply(db, work.replyId, replyDestination(db, anchor), terminalNotice);
    return work;
  };
}
function reportUnobservedJobs(db: DatabaseSync) {
  const rows = db
    .prepare(
      `SELECT j.id,j.command,r.original FROM personal_jobs j JOIN receipts r ON r.work=j.work WHERE j.child IS NULL AND (j.outcome IS NULL OR json_extract(j.outcome,'$.status')='unknown')`,
    )
    .all();
  for (const row of rows) {
    const a: unknown = JSON.parse(String(row.original));
    if (!Value.Check(anchorSchema, a)) throw new Error("Invalid job registration");
    const notice = `job-outcome:${row.id}`;
    enqueueReply(
      db,
      notice,
      replyDestination(db, a),
      `Job ${row.command}: Interrupted; outcome unknown`,
    );
    db.prepare("UPDATE personal_jobs SET outcome=?, child=? WHERE id=?").run(
      JSON.stringify({ status: "unknown" }),
      notice,
      row.id!,
    );
  }
}
function reportOfflineTicks(db: DatabaseSync, now: Date, files?: ScheduleFiles) {
  const rows = db
    .prepare(
      `SELECT s.id,s.due,r.original FROM schedule_bindings s JOIN receipts r ON r.work=s.work JOIN sessions i ON i.route=r.route AND i.instance=r.instance WHERE s.due<=?`,
    )
    .all(now.toISOString());
  const defs = rows.length ? files?.recover() : undefined;
  for (const row of rows) {
    const rule = defs?.get(String(row.id));
    if (!rule || !("cron" in rule) || !rule.current()) continue;
    const a: unknown = JSON.parse(String(row.original));
    if (!Value.Check(anchorSchema, a)) throw new Error("Invalid periodic schedule registration");
    const missed = advancePeriodic(db, String(row.id), rule, String(row.due), now)!;
    enqueueReply(
      db,
      `offline:${row.id}:${row.due}`,
      replyDestination(db, a),
      `Missed ${missed.count} runs of ${scheduleLabel(rule.text)} while offline; next run at ${missed.next}`,
    );
  }
}
function reportInterruptedFires({
  db,
  transaction,
  schedules,
}: Pick<JournalContext, "db" | "transaction" | "schedules">) {
  transaction(() => {
    reportUnobservedJobs(db);
    reportOfflineTicks(db, new Date(), schedules);
    const unfinished = db
      .prepare(
        `SELECT f.id,f.child,f.phase,f.due,f.label,r.original FROM schedule_fires f JOIN schedule_bindings s ON s.id=f.schedule JOIN receipts r ON r.work=s.work WHERE f.phase IN ('queued','started')`,
      )
      .all();
    for (const row of unfinished) {
      const a: unknown = JSON.parse(String(row.original));
      if (!Value.Check(anchorSchema, a) || typeof row.id !== "string")
        throw new Error("Invalid schedule fire registration");
      const message =
        row.phase === "queued" && row.child === null
          ? "Missed after restart; did not start"
          : "Interrupted; outcome unknown";
      enqueueReply(db, row.id, replyDestination(db, a), `${row.label} (${row.due}): ${message}`);
      if (typeof row.child === "string")
        db.prepare("UPDATE turns SET settled=? WHERE work=? AND settled IS NULL").run(
          Date.now(),
          row.child,
        );
      db.prepare("UPDATE schedule_fires SET phase='reported' WHERE id=?").run(row.id);
    }
  });
}
type FireContext = Pick<JournalContext, "db" | "isClosed" | "transaction"> & {
  insert: ReturnType<typeof turnWriter>;
};
type Installation = Readonly<{ platform: string; installation: string }>;
const matchesInstallation = `(? IS NULL OR (json_extract(r.original,'$.platform')=? AND json_extract(r.original,'$.installation')=?))`;
function completedJobs({ db, isClosed, transaction, insert }: FireContext) {
  return {
    acceptCompletedJobs(source?: Installation) {
      if (isClosed()) return [];
      return transaction(() =>
        db
          .prepare(
            `SELECT j.id,j.command,j.outcome,r.original FROM personal_jobs j JOIN receipts r ON r.work=j.work JOIN sessions s ON s.route=r.route AND s.instance=r.instance WHERE j.outcome IS NOT NULL AND json_extract(j.outcome,'$.status')!='unknown' AND j.child IS NULL AND ${matchesInstallation}`,
          )
          .all(source?.platform ?? null, source?.platform ?? null, source?.installation ?? null)
          .flatMap((j) => {
            const a: unknown = JSON.parse(String(j.original));
            if (!Value.Check(anchorSchema, a)) return [];
            const child = insertChild(
              { insert, db, transaction, isClosed },
              a,
              `job:${j.id}`,
              `Job ${j.command}: ${j.outcome}`,
            );
            if (!child) return [];
            db.prepare("UPDATE personal_jobs SET child=? WHERE id=?").run(
              child.anchor.workId,
              j.id!,
            );
            return [child];
          }),
      );
    },
  };
}
function dueFires({
  db,
  isClosed,
  transaction,
  insert,
  schedules,
}: FireContext & { schedules?: ScheduleFiles }) {
  return {
    acceptDueFires(source?: Installation) {
      if (isClosed()) return [];
      return transaction(() => {
        const rows = db
          .prepare(
            `SELECT s.id,s.due FROM schedule_bindings s JOIN receipts r ON r.work=s.work JOIN sessions i ON i.route=r.route AND i.instance=r.instance WHERE s.due<=? AND NOT EXISTS(SELECT 1 FROM schedule_fires f WHERE f.schedule=s.id AND f.due=s.due) AND ${matchesInstallation}`,
          )
          .all(
            new Date().toISOString(),
            source?.platform ?? null,
            source?.platform ?? null,
            source?.installation ?? null,
          );
        const defs = rows.length ? schedules?.recover() : undefined;
        return rows.flatMap((row) => {
          const key = String(row.id),
            rule = defs?.get(key);
          if (!rule?.current()) return [];
          const id = JSON.stringify([key, row.due]);
          db.prepare("INSERT INTO schedule_fires VALUES(?,?,?,'queued',NULL,?)").run(
            id,
            row.id!,
            row.due!,
            scheduleLabel(rule.text),
          );
          advancePeriodic(db, key, rule, String(row.due), new Date(String(row.due)));
          return Object.freeze({
            start() {
              if (arguments.length || isClosed()) return undefined;
              return transaction(() => {
                const registered = db
                  .prepare(
                    `SELECT r.original FROM schedule_fires f JOIN schedule_bindings s ON s.id=f.schedule JOIN receipts r ON r.work=s.work JOIN sessions i ON i.route=r.route AND i.instance=r.instance WHERE f.id=? AND f.phase='queued'`,
                  )
                  .get(id);
                if (
                  !registered ||
                  typeof registered.original !== "string" ||
                  !rule.current() ||
                  !schedules?.recover().get(key)?.current()
                )
                  return undefined;
                const a: unknown = JSON.parse(registered.original);
                if (!Value.Check(anchorSchema, a)) return undefined;
                const work = insertChild(
                  { insert, db, transaction, isClosed },
                  a,
                  `schedule:${id}`,
                  rule.text,
                );
                if (work)
                  db.prepare("UPDATE schedule_fires SET phase='started',child=? WHERE id=?").run(
                    work.anchor.workId,
                    id,
                  );
                return work;
              });
            },
          });
        });
      });
    },
  };
}
function buttonClaims<H>({
  db,
  isClosed,
  transaction,
  insert,
  readNativeClick,
}: FireContext & { readNativeClick?: ReadNativeClick<H> }) {
  return {
    consumeButton(handle: H) {
      if (isClosed() || !handle || typeof handle !== "object") return undefined;
      const facts = readNativeClick?.(handle);
      if (
        !facts?.click ||
        facts.origin !== "owner_action" ||
        facts.kind !== "direct" ||
        !facts.peer ||
        facts.peer !== facts.user ||
        facts.click.channel !== facts.office.conversationId ||
        !facts.click.value
      )
        return undefined;
      const actual = {
        ...facts,
        click: facts.click,
        platform: facts.office.platform,
        office: facts.office.conversationId,
      };
      return transaction(() => {
        const digest = buttonDigest(actual.click.value);
        const row = db
          .prepare(
            `SELECT r.original,b.expires,b.consumed FROM owner_buttons b JOIN receipts r ON r.work=b.work JOIN sessions s ON s.route=r.route AND s.instance=r.instance WHERE b.digest=? AND b.message=? AND b.action=?`,
          )
          .get(digest, actual.click.message, actual.click.actionId);
        if (typeof row?.original !== "string") return undefined;
        const a: unknown = JSON.parse(row.original);
        if (
          !Value.Check(anchorSchema, a) ||
          a.platform !== actual.platform ||
          a.installation !== actual.installation ||
          a.privateOfficeId !== actual.office ||
          a.ownerUserId !== actual.user ||
          a.privatePeerId !== actual.user ||
          typeof row.expires !== "number"
        )
          return undefined;
        if (row.consumed !== null || row.expires <= Date.now()) return "unavailable" as const;
        const work = insertChild(
          { insert, db, transaction, isClosed },
          a,
          actual.occurrence,
          actual.click.actionId,
        );
        if (work)
          db.prepare("UPDATE owner_buttons SET consumed=? WHERE digest=?").run(
            work.anchor.workId,
            digest,
          );
        return work;
      });
    },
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
  function finishPublicJob(id: string, text: string) {
    if (isClosed()) return false;
    return transaction(() => {
      const row = db
        .prepare("UPDATE public_jobs SET finished=1 WHERE id=? AND finished=0 RETURNING target")
        .get(id);
      if (!row) return false;
      const facts: unknown = JSON.parse(String(row.target));
      if (!Value.Check(registrationSchema, facts))
        throw new Error("Invalid public job registration");
      const target = { ...facts, thread: facts.thread };
      db.prepare("INSERT INTO pending_notices VALUES(?,?,?,?)").run(
        noticeId(target),
        target.address.platform,
        JSON.stringify(target),
        JSON.stringify({ kind: "job-completed", text }),
      );
      return true;
    });
  }
  for (const row of db.prepare("SELECT id,command FROM public_jobs WHERE finished=0").all())
    finishPublicJob(String(row.id), `Job ${row.command}: Interrupted; outcome unknown`);
  return {
    registerPublicJob(id: string, facts: NoticeRegistration, command: string) {
      return (
        !isClosed() &&
        db
          .prepare("INSERT OR IGNORE INTO public_jobs(id,target,command) VALUES(?,?,?)")
          .run(id, JSON.stringify(facts), command).changes === 1
      );
    },
    finishPublicJob,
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
  if (anchor.fileInputOnly || text.trim() !== "/new") return undefined;
  return anchor.replyThreadId
    ? `${anchor.privateOfficeId}:${anchor.replyThreadId}`
    : anchor.privateOfficeId;
}

function publicDestination(facts: PublicFailureDestination) {
  const { platform, installation, conversation: office, occurrence } = facts;
  const topic = platform === "telegram" && facts.telegramTopic !== undefined;
  const peer =
    facts.kind === "shared" && ["message", "mention"].includes(facts.type)
      ? topic
        ? "telegram-topic"
        : sharedReplyPeer(platform, facts.thread, facts.parentMessageId)
      : JSON.stringify([facts.kind, facts.type, facts.actor]);
  const thread = topic
    ? String(facts.telegramTopic)
    : (facts.thread ?? facts.parentMessageId ?? null);
  return { platform, installation, office, thread, occurrence, peer };
}
function publicFailureOutbox(
  db: DatabaseSync,
  isClosed: () => boolean,
  connectOutbox: JournalOperations["connectOutbox"],
) {
  return async function (
    facts: PublicFailureDestination,
    notice?: string,
    retry?: "native-route-only",
  ) {
    const destination = publicDestination(facts);
    const { platform, installation, office, peer, occurrence, thread } = destination;
    const delivery = JSON.stringify([platform, installation, office, facts.nativeId]);
    if (isClosed() || !db.prepare("SELECT 1 FROM public_occurrences WHERE id=?").get(delivery))
      return;
    const id =
      (retry === "native-route-only" ? "public-start:native-only:" : "public-start:") + delivery;
    if (notice === undefined) {
      if (peer === "discord-thread" || peer === "discord-parent-message")
        db.prepare(
          "UPDATE replies SET peer=? WHERE id=? AND peer='shared' AND occurrence=? AND thread=?",
        ).run(peer, id, occurrence, thread ?? null);
      if (
        !db
          .prepare("SELECT 1 FROM replies WHERE id=? AND peer=? AND occurrence=? AND thread IS ?")
          .get(id, peer, occurrence, thread ?? null)
      )
        return;
    } else enqueueReply(db, id, destination, notice);
    await connectOutbox(undefined).send(id, async (text) => {
      if (!facts.responder.postNotice) throw new Error("No bound notice sender");
      await facts.responder.postNotice(text);
    });
  };
}
function publicClaims({
  db,
  isClosed,
  transaction,
  stagePublic,
}: Pick<JournalOperations, "db" | "isClosed" | "transaction" | "stagePublic">) {
  function claimPublic(id: string, slack?: SlackAdmission): boolean;
  function claimPublic(
    id: string,
    slack?: SlackAdmission,
    staging?: PublicFailureDestination,
  ): boolean | ReturnType<typeof stagePublic>;
  function claimPublic(id: string, slack?: SlackAdmission, staging?: PublicFailureDestination) {
    if (isClosed()) return false;
    if (slack) {
      const row = db.prepare("SELECT route FROM slack_receipt_bindings WHERE delivery=?").get(id);
      if (row) {
        const [key, user, action] = JSON.parse(String(row.route));
        if (slack.key !== key || slack.user !== user || slack.action !== (action !== null))
          throw new Error("Mismatched Slack admission");
      }
    }
    const insertOccurrence = () =>
      db.prepare("INSERT OR IGNORE INTO public_occurrences VALUES(?)").run(id).changes === 1;
    if (!staging) return insertOccurrence();
    const replyId = "public-start:native-only:" + id;
    return transaction(
      () =>
        insertOccurrence() &&
        stagePublic(replyId, publicDestination(staging), incompleteAttachmentNotice),
    );
  }
  return claimPublic;
}
function journalOperations<H>({
  publicFileReceipt,
  file,
  readNativeClick,
  connectOutbox,
  stagePublic,
  schedules,
  facts,
  db,
  epoch,
  lease,
  isClosed,
  markClosed,
  transaction,
  bind,
}: JournalOperations<H>) {
  const insert = turnWriter({ db, epoch, bind });
  const fireContext = { db, transaction, isClosed, insert, schedules };
  reportInterruptedFires({ db, transaction, schedules });
  return Object.freeze({
    connectOutbox,
    async attachBytes(
      message: object,
      bytes: Uint8Array,
      name: string,
      title: string | undefined,
      task: number,
    ) {
      if (arguments.length > 5) throw Error("Unexpected attachment selector");
      const origin = registeredFileDestination(message, publicFileReceipt?.(message));
      if (!origin) throw Error("No admitted file destination");
      await file({ work: origin.work, task }, origin.target, bytes, name, title);
    },
    facts,
    ...completedJobs(fireContext),
    ...dueFires(fireContext),
    ...buttonClaims({ ...fireContext, readNativeClick }),
    ...noticeAdmissions({ db, transaction, isClosed }),
    ...slackReceiptJournal(db),
    recordComputerReadiness(
      platform: string,
      conversation: string,
      purpose: "desktop" | "run",
      blocked: boolean,
    ) {
      if (isClosed()) throw Error("Run journal closed");
      db.prepare(
        blocked
          ? "INSERT OR IGNORE INTO blocked_computers(platform,conversation,purpose) VALUES(?,?,?)"
          : "DELETE FROM blocked_computers WHERE platform=? AND conversation=? AND purpose=?",
      ).run(platform, conversation, purpose);
    },
    publicFailure: publicFailureOutbox(db, isClosed, connectOutbox),
    claimPublic: publicClaims({ db, isClosed, transaction, stagePublic }),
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
      input: JournalInput = {
        text: "",
        attachments: [],
      },
      terminalNotice?: string,
    ) {
      if (isClosed()) return undefined;
      return transaction(() => insert(receipt, input, true, terminalNotice));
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
