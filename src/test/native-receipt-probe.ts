import { join } from "node:path";
import { onTestFinished } from "vitest";
import type { NativeSource, ConnectNativeSource } from "../adapters/types.js";
import { createIdentity } from "../identity/index.js";
import { connectOfficeRecords } from "../office/scope.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";

export function receiptProbe(dir: string, issueButton = false) {
  let native: NativeSource | undefined;
  const runs: string[] = [];
  const journal = startTurnJournal(
    join(dir, "probe.sqlite"),
    connectOfficeRecords,
    (h: Parameters<NativeSource["evidence"]>[0]) => native?.evidence(h),
  );
  onTestFinished(() => journal.close());
  const commits: (() => Promise<void>)[] = [];
  const connect: ConnectNativeSource = (source) => {
    native = source;
    const identity = createIdentity({
      evidence: source.evidence,
      hostRecords: journal.facts,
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
      recoveryFor: identity.recoveryFor,
      consume: async (input, run) => {
        runs.push(input.text);
        if (issueButton && runs.length === 1) {
          await run.issueButton?.("Confirm", "approve");
          return undefined;
        }
        return input.text;
      },
    });
  };
  return { connect, commits, runs };
}
