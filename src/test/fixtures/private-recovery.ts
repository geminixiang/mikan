import { join } from "node:path";
import { expect, vi } from "vitest";
import type { ConnectNativeSource } from "../../adapters/types.js";
import { createIdentity } from "../../identity/index.js";
import type { Cause, VerifiedInteraction } from "../../identity/types.js";
import { publicOfficeSnapshots } from "../../office/public-snapshots.js";
import type { OfficeAddress, Workspace } from "../../office/types.js";
import { createConversationRuntime } from "../../runtime/conversation-runtime.js";
import { InterruptedReceiptExecution, mountLiveReceipts } from "../../runtime/live-receipts.js";
import { startTurnJournal } from "../../runtime/turn-journal.js";
import { installSessionStorage, SessionStore } from "../../sessions/session-store.js";
import { runtimeServices } from "../runtime-services.js";
import type { Boot } from "./planned-private-reply.js";

export const recoveryCases = [
  "recovery read",
  "fresh read",
  "no engine",
  "confirmed",
  "unknown",
] as const;

export async function checkPrivateRecovery(
  workspace: Workspace,
  address: OfficeAddress,
  parent: number | null,
  mode: (typeof recoveryCases)[number],
  boot: Boot,
) {
  const office = address.conversationId;
  if (mode === "recovery read") {
    const prior = await SessionStore.open(workspace.office(address), office);
    await prior.close();
  }
  const path = join(workspace.stateDir, "private-recovery.sqlite");
  const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
  const attempts = vi.fn<Parameters<Boot>[1]>();
  const dispatch = vi.fn();
  const runModel = vi.fn(async () => ({ stopReason: "stop" }));
  const readError = new Error("synthetic private storage detail");
  const cut = new InterruptedReceiptExecution("stop before settlement");
  const effect = mode === "confirmed" || mode === "unknown";
  const expected =
    mode === "recovery read"
      ? "I couldn't confirm the outcome of your earlier request. Check what happened before deciding whether to repeat it."
      : mode === "fresh read"
        ? "Couldn't start. Try again once. If it still fails, tell the operator which platform you used and when it happened."
        : mode === "unknown"
          ? "I couldn't confirm whether the action completed. Do not repeat it until you've checked the provider state."
          : undefined;
  for (const generation of [1, 2, 3]) {
    const journal = startTurnJournal(path, snapshots.officeRecords);
    const commits: (() => Promise<void>)[] = [];
    let connect!: ConnectNativeSource;
    const runtime = createConversationRuntime<VerifiedInteraction, Cause>(
      {
        ...runtimeServices(workspace.stateDir),
        models: { find: () => undefined },
        runnerFactory: async () => ({
          dispose: async () => {},
          syncChatHistory: async () => {},
          compact: async () => ({ compacted: false }),
          run: runModel,
        }),
      },
      (install) => {
        connect = (native) => {
          const source = { ...native, evidence: snapshots.nativeIngress(native.evidence) };
          const binding = {
            source,
            journal,
            queue: (fn: () => Promise<void>) => {
              commits.push(fn);
            },
            ...createIdentity({
              evidence: source.evidence,
              hostRecords: journal.facts,
              clock: Date.now,
            }),
          };
          if (generation !== 1 || !effect) return install(binding);
          return mountLiveReceipts({
            ...binding,
            consume: async (_input, run) => {
              expect(run.claim(1, "fixture action")).toBe("claimed");
              dispatch();
              if (mode === "confirmed") expect(run.acknowledge(1, "fixture action")).toBe(true);
              throw cut;
            },
          });
        };
      },
    );
    const target = await boot(connect, attempts);
    try {
      if (generation === 1) {
        expect(commits).toHaveLength(0);
        await target.admit();
        expect(commits).toHaveLength(1);
        expect(attempts.mock.calls).toEqual([]);
      }
      const fail =
        (mode === "fresh read" && generation === 1) ||
        (mode === "recovery read" && generation === 2);
      if (fail) {
        expect(commits).toHaveLength(1);
        const read = vi.spyOn(SessionStore, "engineRegistration").mockRejectedValue(readError);
        const calls = read.mock.calls;
        try {
          await expect(commits.shift()!()).rejects.toBe(readError);
        } finally {
          read.mockRestore();
        }
        expect(calls[0]?.[1]).toBe(office);
        if (generation === 2) expect(calls[0]?.[2]).toEqual(expect.any(String));
      } else if (generation === 1 && effect) {
        await expect(commits.shift()!()).rejects.toBe(cut);
      } else if (generation === 2 && mode !== "fresh read") {
        expect(commits).toHaveLength(1);
        await commits.shift()!();
      }
      if (generation > 1) {
        await target.admit();
        expect(commits).toHaveLength(0);
      }
      const sent = expected && (generation > 1 || mode === "fresh read");
      expect(attempts.mock.calls).toEqual(sent ? [[office, parent, expected]] : []);
      expect(dispatch).toHaveBeenCalledTimes(Number(effect));
      expect(runModel).not.toHaveBeenCalled();
    } finally {
      await target.stop();
      await runtime.shutdown();
      journal.close();
    }
  }
}
