import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { fileOutbox } from "../runtime/file-outbox.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { connectOfficeRecords } from "../office/scope.js";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";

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
  const enqueue = (task: number, name: string) =>
    journal.file("work", target, bytes, name, undefined, task);
  let installation = "other-team",
    peer = "U1",
    interrupt = false;
  const uploads = vi.fn(async (_file: unknown) => {
    if (interrupt) throw Error("/private/path bearer fixture");
    return { ok: true, files: [{ ok: true, files: [{ id: "F1" }] }] };
  });
  const post = vi.fn(async () => ({ ok: true, channel: "D1", ts: "3" }));
  async function connect() {
    const slack = await listenSlackReceipts({
      socket: { on: () => {} },
      web: {
        auth: { test: async () => ({ ok: true, team_id: installation, user_id: "bot" }) },
        users: {
          info: async () => ({
            ok: true,
            user: { id: peer, team_id: installation, is_bot: false, is_app_user: false },
          }),
        },
        conversations: {
          info: async () => ({ ok: true, channel: { id: "D1", is_im: true, user: peer } }),
        },
        chat: { postMessage: post },
        files: { uploadV2: uploads },
      },
    });
    return journal.connectOutbox(slack.recovery);
  }
  await expect(enqueue(1, "../escape")).rejects.toThrow("Invalid turn attachment");
  await expect(enqueue(1, "cleaned.csv")).rejects.toThrow(/pending/);
  await (await connect()).retry();
  installation = "team";
  peer = "foreign";
  await (await connect()).retry();
  expect(post).not.toHaveBeenCalled();
  expect(uploads).not.toHaveBeenCalled();
  journal.close();
  journal = boot();
  peer = "U1";
  const second = await connect();
  await second.retry();
  expect(post).toHaveBeenCalledExactlyOnceWith({ channel: "D1", thread_ts: "1", text: "old text" });
  expect(uploads).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      filename: "cleaned.csv",
      thread_ts: "1",
      channel_id: "D1",
      file: bytes,
    }),
  );
  interrupt = true;
  await expect(enqueue(2, "unknown.csv")).rejects.toMatchObject({
    message: "Upload outcome unknown; not retrying",
  });
  await second.retry();
  uploads.mockImplementationOnce(async () => {
    journal.close(); // Receiver accepted the bytes; the process exits before recording the ack.
    return { ok: true, files: [{ ok: true, files: [{ id: "F2" }] }] };
  });
  await expect(enqueue(3, "crash.csv")).rejects.toThrow(/outcome unknown/);
  journal = boot();
  interrupt = false;
  await (await connect()).retry();
  await enqueue(1, "cleaned.csv");
  await expect(enqueue(2, "unknown.csv")).rejects.toThrow(/outcome unknown/);
  await expect(enqueue(3, "crash.csv")).rejects.toThrow(/outcome unknown/);
  await expect(enqueue(NaN, "unowned.csv")).rejects.toThrow(/identity/);
  expect(uploads).toHaveBeenCalledTimes(3);
  expect(post).toHaveBeenCalledTimes(1);
});
