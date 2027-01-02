import { NoticeRefused } from "../adapters/types.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, expect, vi } from "vitest";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { connectOfficeRecords } from "../office/scope.js";

test("reopening the Discord outbox preserves distinct destinations even when a thread and its parent starter have the same ID", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "discord-route-"));
  const path = join(root, "journal");
  let journal = startTurnJournal(path, connectOfficeRecords);
  onTestFinished(() => {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  });
  const postNotice = vi.fn().mockRejectedValue(new NoticeRefused("offline"));
  const facts = {
    platform: "discord",
    installation: "bot",
    conversation: "parent",
    type: "mention",
    actor: "human",
    kind: "shared",
    responder: { postNotice },
  };
  const cases = [
    { thread: "starter", nativeId: "inside", occurrence: "inside" },
    { parentMessageId: "starter", nativeId: "outside", occurrence: "outside" },
    { thread: "starter", nativeId: "legacy", occurrence: "legacy" },
  ];
  for (const route of cases) {
    const f = { ...facts, ...route };
    journal.claimPublic(JSON.stringify([f.platform, f.installation, f.conversation, f.nativeId]));
    await journal.publicFailure(f, "notice");
  }
  journal.close();
  const db = new DatabaseSync(path);
  db.prepare("UPDATE replies SET peer='shared' WHERE occurrence='legacy'").run();
  db.close();
  journal = startTurnJournal(path, connectOfficeRecords);
  const deliverSharedFailure = vi.fn(async (_office: string, thread: string | null) => {
    if (thread) throw new NoticeRefused("unknown channel");
  });
  const outbox = journal.connectOutbox({
    platform: "discord",
    installation: "bot",
    locate: vi.fn(),
    deliverSharedFailure,
  });
  await outbox.retry();
  await outbox.retry();
  expect(deliverSharedFailure.mock.calls).toEqual([
    ["parent", "starter", "inside", "notice"],
    ["parent", null, "starter", "notice"],
    ["parent", "starter", "inside", "notice"],
  ]);
  expect(postNotice).toHaveBeenCalledTimes(3);
});
