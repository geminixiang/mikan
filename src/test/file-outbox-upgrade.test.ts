import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { openReplyOutbox } from "../runtime/reply-outbox.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { connectOfficeRecords } from "../office/scope.js";
import { registeredScheduleFiles } from "./fixtures/registered-schedule-files.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";
import { createIdentity } from "../identity/index.js";
import { piFileCalls } from "./fixtures/pi-file-calls.js";
import { slackFileSource } from "./fixtures/admitted-file-work.js";

const target = {
  platform: "slack",
  installation: "team",
  office: "D1",
  kind: "direct" as const,
  peer: "U1",
  occurrence: "2",
  thread: "1",
};
test.each([
  "pending",
  "two pending",
  "already queued replay",
  "unknown",
  "acknowledged",
  "fabricated work",
  "fabricated work already queued",
  "fabricated target",
  "ambiguous notice",
  "notice write interrupted",
])("retire prototype %s without resending", async (scenario) => {
  const root = mkdtempSync(join(tmpdir(), "legacy-file-")),
    path = join(root, "journal");
  const boot = () => startTurnJournal(path, connectOfficeRecords);
  let j = boot();
  onTestFinished(() => {
    j.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { platform, installation, office, thread, peer, occurrence, kind } = target;
  const work = j.start({
    platform,
    installation,
    privateOfficeId: office,
    privatePeerId: peer,
    ownerUserId: peer,
    replyThreadId: thread,
    occurrenceId: occurrence,
    encodedCause: "fixture",
  })!.anchor.workId;
  j.close();
  const db = new DatabaseSync(path);
  const dest = JSON.stringify({
    platform,
    installation,
    office,
    thread,
    peer: scenario === "fabricated target" ? "foreign" : peer,
    occurrence,
    kind,
  });
  const bytes = Buffer.from("old"),
    id = createHash("sha256")
      .update(
        JSON.stringify([
          scenario.startsWith("fabricated work") ? "invented" : work,
          dest,
          "old.txt",
          null,
        ]),
      )
      .update(bytes)
      .digest("hex");
  const status = ["unknown", "acknowledged"].includes(scenario) ? scenario : "pending";
  db.exec(
    "DROP TABLE file_replies; CREATE TABLE file_replies(id TEXT PRIMARY KEY,platform TEXT,installation TEXT,target TEXT,filename TEXT,title TEXT,content BLOB,status TEXT)",
  );
  db.prepare("INSERT INTO file_replies VALUES(?,?,?,?,?,?,?,?)").run(
    id,
    platform,
    installation,
    dest,
    "old.txt",
    null,
    status === "pending" ? bytes : null,
    status,
  );
  if (scenario === "already queued replay" || scenario === "fabricated work already queued") {
    db.exec("ALTER TABLE file_replies ADD COLUMN digest TEXT");
    db.prepare("INSERT INTO file_replies VALUES(?,?,?,?,?,?,?,?,?)").run(
      JSON.stringify([scenario.startsWith("fabricated work") ? "invented" : work, 76]),
      platform,
      installation,
      dest,
      "old.txt",
      null,
      bytes,
      "pending",
      "modern",
    );
  }
  if (scenario === "two pending") {
    const other = createHash("sha256")
      .update(JSON.stringify([work, dest, "second.txt", null]))
      .update(bytes)
      .digest("hex");
    db.prepare("INSERT INTO file_replies VALUES(?,?,?,?,?,?,?,?)").run(
      other,
      platform,
      installation,
      dest,
      "second.txt",
      null,
      bytes,
      status,
    );
  }
  if (scenario === "notice write interrupted") {
    db.exec(
      "CREATE TRIGGER interrupt BEFORE INSERT ON replies BEGIN SELECT RAISE(ABORT,'cannot stage notice'); END",
    );
    expect(boot).toThrow("cannot stage notice");
    expect(db.prepare("SELECT status FROM file_replies WHERE id=?").get(id)?.status).toBe(
      "pending",
    );
    db.exec("DROP TRIGGER interrupt");
  }
  db.close();
  const reply = vi.fn(async (_text: string) => {
      if (scenario === "ambiguous notice") throw Error("lost acknowledgement");
    }),
    upload = vi.fn(async () => {});
  const locate = vi.fn((o: string, t: string | null, n: string) => [o, t, n]);
  const retry = (team: string, livePeer: string) =>
    j
      .connectOutbox({
        platform,
        installation: team,
        locate: async (o, t, n) => {
          locate(o, t, n);
          return { peer: livePeer, reply };
        },
        locateFile: async () => upload,
      })
      .retry();
  j = boot();
  await retry("other", peer);
  await retry(installation, "stale");
  expect.soft(upload).not.toHaveBeenCalled();
  expect.soft(reply).not.toHaveBeenCalled();
  j.close();
  j = boot();
  await retry(installation, peer);
  await retry(installation, peer);
  expect.soft(upload).not.toHaveBeenCalled();
  const proven = !scenario.startsWith("fabricated");
  const outcomes = scenario === "two pending" ? 2 : 1;
  expect.soft(reply).toHaveBeenCalledTimes(proven && status === "pending" ? outcomes : 0);
  const recovered = j.recover();
  expect(recovered.map((entry) => entry.anchor.workId)).toEqual([work]);
  if (!scenario.startsWith("fabricated work")) {
    const receipt = recovered[0]!;
    await expect(
      receipt.attachBytes(Buffer.from("regenerated"), "new.txt", undefined, 76),
    ).rejects.toThrow(/reconciliation/);
    for (const task of [77, 78]) {
      await expect(receipt.attachBytes(bytes, "old.txt", undefined, task)).rejects.toThrow(
        /reconciliation.*check the original conversation/i,
      );
    }
  }
  j.close();
  j = boot();
  await retry(installation, peer);
  await retry(installation, peer);
  expect(reply).toHaveBeenCalledTimes(proven && status !== "acknowledged" ? outcomes : 0);
  if (reply.mock.calls.length) {
    expect(reply.mock.calls[0]![0]).toMatch(/did not resend/);
    for (const call of locate.mock.calls) expect(call).toEqual([office, thread, occurrence]);
  } else expect(locate).not.toHaveBeenCalled();
  if (!scenario.startsWith("fabricated work"))
    await expect(
      j.recover()[0]!.attachBytes(Buffer.from("regenerated"), "new.txt", undefined, 79),
    ).rejects.toThrow(/reconciliation/);
  if (status === "acknowledged") {
    const history = new DatabaseSync(path, { readOnly: true });
    try {
      expect(
        history.prepare("SELECT status FROM legacy_file_review WHERE id=?").get(id)?.status,
      ).toBe("acknowledged");
    } finally {
      history.close();
    }
  }
  const independent = j.start({
    platform,
    installation,
    privateOfficeId: office,
    privatePeerId: peer,
    ownerUserId: peer,
    replyThreadId: thread,
    occurrenceId: "3",
    encodedCause: "fixture",
  })!;
  await independent.attachBytes(bytes, "old.txt", undefined, 1);
  expect(upload).toHaveBeenCalledTimes(1);
});

test("erased shared uncertainty holds changed pending and future tasks across restarts without a notice", async () => {
  const root = mkdtempSync(join(tmpdir(), "shared-unknown-"));
  const path = join(root, "journal");
  const { platform, installation } = target;
  const shared = {
    platform,
    installation,
    office: "C1",
    thread: "1",
    peer: "shared",
    occurrence: "2",
    kind: "shared" as const,
  };
  const dest = JSON.stringify(shared);
  const work = "shared-work";
  const old = Buffer.from("old");
  const changed = Buffer.from("regenerated");
  const id = createHash("sha256")
    .update(JSON.stringify([work, dest, "file.txt", null]))
    .update(old)
    .digest("hex");
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE file_replies(id TEXT PRIMARY KEY,platform TEXT,installation TEXT,target TEXT,filename TEXT,title TEXT,content BLOB,status TEXT,digest TEXT)",
  );
  const seed = db.prepare("INSERT INTO file_replies VALUES(?,?,?,?,?,?,?,?,?)");
  seed.run(id, platform, installation, dest, "file.txt", null, null, "unknown", null);
  seed.run(
    JSON.stringify([work, 1]),
    platform,
    installation,
    dest,
    "file.txt",
    "new title",
    changed,
    "pending",
    createHash("sha256")
      .update(JSON.stringify(["file.txt", "new title"]))
      .update(changed)
      .digest("hex"),
  );
  db.close();
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const upload = vi.fn(async () => {}),
    reply = vi.fn(async () => {});
  for (const task of [2, 3, 4]) {
    const reopened = new DatabaseSync(path);
    const outbox = openReplyOutbox(
      reopened,
      (write) => write(),
      () => [],
    );
    try {
      const route = outbox.connect({
        platform,
        installation,
        locateFile: async () => upload,
        locate: async () => ({ peer: "shared", reply }),
      });
      await route.retry();
      await route.retry();
      expect.soft(upload).not.toHaveBeenCalled();
      const otherRoute = { ...shared, occurrence: "3" };
      await expect(
        outbox.file({ work: work, task: task }, otherRoute, changed, "file.txt", undefined),
      ).rejects.toThrow(/reconciliation/);
      await expect
        .soft(outbox.file({ work: work, task: task }, shared, changed, "file.txt", "changed again"))
        .rejects.toThrow(/reconciliation.*original conversation/i);
      await expect
        .soft(
          outbox.file({ work: "candidate", task: task }, shared, changed, "another.txt", undefined),
        )
        .rejects.toThrow(/reconciliation/);
      await expect
        .soft(outbox.file({ work: work, task: task + 10 }, shared, old, "file.txt", undefined))
        .rejects.toThrow(/reconciliation/);
      await route.retry();
      expect.soft(reply).not.toHaveBeenCalled();
      expect.soft(upload).not.toHaveBeenCalled();
      if (task === 4) {
        await outbox.file(
          { work: "independent", task: 1 },
          otherRoute,
          changed,
          "ok.txt",
          undefined,
        );
        expect(upload).toHaveBeenCalledExactlyOnceWith(
          new Uint8Array(changed),
          "ok.txt",
          undefined,
        );
      }
    } finally {
      outbox.close();
      reopened.close();
    }
  }
});

test.each(["one-shot", "periodic"])(
  "a registered private %s fire uploads bytes once after restart",
  async (kind) => {
    const root = mkdtempSync(join(tmpdir(), "scheduled-file-"));
    const boot = () =>
      startTurnJournal(join(root, "turns.db"), connectOfficeRecords, undefined, undefined, {
        connectSchedules: registeredScheduleFiles(root, "team", ["D1"]),
      });
    let journal = boot();
    onTestFinished(() => {
      vi.useRealTimers();
      journal.close();
      rmSync(root, { recursive: true, force: true });
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const { listen, admit, uploads, route } = slackFileSource();
    await admit(journal);
    journal.close();
    journal = boot();
    const parent = journal.recover()[0]!;
    const text = "send the report";
    expect(
      kind === "periodic"
        ? parent.registerPeriodic({ text, cron: "* * * * *", timezone: "UTC" })
        : parent.registerOnce({ text, at: "2030-01-01T00:01:00Z" }),
    ).toBeDefined();
    parent.settle();
    journal.close();
    journal = boot();
    vi.setSystemTime(new Date("2030-01-01T00:01:00Z"));
    const bytes = Buffer.from("report bytes");
    const queued: (() => Promise<void>)[] = [];
    async function tick(installation: string) {
      route.installation = installation;
      const source = await listen();
      let fire!: () => void;
      await mountLiveReceipts({
        ...createIdentity({
          evidence: source.evidence,
          hostRecords: journal.facts,
          clock: Date.now,
        }),
        journal,
        source,
        installRegisteredTick(fn) {
          fire = fn;
        },
        queue: (fn) => queued.push(fn),
        consume: async (input, run) => {
          expect(input.text).toContain(text);
          await run.attachBytes(bytes, "report.txt", undefined, 1);
          return undefined;
        },
      });
      fire();
      fire();
    }
    await tick("replacement");
    expect(queued).toHaveLength(0);
    expect(uploads).not.toHaveBeenCalled();
    await tick("team");
    expect(queued).toHaveLength(1);
    await queued[0]!();
    await queued[0]!();
    expect(uploads).toHaveBeenCalledExactlyOnceWith({
      channel_id: "D1",
      thread_ts: "1",
      file: bytes,
      filename: "report.txt",
      title: undefined,
    });
  },
);

test("upgrade drains the original pending text and only undispatched files; acknowledged and uncertain uploads survive restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "file-upgrade-")),
    path = join(root, "turns.db");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE replies(id TEXT PRIMARY KEY,platform TEXT NOT NULL,installation TEXT NOT NULL,office TEXT NOT NULL,peer TEXT NOT NULL,thread TEXT,occurrence TEXT NOT NULL,text TEXT NOT NULL);
    INSERT INTO replies VALUES('before-upgrade','slack','team','D1','U1','1','2','old text')`);
  old.close();
  chmodSync(path, 0o600);
  const boot = () => startTurnJournal(path, connectOfficeRecords);
  let journal = boot();
  onTestFinished(() => {
    journal.close();
    rmSync(root, { force: true, recursive: true });
  });
  const bytes = Buffer.from("id,value\n1,clean\n");
  const { uploads, post, route, listen, admit } = slackFileSource();
  const connect = async () => journal.connectOutbox((await listen()).recovery);
  await admit(journal);
  journal.close();
  journal = boot();
  let work = journal.recover()[0]!;
  const enqueue = (task: number, name: string) => work.attachBytes(bytes, name, undefined, task);
  const tasks = await piFileCalls(root, work.anchor.workId, {
    "cleaned.csv": async (task) => {
      route.installation = "other-team";
      for (const id of ["fabricated", work.anchor.workId]) {
        const foreign = { ...target, office: "D2", work: id };
        await expect(async () =>
          Reflect.apply(Reflect.get(journal, "file"), journal, [id, foreign, bytes, "foreign.csv"]),
        ).rejects.toThrow(TypeError);
        await expect(
          journal.attachBytes(foreign, bytes, "foreign.csv", undefined, task),
        ).rejects.toThrow(/No admitted/);
      }
      await expect(
        Reflect.apply(work.attachBytes, work, [
          bytes,
          "foreign.csv",
          "title",
          task,
          { ...target, office: "D2" },
        ]),
      ).rejects.toThrow(/selector/);
      await expect(enqueue(task, "../escape")).rejects.toThrow("Invalid turn attachment");
      await expect(enqueue(task, "cleaned.csv")).rejects.toThrow(/pending/);
      await (await connect()).retry();
      route.installation = "team";
      route.peer = "foreign";
      await (await connect()).retry();
      expect(post).not.toHaveBeenCalled();
      expect(uploads).not.toHaveBeenCalled();
      journal.close();
      journal = boot();
      work = journal.recover()[0]!;
      route.peer = "U1";
      const second = await connect();
      await second.retry();
      expect(post).toHaveBeenCalledExactlyOnceWith({
        channel: "D1",
        thread_ts: "1",
        text: "old text",
      });
      expect(uploads).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          filename: "cleaned.csv",
          thread_ts: "1",
          channel_id: "D1",
          file: bytes,
        }),
      );
    },
    "unknown.csv": async (task) => {
      uploads.mockRejectedValueOnce(Error("/private/path bearer fixture"));
      await expect(enqueue(task, "unknown.csv")).rejects.toMatchObject({
        message: "Upload outcome unknown; not retrying",
      });
      await (await connect()).retry();
    },
    "crash.csv": async (task) => {
      uploads.mockImplementationOnce(async () => {
        journal.close(); // Receiver accepted the bytes; the process exits before recording the ack.
        return { ok: true, files: [{ ok: true, files: [{ id: "F2" }] }] };
      });
      await expect(enqueue(task, "crash.csv")).rejects.toThrow(/outcome unknown/);
    },
  });
  journal = boot();
  work = journal.recover()[0]!;
  await (await connect()).retry();
  await enqueue(tasks.get("cleaned.csv")!, "cleaned.csv");
  for (const name of ["unknown.csv", "crash.csv"])
    await expect(enqueue(tasks.get(name)!, name)).rejects.toThrow(/outcome unknown/);
  await expect(enqueue(NaN, "unowned.csv")).rejects.toThrow(/identity/);
  expect(uploads).toHaveBeenCalledTimes(3);
  expect(post).toHaveBeenCalledTimes(1);
});
