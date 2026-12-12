import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startTurnJournal } from "../../runtime/turn-journal.js";
import { connectOfficeRecords } from "../../office/scope.js";
import type { ConversationResponder } from "../../runtime/types.js";
export async function replayFailedNotice(
  platform: string,
  conversation: string,
  thread: string,
  responder: ConversationResponder,
) {
  const root = mkdtempSync(join(tmpdir(), "notice-replay-"));
  const path = join(root, "journal");
  const facts = {
    platform,
    conversation,
    thread,
    responder,
    installation: "app",
    kind: "shared",
    type: "message",
    actor: "owner",
    occurrence: "123",
    nativeId: "123",
  };
  const id = JSON.stringify([platform, "app", conversation, "123"]);
  let j = startTurnJournal(path, connectOfficeRecords);
  try {
    j.claimPublic(id);
    await j.publicFailure(
      facts,
      "Couldn't start. Try again once. If it still fails, tell the operator which platform you used and when it happened.",
    );
    j.close();
    j = startTurnJournal(path, connectOfficeRecords);
    await j.publicFailure(facts);
    await j.publicFailure(facts);
  } finally {
    j.close();
    rmSync(root, { recursive: true, force: true });
  }
}
