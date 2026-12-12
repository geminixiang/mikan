import { join } from "node:path";
import type { PublicConnection } from "../adapters/types.js";
import type { MessagingEventHandler } from "../runtime/types.js";
import { bindPublicRun } from "../runtime/public-occurrence.js";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
export function replayProbe(dir: string, handler: MessagingEventHandler) {
  const journal = startTurnJournal(join(dir, "replay.sqlite"), connectOfficeRecords);
  const connectPublic: PublicConnection = (source) =>
    bindPublicRun(
      source.lookup,
      ({ event, bot, context }) => handler.handleEvent(event, bot, context),
      journal.claimPublic,
      undefined,
      { failure: journal.publicFailure },
    );
  return {
    connectPublic,
    connectOutbox: journal.connectOutbox,
    claimPersonalSlash: (installation: string, occurrence: string) =>
      journal.claimPublic(JSON.stringify(["slack-personal-command", installation, occurrence])),
    claimInteraction: (id: string) =>
      journal.claimPublic(JSON.stringify(["discord-interaction", id])),
    close: journal.close,
  };
}
