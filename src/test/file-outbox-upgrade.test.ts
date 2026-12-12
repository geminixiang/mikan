import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { fileOutbox } from "../runtime/file-outbox.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { connectOfficeRecords } from "../office/scope.js";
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
test("prototype rows drain only from pending and block new unidentified replays", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE file_replies(id TEXT PRIMARY KEY,platform TEXT,installation TEXT,target TEXT,filename TEXT,title TEXT,content BLOB,status TEXT)",
    );
    for (const status of ["pending", "unknown", "acknowledged"]) {
      db.prepare("INSERT INTO file_replies VALUES(?,?,?,?,?,?,?,?)").run(
        status,
        target.platform,
        target.installation,
        JSON.stringify(target),
        "old.txt",
        null,
        Buffer.from("old"),
        status,
      );
    }
    const files = fileOutbox(db, () => false),
      upload = vi.fn(async () => {});
    const native = { ...target, locateFile: async () => upload };
    files.connect(native);
    await files.retry(native, () => {});
    await files.retry(native, () => {});
    await expect(
      files.enqueue("work", target, Buffer.from("new"), "new.txt", undefined, 1),
    ).rejects.toThrow(/reconciliation/);
    expect(upload).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
  }
});

test("upgrade drains the original pending text and only undispatched files; acknowledged and uncertain uploads survive restart", async ({
  onTestFinished,
}) => {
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
