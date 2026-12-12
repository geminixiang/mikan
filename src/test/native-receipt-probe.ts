import { join } from "node:path";
import { onTestFinished } from "vitest";
import type { ConnectNativeSource } from "../adapters/types.js";
import { createIdentity } from "../identity/index.js";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";

export function receiptProbe(dir: string) {
  const journal = startTurnJournal(join(dir, "probe.sqlite"), connectOfficeRecords);
  onTestFinished(() => journal.close());
  const commits: (() => Promise<void>)[] = [];
  const connect: ConnectNativeSource = (source) => {
    const identity = createIdentity({
      evidence: source.evidence,
      hostRecords: () => undefined,
      clock: Date.now,
    });
    mountLiveReceipts({
      source,
      journal,
      attestDM: identity.attestDM,
      bindAdmission: identity.bindAdmission,
      causeOwner: identity.causeOwner,
      persistenceFor: identity.persistenceFor,
      queue: (commit) => {
        commits.push(commit);
      },
      consume: async (input) => input.text,
    });
  };
  return { connect, commits };
}
