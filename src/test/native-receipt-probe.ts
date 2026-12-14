import { join } from "node:path";
import { onTestFinished } from "vitest";
import type { NativeSource, ConnectNativeSource } from "../adapters/types.js";
import { createIdentity } from "../identity/index.js";
import { publicOfficeSnapshots } from "../office/public-snapshots.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { createWorkspace } from "./workspace-fixture.js";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";

export function receiptProbe(
  dir: string,
  issueButton = false,
  bindings?: Parameters<typeof startTurnJournal>[4],
  draft?: string,
) {
  let native: NativeSource | undefined;
  const workspace = createWorkspace({
    root: join(dir, "probe-workspace"),
    stateDir: join(dir, "probe-state"),
  });
  const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
  const runs: string[] = [];
  const journal = startTurnJournal(
    join(dir, "probe.sqlite"),
    snapshots.officeRecords,
    (h: Parameters<NativeSource["evidence"]>[0]) => native?.evidence(h),
    undefined,
    bindings,
  );
  onTestFinished(() => journal.close());
  const commits: (() => Promise<void>)[] = [];
  const connect: ConnectNativeSource = (listener) => {
    const source = { ...listener, evidence: snapshots.nativeIngress(listener.evidence) };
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
        if (draft) await run.progress?.(draft);
        if (issueButton && runs.length === 1) {
          await run.issueButton?.("Confirm", "approve");
          return undefined;
        }
        return input.text;
      },
    });
  };
  return { connect, commits, runs, close: journal.close };
}
