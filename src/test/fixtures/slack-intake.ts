import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { onTestFinished } from "vitest";
import { publicOfficeSnapshots } from "../../office/public-snapshots.js";
import type { Workspace } from "../../office/types.js";
import type { SlackMessagingBotOptions } from "../../adapters/slack/types.js";
import type { MessagingEventHandler } from "../../runtime/types.js";
import { startTurnJournal } from "../../runtime/turn-journal.js";
import { SessionStore, installSessionStorage } from "../../sessions/session-store.js";
export function slackTestIntake(
  workspace: Workspace,
  handler: MessagingEventHandler,
): NonNullable<SlackMessagingBotOptions["installIntake"]> {
  const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
  const journal = startTurnJournal(
    join(workspace.stateDir, `intake-${randomUUID()}.sqlite`),
    snapshots.officeRecords,
  );
  onTestFinished(() => journal.close());
  return (lookup) =>
    snapshots.installSlackIntake(
      lookup,
      journal.slackReceiptReads({
        active: handler.isRunning.bind(handler),
        historyExists: SessionStore.historyExists,
        receiptSubmission: SessionStore.receiptSubmission,
      }),
    );
}
