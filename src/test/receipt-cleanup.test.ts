import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { connectOfficeRecords } from "../office/scope.js";
import { admittedOwnerWork, InterruptedReceiptExecution } from "../runtime/live-receipts.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { privateReceiptFixture } from "./fixtures/vault-private-receipt.js";

async function failedCleanup() {
  const root = mkdtempSync(join(tmpdir(), "receipt-cleanup-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dm = await privateReceiptFixture(root);
  expect(dm.actual.attachEngine("test", 1)).toBe(true);
  const failure = Error("Failed to revoke");
  const cleanup = vi.fn(async () => {
    throw failure;
  });
  admittedOwnerWork(dm.journal, dm.actual)!.onClose(cleanup);
  return { root, dm, failure, cleanup };
}

test("a failed owner cleanup cannot settle an interrupted Pi submission", async () => {
  const { root, dm, cleanup } = await failedCleanup();
  const interrupted = new InterruptedReceiptExecution();
  const turn = dm.close(async () => {
    throw interrupted;
  });
  await expect(turn).rejects.toBe(interrupted);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(dm.messages).toEqual([]);
  dm.journal.close();
  const reopened = startTurnJournal(join(root, "receipt.sqlite"), connectOfficeRecords);
  try {
    expect(reopened.recover().map((work) => work.anchor.workId)).toEqual([dm.actual.workId]);
  } finally {
    reopened.close();
  }
});

test("a failed owner cleanup still fails an otherwise completed turn", async () => {
  const { dm, failure, cleanup } = await failedCleanup();
  await expect(dm.close("done")).rejects.toBe(failure);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(dm.messages.map(({ text }) => text)).not.toContain("done");
});
