import { NoticeRefused } from "../adapters/types.js";
import type { EventPayload, ScheduleTiming } from "../events/types.js";
import { makeThreadSessionKey } from "../sessions/session-key.js";
import { AdminCommandReply } from "./admin-command-reply.js";
import type { GitHubContinuation, PrivateReply, DeliveryAuthority } from "./types.js";
import type {
  NoticeRegistration,
  Notice,
  QueueOutcome,
  ReceiptOffice as OfficeScope,
  ReceiptInput,
} from "./types.js";
import { registeredFileDestination } from "./conversation-runtime.js";
import { incompleteAttachmentNotice } from "./turn-start-error.js";
import { noticeId } from "./registered-notice.js";
import { slackReceiptJournal, slackReceiptSchema } from "./slack-receipt-reads.js";
import { forkSchema, replyFork, type AnswerPin } from "./reply-forks.js";
import { sharedReplyPeer } from "./file-outbox.js";
import { privateDeliveryRoute } from "./delivery-order.js";
import {
  encodeMissedRuns,
  interruptedJob,
  interruptedSchedule,
  jobOutcomePrefix,
  offlinePrefix,
} from "./recovery-notices.js";
import { enqueueReply, openReplyOutbox, publicFailureId } from "./reply-outbox.js";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import {
  firstDue,
  scheduleLabel,
  advancePeriodic,
  type ScheduleFiles,
} from "./periodic-schedules.js";
import { DatabaseSync, type SQLTagStore } from "node:sqlite";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

type EnterOffice = <T>(
  record: BoundHostRecord,
  consume: (scope: OfficeScope) => T,
) => Promise<Awaited<T>>;
type OfficeRecordFacts = HostFacts & {
  threadId?: string;
  sessionKey: string;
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
    projectRevision: Type.Optional(nonempty),
    fileInputOnly: Type.Optional(Type.Literal(true)),
    encodedCause: nonempty,
    version: Type.Literal(1),
    sessionInstanceId: nonempty,
    workId: nonempty,
  },
  { additionalProperties: false },
);
type Anchor = Readonly<Static<typeof anchorSchema>>;
type Receipt = Omit<
  Anchor,
  "version" | "sessionInstanceId" | "workId" | "inputRef" | "projectRevision"
>;

const jobOutcomeSchema = Type.Object(
  {
    status: Type.Union([Type.Literal("exited"), Type.Literal("stopped"), Type.Literal("unknown")]),
    exitCode: Type.Optional(Type.Integer({ minimum: 0, maximum: 255 })),
  },
  { additionalProperties: false },
);

function parseAnchor(raw: unknown): Anchor | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    return undefined;
  }
  return Value.Check(anchorSchema, parsed) ? parsed : undefined;
}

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
  CREATE TABLE IF NOT EXISTS github_waiting(work TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS owner_buttons(digest TEXT PRIMARY KEY, work TEXT NOT NULL, message TEXT NOT NULL, action TEXT NOT NULL, expires INTEGER NOT NULL, consumed TEXT UNIQUE);
  CREATE TABLE IF NOT EXISTS public_jobs(id TEXT PRIMARY KEY,target TEXT NOT NULL,command TEXT NOT NULL,finished INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS pending_notices(id TEXT PRIMARY KEY, platform TEXT NOT NULL, registration TEXT NOT NULL, notice TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS accepted_notices(id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS public_occurrences(id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS viewer_claims(request TEXT PRIMARY KEY,scope TEXT NOT NULL,occurrence TEXT NOT NULL,holder TEXT);
  CREATE INDEX IF NOT EXISTS viewer_scope ON viewer_claims(scope,occurrence);
  CREATE INDEX IF NOT EXISTS viewer_session ON viewer_claims(json_extract(scope,'$.session'));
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
  projectRevision?: (address: { platform: string; conversationId: string }) => string | undefined;
  planPrivateReply?: (platform: string, text: string, installation: string) => string[];
  disclosePrivateReply?: (text: string, preview: boolean) => string;
  connectSchedules?: (lookup: (record: object) => HostFacts | undefined) => ScheduleFiles;
  publicFileReceipt?: (message: object) => object | undefined;
}
function* journalAdmissions(sql: SQLTagStore) {
  for (const row of sql.db
    .prepare(
      "SELECT r.work,r.original FROM receipts r JOIN turns t ON r.work=t.work AND r.original=t.anchor",
    )
    .iterate()) {
    const anchor = parseAnchor(row.original);
    if (anchor && row.work === anchor.workId)
      yield {
        work: anchor.workId,
        target: { ...replyDestination(sql, anchor), kind: "direct" as const },
      };
  }
}
function deliveryAuthority(db: DatabaseSync): DeliveryAuthority {
  const source = db.prepare("SELECT original FROM receipts WHERE occurrence=?");
  return (target) => {
    const row = source.get(
      JSON.stringify([target.platform, target.installation, target.office, target.occurrence]),
    );
    return !row || parseAnchor(row.original) !== undefined;
  };
}
function refuseComputerChange(office: string): never {
  throw Error(
    `Unfinished work for Slack DM ${office} belongs to a different computer. Restore the previous project configuration and restart. Drain work and cancel pending schedules before switching computers. Do not repeat the request.`,
  );
}
function projectPins(projectRevision: JournalBindings["projectRevision"]) {
  const revision = ({ platform, privateOfficeId }: Receipt) =>
    platform === "slack"
      ? projectRevision?.({ platform, conversationId: privateOfficeId })
      : undefined;
  function preflight(db: DatabaseSync) {
    const pending = db.prepare(`SELECT t.anchor ${currentRows}
      UNION ALL SELECT r.original FROM (
        SELECT work FROM schedule_bindings b WHERE b.due!='never' AND NOT EXISTS(
          SELECT 1 FROM schedule_fires f WHERE f.schedule=b.id AND f.due=b.due)
        UNION ALL SELECT work FROM personal_jobs WHERE child IS NULL
      ) p JOIN receipts r ON r.work=p.work JOIN sessions s ON s.route=r.route AND s.instance=r.instance`);
    for (const row of pending.iterate()) {
      const anchor = parseAnchor(row.anchor);
      if (anchor && anchor.projectRevision !== revision(anchor))
        refuseComputerChange(anchor.privateOfficeId);
    }
    if (!projectRevision) return;
    const notices = db.prepare(`SELECT target FROM public_jobs WHERE finished=0
      UNION ALL SELECT registration FROM pending_notices WHERE platform='slack'`);
    for (const row of notices.iterate()) {
      const target: unknown = JSON.parse(String(row.target));
      if (
        Value.Check(registrationSchema, target) &&
        target.address.platform === "slack" &&
        projectRevision(target.address)
      )
        refuseComputerChange(target.address.conversationId);
    }
  }
  return { preflight, revision };
}
function openJournal(path: string, bindings: JournalBindings) {
  const { connectSchedules, publicFileReceipt, disclosePrivateReply, planPrivateReply } = bindings;
  const { preflight, revision } = projectPins(bindings.projectRevision);
  const lease = openPrivate(`${path}.lease`);
  let db: DatabaseSync | undefined;
  try {
    lease.exec("BEGIN EXCLUSIVE");
    db = openPrivate(path);
    if (
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='personal_endpoints'")
        .get() &&
      db.prepare("SELECT 1 FROM personal_endpoints LIMIT 1").get()
    )
      throw Error(
        "Active personal computer preview links found. Back up state and workspace, then use !computer unlink on the previous build before upgrading. Do not delete or merge the old data.",
      );
    db.exec(schema + forkSchema + slackReceiptSchema);
    preflight(db);
  } catch (error) {
    db?.close();
    lease.close();
    throw error;
  }
  const epoch = randomUUID();
  let closed = false;
  const transaction = <T>(body: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = body();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const records = new WeakMap<object, () => OfficeRecordFacts | undefined>();
  const facts = (record: object) => records.get(record)?.();
  const schedules = connectSchedules?.(facts);
  const sql = db.createTagStore();
  let outbox: ReturnType<typeof openReplyOutbox>;
  try {
    outbox = openReplyOutbox(db, transaction, () => journalAdmissions(sql), deliveryAuthority(db));
  } catch (error) {
    db.close();
    lease.close();
    throw error;
  }
  function transactIfOpen<T, F>(refused: F, body: () => T): T | F {
    return closed ? refused : transaction(body);
  }
  const turn = {
    sql,
    epoch,
    isClosed: () => closed,
    transaction,
    schedules,
    file: outbox.file,
    disclosePrivateReply,
    planPrivateReply,
  };
  return {
    ...turn,
    turn,
    transactIfOpen,
    records,
    revision,
    publicFileReceipt,
    connectOutbox: outbox.connect,
    stagePublic: outbox.stagePublic,
    facts,
    close() {
      if (closed) return;
      closed = true;
      outbox.close();
      try {
        sql.db.close();
      } finally {
        lease.close();
      }
    },
  };
}

interface SlackAdmission {
  key: string;
  user: string;
  action: boolean;
}
interface ViewerProjection {
  scope: string;
  current(): Promise<boolean>;
  admitted(request: string): Promise<boolean>;
}
type PublicStage =
  | PublicFailureDestination
  | { viewerScope: string; occurrence: string; requestId: string };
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
type JournalContext = ReturnType<typeof openJournal>;

function replyDestination(sql: SQLTagStore, anchor: Anchor) {
  return {
    ...privateDeliveryRoute(anchor),
    occurrence: originOccurrence(sql, anchor.workId) ?? anchor.occurrenceId,
  };
}
function sessionOf(anchor: Anchor) {
  return anchor.replyThreadId
    ? makeThreadSessionKey(anchor.privateOfficeId, anchor.replyThreadId)
    : anchor.privateOfficeId;
}
function officeAdmission(
  { sql, anchor, work, current, records }: BoundWorkState,
  forkPoint: OfficeRecordFacts["forkPoint"],
) {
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
      occurrence: originOccurrence(sql, work) ?? anchor.occurrenceId,
      work,
      threadId: anchor.replyThreadId ?? undefined,
      sessionKey: sessionOf(anchor),
      stored: anchor.encodedCause,
      forkPoint,
    };
  });
  return record;
}
function receiptFileSender({ sql, anchor, current, file }: BoundWorkState) {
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
      { ...replyDestination(sql, anchor), kind: "direct" },
      content,
      filename,
      title,
    );
  };
}
function stagedBatch({ sql, anchor, current }: BoundWorkState) {
  return {
    hasAttachments: () =>
      current() &&
      !!sql.get`SELECT 1 FROM inputs WHERE ref=${anchor.inputRef} AND work=${anchor.workId}
        AND json_array_length(content,'$.attachments')>0`,
    finishAttachments: (attachments: ReceiptInput["attachments"]) => {
      if (!current()) return false;
      const batch = JSON.stringify(attachments);
      const { changes } =
        sql.run`UPDATE inputs SET content=json_set(content,'$.attachments',json(${batch}))
        WHERE ref=${anchor.inputRef} AND work=${anchor.workId}
        AND json_type(content,'$.attachments')='null'`;
      return changes === 1;
    },
  };
}
function previewProgress({ sql, work, current, transaction }: BoundWorkState) {
  const preview = () => sql.get`SELECT message FROM private_previews WHERE work=${work}`;
  return {
    confirmedPreview() {
      const id = current() && preview()?.message;
      return typeof id === "string" ? id : undefined;
    },
    previewTarget() {
      if (!current()) return;
      const row = preview();
      if (row) return typeof row.message === "string" ? row.message : undefined;
      return sql.run`INSERT OR IGNORE INTO private_previews(work) VALUES(${work})`.changes === 1
        ? null
        : undefined;
    },
    confirmPreview(message: string, stream = false) {
      if (!current()) return;
      transaction(() => {
        if (
          !sql.run`UPDATE private_previews SET message=${message} WHERE work=${work} AND message IS NULL`
            .changes
        )
          return;
        if (stream) void sql.run`INSERT INTO private_streams(work,phase) VALUES(${work},'open')`;
      });
    },
    claimPreviewClose() {
      return (
        current() &&
        sql.run`UPDATE private_streams SET phase='closing' WHERE work=${work} AND phase='open'`
          .changes === 1
      );
    },
    confirmPreviewClose() {
      if (current())
        void sql.run`UPDATE private_streams SET phase='closed' WHERE work=${work} AND phase='closing'`;
    },
  };
}
function loginTurn() {
  let eligibility: "new" | "offered" | "blocked" | "ready" = "new";
  return {
    githubOffered() {
      if (eligibility === "new") eligibility = "offered";
    },
    otherTool() {
      eligibility = "blocked";
    },
    completedLoginTurn() {
      if (eligibility === "offered") eligibility = "ready";
    },
    canContinue: () => eligibility === "ready",
  };
}
function boundReply(context: TurnContext, state: BoundWorkState) {
  const { sql, epoch, work, current, anchor, replyId, fence, commit } = state;
  let presentation: { answer: string; buttons: string[] } | undefined;
  const login = loginTurn();
  return {
    ...login,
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
    ...previewProgress(state),
    replyId,
    settle(text?: PrivateReply) {
      return commit(false, () => {
        if (
          sql.run`UPDATE turns SET settled=${Date.now()} WHERE work=${work} AND holder=${epoch}
            AND fence=${fence} AND settled IS NULL`.changes !== 1
        )
          return false;
        if (login.canContinue() && !fence) void sql.run`INSERT INTO github_waiting VALUES(${work})`;
        void sql.run`UPDATE schedule_fires SET phase='settled' WHERE child=${work} AND phase='started'`;
        void sql.run`UPDATE private_previews SET reply=${replyId} WHERE work=${work}`;
        const confirmed = sql.get`SELECT message FROM private_previews WHERE reply=${replyId}`
          ?.message;
        const final =
          text ??
          (typeof confirmed === "string"
            ? "Before repeating this request, check this conversation for replies or files and verify whether any requested actions took effect."
            : undefined);
        if (final === undefined) return true;
        const disclosed =
          final instanceof AdminCommandReply
            ? final.forSettlement(work)
            : context.disclosePrivateReply
              ? context.disclosePrivateReply(final, false)
              : final;
        enqueueReply(sql.db, replyId, replyDestination(sql, anchor), disclosed, () => {
          if (!context.planPrivateReply && typeof confirmed !== "string") return;
          const parts = context.planPrivateReply?.(
            anchor.platform,
            disclosed,
            anchor.installation,
          ) ?? [disclosed];
          const buttons = presentation?.answer === final ? presentation.buttons : [];
          return { parts, buttons };
        });
        return true;
      });
    },
  };
}
function unresolvedBetaOperation(sql: SQLTagStore, work: string) {
  const hasTable = sql.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  return !!(
    (hasTable.get("personal_effects") &&
      sql.get`SELECT 1 FROM personal_effects WHERE work=${work} AND state='claimed' LIMIT 1`) ||
    (hasTable.get("personal_failures") &&
      sql.get`SELECT 1 FROM personal_failures WHERE work=${work} AND reason='unknown'`)
  );
}

function bindTurn(context: JournalContext, enter: EnterOffice, readAnswer?: ReadAnswer) {
  const { turn, records, transactIfOpen } = context;
  const { sql, epoch, isClosed } = turn;
  return (anchor: Anchor, fence: number) => {
    const work = anchor.workId;
    const replyId = randomUUID();
    const current = () =>
      !isClosed() &&
      !!sql.db
        .prepare(`SELECT 1 ${currentRows} AND t.work=? AND t.holder=? AND t.fence=?`)
        .get(work, epoch, fence);
    const engineMatches = (instance: string, conversation: number) =>
      current() &&
      !!sql.get`SELECT 1 FROM pi_sessions WHERE work=${work} AND instance=${instance}
        AND conversation=${conversation}`;
    const { forkPoint, pinAnswer } = replyFork(sql.db, anchor, replyId, current, engineMatches);
    function commit<T>(refused: T, write: () => T): T {
      return transactIfOpen(refused, () => (current() ? write() : refused));
    }
    const state = { ...turn, records, anchor, work, current, fence, replyId, commit };
    const record = officeAdmission(state, forkPoint);
    const hasEngine = () => current() && !!sql.get`SELECT 1 FROM pi_sessions WHERE work=${work}`;
    return Object.freeze({
      record,
      sessionKey: sessionOf(anchor),
      withOffice: <T>(consume: (scope: OfficeScope) => T) => enter(record, consume),
      anchor: Object.freeze(anchor),
      ...stagedBatch(state),
      attachBytes: receiptFileSender(state),
      hasEngine,
      registeredInput: () => (current() ? registeredInput(turn, anchor) : undefined),
      current,
      attachEngine(instance: string, conversation: number) {
        if (!instance || !Number.isSafeInteger(conversation) || conversation < 0 || !current())
          return false;
        return commit(false, () => {
          void sql.run`INSERT OR IGNORE INTO pi_sessions VALUES(${work},${instance},${conversation})`;
          return engineMatches(instance, conversation);
        });
      },
      engineMatches,
      forkPoint,
      unboundJobExitCode() {
        if (!current()) return undefined;
        const row = sql.get`SELECT CASE WHEN json_valid(j.outcome) THEN
               CASE WHEN json_extract(j.outcome,'$.status')='exited'
                 AND json_type(j.outcome,'$.exitCode')='integer'
                 AND json_extract(j.outcome,'$.exitCode') BETWEEN 0 AND 255
               THEN json_extract(j.outcome,'$.exitCode') END
             END AS code
             FROM personal_jobs j WHERE j.child=${work}
             AND NOT EXISTS (SELECT 1 FROM pi_sessions WHERE work=j.child)
             AND NOT EXISTS (SELECT 1 FROM private_previews WHERE work=j.child)`;
        return typeof row?.code === "number" ? row.code : undefined;
      },
      async captureAnswer() {
        if (arguments.length || !readAnswer || !hasEngine()) return;
        const key = sessionOf(anchor);
        const pin = await enter(record, (scope) => readAnswer(scope.sessionStorage(), key, work));
        if (pin) pinAnswer(pin);
      },
      ...boundReply(turn, state),
      ...registrations(state, record),
      ...mutationClaims(state),
    });
  };
}

type TurnContext = JournalContext["turn"];
interface BoundWorkState extends TurnContext {
  records: JournalContext["records"];
  anchor: Anchor;
  work: string;
  replyId: string;
  fence: number;
  current(): boolean;
  commit<T>(refused: T, write: () => T): T;
}
function pendingBinding(sql: SQLTagStore, id: string) {
  const row = sql.get`SELECT s.due,r.original,r.work,r.instance FROM schedule_bindings s JOIN receipts r ON r.work=s.work
    JOIN sessions i ON i.route=r.route AND i.instance=r.instance
    WHERE s.id=${id} AND s.due!='never' AND NOT EXISTS(
      SELECT 1 FROM schedule_fires f WHERE f.schedule=s.id AND f.due=s.due AND f.phase!='queued'
    )`;
  if (!row || typeof row.due !== "string") return undefined;
  const anchor = parseAnchor(row.original);
  if (!anchor || anchor.workId !== row.work || anchor.sessionInstanceId !== row.instance)
    return undefined;
  return { anchor, due: row.due };
}
function originalScheduleOwner(sql: SQLTagStore, id: string, editor: Anchor) {
  const owner = pendingBinding(sql, id)?.anchor;
  if (
    !owner ||
    owner.platform !== editor.platform ||
    owner.installation !== editor.installation ||
    owner.privateOfficeId !== editor.privateOfficeId ||
    owner.ownerUserId !== editor.ownerUserId ||
    owner.privatePeerId !== editor.privatePeerId ||
    owner.replyThreadId !== editor.replyThreadId ||
    owner.sessionInstanceId !== editor.sessionInstanceId
  )
    throw new Error(
      "Only the original owner in the same session can edit a pending personal schedule",
    );
  return owner;
}
function schedulePlan(payload: EventPayload | "delete", anchor: Anchor) {
  if (payload === "delete") return undefined;
  if (
    payload.platform !== anchor.platform ||
    payload.conversationId !== anchor.privateOfficeId ||
    payload.conversationKind !== "direct" ||
    payload.type === "immediate"
  )
    throw new Error("A personal schedule must target this DM and have a due time");
  const timing: ScheduleTiming =
    payload.type === "one-shot"
      ? { text: payload.text, at: payload.at }
      : { text: payload.text, cron: payload.schedule, timezone: payload.timezone };
  const label = scheduleLabel(payload.text),
    due = firstDue(timing);
  if (!label || !due) throw new Error("Invalid personal schedule");
  return { timing, label, due };
}

function registrations(
  { sql, work, anchor, current, commit, isClosed, schedules: files }: BoundWorkState,
  record: BoundHostRecord,
) {
  function writeSchedule(payload: EventPayload | "delete", filename?: string) {
    if (!files || !current() || (payload === "delete" && !filename))
      throw new Error("Personal schedule change refused");
    const plan = schedulePlan(payload, anchor);
    const saved = commit(undefined, () => {
      const previous = filename === undefined ? undefined : files.resolve(record, filename);
      const owner = previous ? originalScheduleOwner(sql, previous.id, anchor) : anchor;
      const next = plan && files.register(record, plan.timing, owner.replyThreadId);
      try {
        if (!current() || (next && !next.current()) || (previous && !previous.current()))
          throw new Error("Schedule registration changed");
        if (previous) {
          void sql.run`UPDATE schedule_bindings SET due='never' WHERE id=${previous.id}`;
          void sql.run`UPDATE schedule_fires SET phase='cancelled' WHERE schedule=${previous.id} AND phase='queued'`;
        }
        if (next && plan)
          void sql.run`INSERT INTO schedule_bindings VALUES(${next.id},${owner.workId},${plan.due})`;
      } catch (error) {
        next?.retire();
        throw error;
      }
      return { previous, filename: next?.filename ?? filename! };
    });
    if (!saved) throw new Error("Personal schedule change refused");
    try {
      saved.previous?.retire();
    } catch {}
    return { label: plan?.label, filename: saved.filename };
  }
  return {
    writeSchedule,
    rememberButton(message: string, action: string, value: string) {
      if (!current() || !message || !action || !value) return false;
      void sql.run`INSERT INTO owner_buttons
        VALUES(${buttonDigest(value)},${work},${message},${action},${Date.now() + 300_000},NULL)`;
      return true;
    },
    registerJob(command: string) {
      if (!current() || !command.trim()) return undefined;
      const id = randomUUID();
      void sql.run`INSERT INTO personal_jobs VALUES(${id},${work},${command},NULL,NULL)`;
      return Object.freeze({
        complete(outcome: { status: "exited" | "stopped" | "unknown"; exitCode?: number }) {
          if (arguments.length !== 1 || isClosed() || !Value.Check(jobOutcomeSchema, outcome))
            return false;
          const outcomeJson = JSON.stringify({
            status: outcome.status,
            exitCode: outcome.exitCode,
          });
          return (
            sql.run`UPDATE personal_jobs SET outcome=${outcomeJson} WHERE id=${id} AND outcome IS NULL
              AND EXISTS(SELECT 1 FROM receipts r JOIN sessions s ON s.route=r.route
              AND s.instance=r.instance WHERE r.work=personal_jobs.work)`.changes === 1
          );
        },
      });
    },
  };
}
function pendingMutation(sql: SQLTagStore, work: string) {
  return !!sql.get`SELECT 1 FROM effects WHERE work=${work} AND outcome IN ('claimed','unknown') LIMIT 1`;
}
function refuseProjectRecovery({ sql, isClosed }: JournalContext) {
  return (work: string) => {
    if (isClosed()) return false;
    const row = sql.get`SELECT r.original,t.settled,i.content->'$.attachments' AS files
      FROM receipts r JOIN turns t ON t.work=r.work AND t.anchor=r.original
      LEFT JOIN inputs i ON i.work=r.work AND i.ref=json_extract(r.original,'$.inputRef')
      WHERE r.work=${work}`;
    if (!row) return false;
    const anchor = parseAnchor(row.original);
    if (!anchor?.projectRevision || anchor.workId !== work) return false;
    return (
      row.settled !== null ||
      !!anchor.fileInputOnly ||
      row.files !== "[]" ||
      pendingMutation(sql, work) ||
      unresolvedBetaOperation(sql, work)
    );
  };
}
function mutationClaims({ sql, work, current, commit, fence }: BoundWorkState) {
  const pending = () => pendingMutation(sql, work);
  const inheritedUncertainty = fence > 0 && (unresolvedBetaOperation(sql, work) || pending());
  return {
    hasUnconfirmedDispatch() {
      return current() && (inheritedUncertainty || pending());
    },
    onlyUnconfirmed(step: number) {
      if (!current() || inheritedUncertainty) return false;
      const rows = sql.all`SELECT step FROM effects WHERE work=${work} AND outcome IN ('claimed','unknown') LIMIT 2`;
      return rows.length === 1 && rows[0]?.step === step;
    },
    claimMutation(step: number, digest: string) {
      if (!Number.isSafeInteger(step) || step < 0 || !digest) return "refused";
      return commit("refused", () => {
        const row = sql.get`SELECT digest,outcome FROM effects WHERE work=${work} AND step=${step} AND ordinal=0`;
        if (row) {
          if (row.digest !== digest) return "refused";
          if (row.outcome === "acknowledged") return "acknowledged";
          void sql.run`UPDATE effects SET outcome='unknown' WHERE work=${work} AND step=${step}
            AND ordinal=0 AND outcome='claimed'`;
          return "unknown";
        }
        if (
          inheritedUncertainty ||
          sql.get`SELECT 1 FROM effects WHERE work=${work} AND digest=${digest}
            AND outcome IN ('claimed','unknown')`
        )
          return "unknown";
        void sql.run`INSERT INTO effects VALUES(${work},${step},0,${digest},${randomUUID()},'claimed')`;
        return "claimed";
      });
    },
    acknowledge(step: number, digest: string) {
      return (
        !inheritedUncertainty &&
        commit(
          false,
          () =>
            sql.run`UPDATE effects SET outcome='acknowledged' WHERE work=${work} AND step=${step}
              AND ordinal=0 AND digest=${digest} AND outcome='claimed'`.changes === 1,
        )
      );
    },
  };
}

type BindTurn = ReturnType<typeof bindTurn>;
function recoverRecords({ sql, epoch, transactIfOpen }: JournalContext, bind: BindTurn) {
  return function recover(platform?: string, installation?: string) {
    return transactIfOpen([], () =>
      sql.db
        .prepare(
          `SELECT t.work,t.anchor,t.fence,t.holder,json_type(i.content,'$.attachments') AS batch ${currentRows} AND t.holder<>? AND (? IS NULL OR json_extract(t.anchor,'$.platform')=?) AND (? IS NULL OR json_extract(t.anchor,'$.installation')=?)`,
        )
        .all(epoch, platform ?? null, platform ?? null, installation ?? null, installation ?? null)
        .flatMap((row) => {
          if (typeof row.anchor !== "string" || typeof row.fence !== "number") return [];
          const anchor = parseAnchor(row.anchor);
          if (!anchor || anchor.privatePeerId !== anchor.ownerUserId) return [];
          if (row.batch === "null" || (anchor.projectRevision && row.batch !== "array")) {
            void sql.run`UPDATE turns SET settled=${Date.now()} WHERE work=${anchor.workId}`;
            enqueueReply(
              sql.db,
              randomUUID(),
              replyDestination(sql, anchor),
              incompleteAttachmentNotice,
            );
            return [];
          }
          const fence = row.fence + 1;
          const changed = sql.run`UPDATE turns SET holder=${epoch}, fence=${fence}
            WHERE work=${row.work!} AND holder=${row.holder!} AND fence=${row.fence}
            AND settled IS NULL`;
          return changed.changes === 1 ? [bind(anchor, fence)] : [];
        }),
    );
  };
}

function buttonDigest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function registeredInput({ sql, schedules }: TurnContext, anchor: Anchor) {
  const occurrence = originOccurrence(sql, anchor.workId);
  if (!occurrence) return undefined;
  const row = sql.get`SELECT json_extract(i.content,'$.text') AS text, f.schedule
    FROM inputs i LEFT JOIN schedule_fires f ON f.child=i.work
    WHERE i.ref=${anchor.inputRef} AND i.work=${anchor.workId}`;
  if (typeof row?.text !== "string") return undefined;
  const eventName =
    typeof row.schedule === "string" ? schedules?.eventName(row.schedule) : undefined;
  return { occurrence, text: row.text, eventName };
}
function originOccurrence(sql: SQLTagStore, work: string) {
  const row = sql.get`SELECT json_extract(r.original,'$.occurrenceId') AS occurrence
    FROM registered_origins g JOIN receipts r ON r.work=g.root WHERE g.child=${work}`;
  return typeof row?.occurrence === "string" ? row.occurrence : undefined;
}
function insertChild(context: FireContext, a: Anchor, occurrenceId: string, text: string) {
  if (a.projectRevision || context.revision(a)) return undefined;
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
    void context.sql.run`INSERT INTO registered_origins VALUES(${work.anchor.workId},
      COALESCE((SELECT root FROM registered_origins WHERE child=${a.workId}),${a.workId}))`;
  return work;
}
type JournalInput = Readonly<{
  text: string;
  attachments: readonly Readonly<{ name: string }>[] | null;
}>;
function hasReceipt(sql: SQLTagStore, occurrence: string) {
  return !!sql.get`SELECT 1 FROM receipts WHERE occurrence=${occurrence}`;
}
function turnWriter({ sql, epoch, revision }: JournalContext, bind: BindTurn) {
  return function insert(receipt: Receipt, input: JournalInput, terminalNotice?: string) {
    const dm = [receipt.platform, receipt.installation, receipt.privateOfficeId];
    const route = JSON.stringify([...dm, receipt.privatePeerId, receipt.replyThreadId]);
    const occurrence = JSON.stringify([...dm, receipt.occurrenceId]);
    if (hasReceipt(sql, occurrence)) return undefined;
    void sql.run`INSERT OR IGNORE INTO sessions VALUES(${route},${randomUUID()})`;
    const instance = sql.get`SELECT instance FROM sessions WHERE route=${route}`?.instance;
    if (typeof instance !== "string") throw new Error("No Run session registration");
    const workId = randomUUID();
    const inputRef = randomUUID();
    void sql.run`INSERT INTO inputs VALUES(${inputRef},${workId},${JSON.stringify(input)})`;
    const anchor = {
      ...receipt,
      projectRevision: revision(receipt),
      inputRef,
      version: 1 as const,
      sessionInstanceId: instance,
      workId,
    };
    if (!Value.Check(anchorSchema, anchor) || anchor.privatePeerId !== anchor.ownerUserId)
      throw new Error("Invalid Run receipt");
    const original = JSON.stringify(anchor);
    void sql.run`INSERT INTO receipts VALUES(${occurrence},${workId},${route},${instance},${original})`;
    void sql.run`INSERT INTO turns
      VALUES(${workId},${original},${epoch},0,${terminalNotice === undefined ? null : Date.now()})`;
    const work = bind(anchor, 0);
    if (terminalNotice !== undefined)
      enqueueReply(sql.db, work.replyId, replyDestination(sql, anchor), terminalNotice);
    return work;
  };
}
function reportUnobservedJobs(sql: SQLTagStore) {
  const rows = sql.all`SELECT j.id,r.original FROM personal_jobs j JOIN receipts r ON r.work=j.work
    WHERE json_type(r.original,'$.computerLink') IS NULL AND j.child IS NULL
    AND (j.outcome IS NULL OR json_extract(j.outcome,'$.status')='unknown')`;
  for (const row of rows) {
    const a = parseAnchor(row.original);
    if (!a) throw new Error("Invalid job registration");
    const notice = jobOutcomePrefix + row.id;
    enqueueReply(sql.db, notice, replyDestination(sql, a), interruptedJob);
    void sql.run`UPDATE personal_jobs SET outcome=${JSON.stringify({ status: "unknown" })}, child=${notice}
      WHERE id=${row.id!}`;
  }
}
function reportOfflineTicks(sql: SQLTagStore, now: Date, files?: ScheduleFiles) {
  const rows = sql.all`SELECT s.id,s.due,r.original FROM schedule_bindings s
    JOIN receipts r ON r.work=s.work JOIN sessions i ON i.route=r.route AND i.instance=r.instance
    WHERE json_type(r.original,'$.computerLink') IS NULL AND s.due<=${now.toISOString()}`;
  const defs = rows.length ? files?.recover() : undefined;
  for (const row of rows) {
    const rule = defs?.get(String(row.id));
    if (!rule || !("cron" in rule) || !rule.current()) continue;
    const a = parseAnchor(row.original);
    if (!a) throw new Error("Invalid periodic schedule registration");
    const missed = advancePeriodic(sql.db, String(row.id), rule, String(row.due), now)!;
    enqueueReply(
      sql.db,
      `${offlinePrefix}${row.id}:${row.due}`,
      replyDestination(sql, a),
      encodeMissedRuns(missed.count, missed.next),
    );
  }
}
function reportInterruptedFires({ sql, transaction, schedules }: JournalContext) {
  transaction(() => {
    reportUnobservedJobs(sql);
    reportOfflineTicks(sql, new Date(), schedules);
    const unfinished = sql.all`SELECT f.id,f.child,f.phase,f.due,r.original FROM schedule_fires f
      JOIN schedule_bindings s ON s.id=f.schedule JOIN receipts r ON r.work=s.work
      WHERE json_type(r.original,'$.computerLink') IS NULL AND f.phase IN ('queued','started')`;
    for (const row of unfinished) {
      const a = parseAnchor(row.original);
      if (!a || typeof row.id !== "string") throw new Error("Invalid schedule fire registration");
      const notice = interruptedSchedule(
        String(row.due),
        row.phase === "queued" && row.child === null,
      );
      enqueueReply(sql.db, row.id, replyDestination(sql, a), notice);
      if (typeof row.child === "string")
        void sql.run`UPDATE turns SET settled=${Date.now()} WHERE work=${row.child} AND settled IS NULL`;
      void sql.run`UPDATE schedule_fires SET phase='reported' WHERE id=${row.id}`;
    }
  });
}
interface FireContext extends JournalContext {
  insert: ReturnType<typeof turnWriter>;
}
type Installation = Readonly<{ platform: string; installation: string }>;
const matchesInstallation = `(? IS NULL OR (json_extract(r.original,'$.platform')=? AND json_extract(r.original,'$.installation')=?))`;
function installationFilter(source?: Installation) {
  return [source?.platform ?? null, source?.platform ?? null, source?.installation ?? null];
}
function githubContinuations(context: FireContext) {
  const { sql, transactIfOpen } = context;
  return {
    acceptGitHub(d: GitHubContinuation) {
      return transactIfOpen(undefined, () => {
        const r = sql.get`SELECT r.original,t.settled,i.content FROM receipts r
          JOIN turns t ON r.work=t.work AND r.original=t.anchor JOIN inputs i ON i.work=r.work
          JOIN sessions s ON s.route=r.route AND s.instance=r.instance WHERE r.work=${d.work}`;
        const a = parseAnchor(r?.original);
        if (
          !a ||
          !r ||
          a.platform !== "slack" ||
          a.installation !== d.installation ||
          a.workId !== d.work ||
          a.ownerUserId !== d.peer ||
          a.privatePeerId !== d.peer ||
          a.privateOfficeId !== d.office ||
          a.replyThreadId !== d.thread ||
          a.occurrenceId !== d.occurrence ||
          a.fileInputOnly ||
          typeof r.content !== "string"
        )
          return "unsafe" as const;
        if (r.settled === null) return "waiting" as const;
        const id = `github-resume:${d.version}`;
        if (hasReceipt(sql, JSON.stringify([a.platform, a.installation, a.privateOfficeId, id])))
          return "accepted" as const;
        const superseded = sql.get`SELECT 1 FROM receipts prior
          JOIN receipts newer ON newer.route=prior.route AND newer.instance=prior.instance
          AND newer.rowid>prior.rowid WHERE prior.work=${d.work} AND NOT EXISTS(SELECT 1
          FROM registered_origins WHERE child=newer.work) LIMIT 1`;
        const input = JSON.parse(r.content);
        const effects = sql.all`SELECT digest,outcome FROM effects WHERE work=${d.work}`;
        const eligible = sql.run`DELETE FROM github_waiting WHERE work=${d.work}`.changes;
        if (
          !eligible ||
          superseded ||
          typeof input.text !== "string" ||
          !input.text.trim() ||
          input.attachments?.length !== 0 ||
          effects.length !== 1 ||
          effects[0]?.digest !== JSON.stringify(["request_github_login", {}]) ||
          effects[0].outcome !== "acknowledged"
        )
          return "unsafe" as const;
        const child = insertChild(
          context,
          a,
          id,
          `GitHub account confirmed. Continue only this original request. Check current state first; never repeat a completed or uncertain write. Original request:\n${input.text}`,
        );
        return child ?? ("unsafe" as const);
      });
    },
  };
}
function completedJobs(context: FireContext) {
  const { sql, transactIfOpen } = context;
  return {
    acceptCompletedJobs(source?: Installation) {
      return transactIfOpen([], () =>
        sql.db
          .prepare(
            `SELECT j.id,j.command,j.outcome,r.original FROM personal_jobs j JOIN receipts r ON r.work=j.work JOIN sessions s ON s.route=r.route AND s.instance=r.instance WHERE j.outcome IS NOT NULL AND json_extract(j.outcome,'$.status')!='unknown' AND j.child IS NULL AND ${matchesInstallation}`,
          )
          .all(...installationFilter(source))
          .flatMap((j) => {
            const a = parseAnchor(j.original);
            if (!a) return [];
            const child = insertChild(context, a, `job:${j.id}`, `Job ${j.command}: ${j.outcome}`);
            if (!child) return [];
            void sql.run`UPDATE personal_jobs SET child=${child.anchor.workId} WHERE id=${j.id!}`;
            return [child];
          }),
      );
    },
  };
}
function dueFires(context: FireContext) {
  const { sql, transactIfOpen, schedules } = context;
  return {
    pendingSchedule(id: string) {
      const pending = pendingBinding(sql, id);
      return pending && { due: pending.due, replyThreadId: pending.anchor.replyThreadId };
    },
    acceptDueFires(source?: Installation) {
      return transactIfOpen([], () => {
        const rows = sql.db
          .prepare(
            `SELECT s.id,s.due FROM schedule_bindings s JOIN receipts r ON r.work=s.work JOIN sessions i ON i.route=r.route AND i.instance=r.instance WHERE s.due<=? AND NOT EXISTS(SELECT 1 FROM schedule_fires f WHERE f.schedule=s.id AND f.due=s.due) AND ${matchesInstallation}`,
          )
          .all(new Date().toISOString(), ...installationFilter(source));
        const defs = rows.length ? schedules?.recover("tick") : undefined;
        return rows.flatMap((row) => {
          const key = String(row.id),
            rule = defs?.get(key);
          if (!rule?.current()) return [];
          const id = JSON.stringify([key, row.due]);
          void sql.run`INSERT INTO schedule_fires
            VALUES(${id},${row.id!},${row.due!},'queued',NULL,${scheduleLabel(rule.text)})`;
          advancePeriodic(sql.db, key, rule, String(row.due), new Date(String(row.due)));
          return Object.freeze({
            start() {
              if (arguments.length) return undefined;
              return transactIfOpen(undefined, () => {
                const registered = sql.get`SELECT r.original FROM schedule_fires f
                  JOIN schedule_bindings s ON s.id=f.schedule JOIN receipts r ON r.work=s.work
                  JOIN sessions i ON i.route=r.route AND i.instance=r.instance WHERE f.id=${id}
                  AND f.phase='queued'`;
                if (
                  !registered ||
                  typeof registered.original !== "string" ||
                  !rule.current() ||
                  !schedules?.recover("tick").get(key)?.current()
                )
                  return undefined;
                const a = parseAnchor(registered.original);
                if (!a) return undefined;
                const work = insertChild(context, a, `schedule:${id}`, rule.text);
                if (work)
                  void sql.run`UPDATE schedule_fires SET phase='started',child=${work.anchor.workId}
                    WHERE id=${id}`;
                return work;
              });
            },
          });
        });
      });
    },
  };
}
function buttonClaims<H>(context: FireContext, readNativeClick?: ReadNativeClick<H>) {
  const { sql, isClosed, transaction } = context;
  return {
    consumeButton(handle: H, callbackThread: string | null) {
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
        const row = sql.get`SELECT r.original,b.expires,b.consumed FROM owner_buttons b
          JOIN receipts r ON r.work=b.work JOIN sessions s ON s.route=r.route AND s.instance=r.instance
          WHERE b.digest=${digest} AND b.message=${actual.click.message}
          AND b.action=${actual.click.actionId}`;
        if (typeof row?.original !== "string") return undefined;
        const a = parseAnchor(row.original);
        if (
          !a ||
          a.platform !== actual.platform ||
          (a.platform === "slack" && a.replyThreadId !== callbackThread) ||
          (a.platform === "telegram" &&
            (a.replyThreadId?.startsWith("topic-") ? a.replyThreadId : null) !== callbackThread) ||
          a.installation !== actual.installation ||
          a.privateOfficeId !== actual.office ||
          a.ownerUserId !== actual.user ||
          a.privatePeerId !== actual.user ||
          typeof row.expires !== "number"
        )
          return undefined;
        if (row.consumed !== null || row.expires <= Date.now()) return "unavailable" as const;
        const work = insertChild(context, a, actual.occurrence, actual.click.actionId);
        if (work)
          void sql.run`UPDATE owner_buttons SET consumed=${work.anchor.workId} WHERE digest=${digest}`;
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
function noticeAdmissions({ sql, transactIfOpen, isClosed }: JournalContext) {
  function finishPublicJob(id: string, text: string) {
    return transactIfOpen(false, () => {
      const row = sql.get`UPDATE public_jobs SET finished=1 WHERE id=${id} AND finished=0 RETURNING target`;
      if (!row) return false;
      const facts: unknown = JSON.parse(String(row.target));
      if (!Value.Check(registrationSchema, facts))
        throw new Error("Invalid public job registration");
      const target = { ...facts, thread: facts.thread };
      const notice = { kind: "job-completed", text };
      void sql.run`INSERT INTO pending_notices
        VALUES(${noticeId(target)},${target.address.platform},${JSON.stringify(target)},${JSON.stringify(notice)})`;
      return true;
    });
  }
  for (const row of sql.all`SELECT id,command FROM public_jobs WHERE finished=0`)
    finishPublicJob(String(row.id), `Job ${row.command}: Interrupted; outcome unknown`);
  return {
    registerPublicJob(id: string, facts: NoticeRegistration, command: string) {
      return (
        !isClosed() &&
        sql.run`INSERT OR IGNORE INTO public_jobs(id,target,command)
          VALUES(${id},${JSON.stringify(facts)},${command})`.changes === 1
      );
    },
    finishPublicJob,
    deferNotice(id: string, facts: NoticeRegistration, notice: Notice) {
      if (isClosed()) throw Error("Run journal closed");
      if (sql.get`SELECT 1 FROM accepted_notices WHERE id=${id}`) return false;
      void sql.run`INSERT OR IGNORE INTO pending_notices
        VALUES(${id},${facts.address.platform},${JSON.stringify(facts)},${JSON.stringify(notice)})`;
      return true;
    },
    pendingNotices(platform: string) {
      return sql.all`SELECT registration,notice FROM pending_notices
        WHERE platform=${platform} ORDER BY rowid`.map((row) => {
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
      return transactIfOpen("closed", (): QueueOutcome => {
        if (sql.get`SELECT 1 FROM accepted_notices WHERE id=${id}`) return "accepted";
        const outcome = offer();
        if (outcome === "accepted") {
          void sql.run`INSERT INTO accepted_notices VALUES(${id})`;
          void sql.run`DELETE FROM pending_notices WHERE id=${id}`;
        }
        return outcome;
      });
    },
  };
}

function publicDestination(facts: PublicFailureDestination) {
  const { platform, installation, conversation: office } = facts;
  const topic = platform === "telegram" && facts.telegramTopic !== undefined;
  const occurrence = topic ? (facts.parentMessageId ?? facts.occurrence) : facts.occurrence;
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
function publicFailureOutbox({ sql, isClosed, connectOutbox }: JournalContext) {
  return async function (
    facts: PublicFailureDestination,
    notice?: string,
    retry?: "native-route-only",
  ) {
    const destination = publicDestination(facts);
    const { platform, installation, office, peer, occurrence, thread } = destination;
    const delivery = JSON.stringify([platform, installation, office, facts.nativeId]);
    if (isClosed() || !sql.get`SELECT 1 FROM public_occurrences WHERE id=${delivery}`) return;
    const id = publicFailureId(delivery, retry);
    if (notice === undefined) {
      if (peer === "discord-thread" || peer === "discord-parent-message")
        void sql.run`UPDATE replies SET peer=${peer} WHERE id=${id} AND peer='shared'
          AND occurrence=${occurrence} AND thread=${thread ?? null}`;
      if (
        !sql.get`SELECT 1 FROM replies WHERE id=${id} AND peer=${peer} AND occurrence=${occurrence}
          AND thread IS ${thread ?? null}`
      )
        return;
    } else enqueueReply(sql.db, id, destination, notice);
    await connectOutbox(undefined).send(id, async (text) => {
      if (!facts.responder.postNotice) throw new NoticeRefused("No bound notice sender");
      await facts.responder.postNotice(text);
    });
  };
}
function publicClaims({ sql, epoch, isClosed, transaction, stagePublic }: JournalContext) {
  function claimPublic(id: string, slack?: SlackAdmission): boolean;
  function claimPublic(
    id: string,
    slack?: SlackAdmission,
    staging?: PublicStage,
  ): boolean | ReturnType<typeof stagePublic>;
  function claimPublic(id: string, slack?: SlackAdmission, staging?: PublicStage) {
    if (isClosed()) return false;
    if (slack) {
      const row = sql.get`SELECT route FROM slack_receipt_bindings WHERE delivery=${id}`;
      if (row) {
        const [key, user, action] = JSON.parse(String(row.route));
        if (slack.key !== key || slack.user !== user || slack.action !== (action !== null))
          throw new Error("Mismatched Slack admission");
      }
    }
    const insertOccurrence = () =>
      sql.run`INSERT OR IGNORE INTO public_occurrences VALUES(${id})`.changes === 1;
    if (!staging) return insertOccurrence();
    return transaction(() => {
      if (!insertOccurrence()) return false;
      if ("type" in staging)
        return stagePublic(id, publicDestination(staging), incompleteAttachmentNotice);
      void sql.run`INSERT INTO viewer_claims VALUES(${staging.requestId},${staging.viewerScope},${staging.occurrence},${epoch})`;
      const mark: ReturnType<typeof stagePublic> = (phase) => {
        if (isClosed()) return false;
        if (phase === "dispatching") return true;
        return (
          sql.run`UPDATE viewer_claims SET holder=NULL WHERE request=${staging.requestId} AND holder=${epoch}`
            .changes === 1
        );
      };
      return mark;
    });
  }
  return claimPublic;
}
export function startTurnJournal<H>(
  path: string,
  connectOffice: ConnectOffice,
  readNativeClick?: ReadNativeClick<H>,
  readAnswer?: ReadAnswer,
  bindings: JournalBindings = {},
) {
  const context = openJournal(path, bindings);
  const { publicFileReceipt, file, connectOutbox, sql, isClosed, transactIfOpen } = context;
  const facts: (record: BoundHostRecord) => HostFacts | undefined = context.facts;
  const bind = bindTurn(context, connectOffice(context.facts), readAnswer);
  const insert = turnWriter(context, bind);
  const fireContext = { ...context, insert };
  reportInterruptedFires(context);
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
    ...githubContinuations(fireContext),
    ...dueFires(fireContext),
    ...buttonClaims(fireContext, readNativeClick),
    ...noticeAdmissions(context),
    ...slackReceiptJournal(sql.db),
    refuseProjectRecovery: refuseProjectRecovery(context),
    ownsPrivateWork(work: string) {
      return !isClosed() && !!sql.get`SELECT 1 FROM receipts WHERE work=${work}`;
    },
    recordComputerReadiness(
      platform: string,
      conversation: string,
      purpose: "desktop" | "run",
      blocked: boolean,
    ) {
      if (isClosed()) throw Error("Run journal closed");
      sql.db
        .prepare(
          blocked
            ? "INSERT OR IGNORE INTO blocked_computers(platform,conversation,purpose) VALUES(?,?,?)"
            : "DELETE FROM blocked_computers WHERE platform=? AND conversation=? AND purpose=?",
        )
        .run(platform, conversation, purpose);
    },
    publicFailure: publicFailureOutbox(context),
    claimPublic: publicClaims(context),
    async interruptedViewer({ scope, current, admitted }: ViewerProjection, occurrence?: string) {
      if (isClosed()) throw Error("Run journal closed");
      if (!occurrence) {
        const stale = sql.all`SELECT DISTINCT scope FROM viewer_claims
          WHERE json_extract(scope,'$.session')=json_extract(${scope},'$.session')
          AND scope<>${scope} AND holder IS NOT ${context.epoch}`;
        if (stale.length && (await current()) && !isClosed()) {
          for (const { scope: retired } of stale) {
            if (typeof retired !== "string") throw Error("Invalid viewer scope");
            void sql.run`DELETE FROM viewer_claims WHERE scope=${retired} AND holder IS NOT ${context.epoch}`;
          }
        }
      }
      while (!isClosed()) {
        const row = sql.get`SELECT request FROM viewer_claims WHERE scope=${scope} AND holder IS NOT ${context.epoch}
          AND (${occurrence ?? null} IS NULL OR occurrence=${occurrence ?? null}) LIMIT 1`;
        if (!row) return false;
        if (typeof row.request !== "string") throw Error("Invalid viewer request");
        if (!(await admitted(row.request))) return true;
        if (isClosed()) break;
        void sql.run`DELETE FROM viewer_claims WHERE request=${row.request} AND scope=${scope} AND holder IS NOT ${context.epoch}`;
      }
      throw Error("Run journal closed");
    },
    recorded(platform: string, installation: string, office: string, occurrence: string) {
      return (
        !isClosed() && hasReceipt(sql, JSON.stringify([platform, installation, office, occurrence]))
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
      return transactIfOpen(undefined, () => insert(receipt, input, terminalNotice));
    },
    recover: recoverRecords(context, bind),
    close: context.close,
  });
}
