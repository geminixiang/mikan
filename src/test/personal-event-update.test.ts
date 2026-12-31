import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, onTestFinished, test, vi } from "vitest";
import { OfficeEventStore } from "../events/index.js";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { registeredScheduleFiles } from "./fixtures/registered-schedule-files.js";
import { createWorkspace } from "./workspace-fixture.js";

const receipt = {
  platform: "slack",
  installation: "install-a",
  privateOfficeId: "dm-a",
  privatePeerId: "peer-a",
  ownerUserId: "peer-a",
  occurrenceId: "original",
  replyThreadId: "thread-a",
  encodedCause: "fixture",
};
const periodic = {
  platform: receipt.platform,
  conversationId: receipt.privateOfficeId,
  conversationKind: "direct",
  type: "periodic",
  text: "check inventory",
  schedule: "38 5 * * *",
  timezone: "UTC",
} as const;
const corrected = { ...periodic, schedule: "38 17 * * *" };
function fixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2030-01-01T05:37:00Z"));
  const stateDir = mkdtempSync(join(tmpdir(), "mikan-private-edit-"));
  onTestFinished(() => {
    vi.useRealTimers();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const path = join(stateDir, "host.sqlite");
  const workspace = createWorkspace({ stateDir, root: join(stateDir, "workspace") });
  const office = workspace.office({ platform: "slack", conversationId: "dm-a" });
  office.ensure();
  const files = office.eventFiles();
  function boot() {
    const journal = startTurnJournal(path, connectOfficeRecords, undefined, undefined, {
      connectSchedules: registeredScheduleFiles(stateDir),
    });
    onTestFinished(journal.close);
    return { journal, store: new OfficeEventStore(files, undefined, journal.pendingSchedule) };
  }
  return { ...boot(), boot, files, path };
}

test("a fresh turn edits an old private reminder after restart without changing its authority or admitting a stale tick", async () => {
  const { journal, files, boot, path } = fixture();
  const original = journal.start(receipt)!;
  original.settle();
  journal.close();
  const registrationId = "legacy";
  const legacy = files.publish(
    "work-legacy.json",
    JSON.stringify({ ...periodic, personalSchedule: true, registrationId }),
  );
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO schedule_bindings VALUES(?,?,?)").run(
    JSON.stringify([receipt.platform, receipt.privateOfficeId, registrationId, legacy.identity]),
    original.anchor.workId,
    "2030-01-01T05:38:00.000Z",
  );
  db.close();
  const { journal: next, store } = boot();
  const [old] = await store.list();
  expect(old).toMatchObject({ personalSchedule: true, payload: { thread: receipt.replyThreadId } });
  const filename = old!.filename;
  expect(await store.read(filename)).toMatchObject({
    personalSchedule: true,
    payload: { thread: receipt.replyThreadId },
  });
  await expect(store.update(filename, corrected)).rejects.toThrow();
  vi.setSystemTime(new Date("2030-01-01T05:38:00Z"));
  const [stale] = next.acceptDueFires();
  const editor = next.start({ ...receipt, occurrenceId: "edit" })!;
  const { filename: replacement } = editor.writeSchedule(
    { ...corrected, thread: "not-the-target" },
    filename,
  );
  expect(replacement).not.toBe(filename);
  expect(files.list()).toEqual([replacement]);
  expect(await store.list()).toMatchObject([
    {
      filename: replacement,
      personalSchedule: true,
      nextRun: "2030-01-01T17:38:00.000Z",
      payload: { ...corrected, thread: receipt.replyThreadId },
    },
  ]);
  expect(() => editor.writeSchedule(periodic, filename)).toThrow();
  editor.settle();
  expect(stale!.start()).toBeUndefined();
  next.close();
  const { journal: restored } = boot();
  vi.setSystemTime(new Date("2030-01-01T17:38:00Z"));
  const [due] = restored.acceptDueFires();
  const child = due!.start()!;
  expect(child.registeredInput()).toEqual({
    occurrence: receipt.occurrenceId,
    text: periodic.text,
    eventName: replacement.slice(0, -5),
  });
  expect(child.sessionKey).toBe(original.sessionKey);
  expect(child.anchor.ownerUserId).toBe(receipt.ownerUserId);
  expect(restored.acceptDueFires()).toEqual([]);
});

test("only live work for the same owner, installation and registered session can rotate a private file", async () => {
  const { journal, files, store, path } = fixture();
  const owner = journal.start(receipt)!;
  const { filename } = owner.writeSchedule(periodic);
  expect(JSON.parse(files.read(filename).content)).toMatchObject({
    personalSchedule: true,
    thread: receipt.replyThreadId,
  });
  await store.create("ordinary.json", periodic);
  expect(await store.read("ordinary.json")).not.toHaveProperty("personalSchedule");
  expect(() => owner.writeSchedule(corrected, "ordinary.json")).toThrow();
  expect(() => owner.writeSchedule({ ...corrected, type: "immediate" }, filename)).toThrow();
  expect(() => owner.writeSchedule({ ...corrected, conversationId: "dm-b" }, filename)).toThrow();
  owner.settle();
  expect(() => owner.writeSchedule(corrected, filename)).toThrow();
  for (const [occurrenceId, other] of Object.entries({
    user: { ownerUserId: "peer-b", privatePeerId: "peer-b" },
    thread: { replyThreadId: "thread-b" },
    installation: { installation: "install-b" },
  })) {
    const editor = journal.start({ ...receipt, ...other, occurrenceId })!;
    expect(() => editor.writeSchedule(corrected, filename)).toThrow();
  }
  const db = new DatabaseSync(path);
  db.prepare("UPDATE sessions SET instance='replacement' WHERE instance=?").run(
    owner.anchor.sessionInstanceId,
  );
  db.close();
  const fresh = journal.start({ ...receipt, occurrenceId: "new" })!;
  expect(() => fresh.writeSchedule(corrected, filename)).toThrow();
  expect(files.list().toSorted()).toEqual(["ordinary.json", filename]);
});

test("failed journal switch keeps the original queue entry; a started one-shot cannot be rearmed", async () => {
  const { journal, files, store, path } = fixture();
  const owner = journal.start(receipt)!;
  const { filename } = owner.writeSchedule({
    ...periodic,
    type: "one-shot",
    at: "2030-01-01T05:38:00Z",
    text: "/new",
  });
  vi.setSystemTime(new Date("2030-01-01T05:38:00Z"));
  const [fire] = journal.acceptDueFires();
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TRIGGER refuse BEFORE INSERT ON schedule_bindings BEGIN SELECT RAISE(ABORT, 'forced failure'); END",
  );
  expect(() => owner.writeSchedule(corrected, filename)).toThrow(/forced failure/);
  db.exec("DROP TRIGGER refuse");
  db.close();
  expect(files.list()).toEqual([filename]);
  expect(await store.list()).toMatchObject([{ filename, personalSchedule: true }]);
  const started = fire!.start()!;
  expect(started.registeredInput()?.text).toBe("/new");
  expect(() => owner.writeSchedule(corrected, filename)).toThrow();
  expect(started.settle()).toBe(true);
  expect(journal.acceptDueFires()).toEqual([]);
});

test("rotating a periodic file preserves started-fire recovery and cancels only queued ticks", () => {
  const { journal, path, boot } = fixture();
  const owner = journal.start(receipt)!;
  const { filename } = owner.writeSchedule(periodic);
  vi.setSystemTime(new Date("2030-01-01T05:38:00Z"));
  const started = journal.acceptDueFires()[0]!.start()!;
  vi.setSystemTime(new Date("2030-01-02T05:38:00Z"));
  const [queued] = journal.acceptDueFires();
  owner.writeSchedule(corrected, filename);
  expect(queued!.start()).toBeUndefined();
  expect(started.registeredInput()?.eventName).toBe(filename.slice(0, -5));
  owner.settle();
  journal.close();
  const { journal: restored } = boot();
  expect(restored.recover()).toEqual([]);
  const db = new DatabaseSync(path);
  const phases = db.prepare("SELECT phase FROM schedule_fires ORDER BY due").all();
  db.close();
  expect(phases).toEqual([{ phase: "reported" }, { phase: "cancelled" }]);
});

test("even identical personal file contents cannot transfer a schedule binding", async () => {
  const { journal, files, store } = fixture();
  const owner = journal.start(receipt)!;
  const { filename } = owner.writeSchedule(periodic);
  const registered = files.read(filename);
  registered.retire();
  files.publish(filename, registered.content);
  expect(await store.read(filename)).toMatchObject({ personalSchedule: true });
  expect(() => owner.writeSchedule(corrected, filename)).toThrow();
  expect(await store.list()).toEqual([]);
});

test("a personal cancellation retires the timer and pending fire only from the verified session", async () => {
  const { journal, store, files, path } = fixture();
  const owner = journal.start(receipt)!;
  const { filename } = owner.writeSchedule(periodic);
  vi.setSystemTime(new Date("2030-01-01T05:38:00Z"));
  const [fire] = journal.acceptDueFires();
  await expect(store.delete(filename)).rejects.toThrow(/verified owner/);
  const other = journal.start({
    ...receipt,
    occurrenceId: "different",
    replyThreadId: "other-thread",
  })!;
  expect(() => other.writeSchedule("delete", filename)).toThrow();
  expect(files.list()).toEqual([filename]);
  owner.writeSchedule("delete", filename);
  expect(fire!.start()).toBeUndefined();
  expect(files.list()).toEqual([]);
  const db = new DatabaseSync(path);
  expect(db.prepare("SELECT due FROM schedule_bindings").get()?.due).toBe("never");
  expect(db.prepare("SELECT phase FROM schedule_fires").get()?.phase).toBe("cancelled");
  db.close();
});
