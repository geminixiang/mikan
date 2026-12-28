import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, vi } from "vitest";
import type { ConnectNativeSource } from "../../adapters/types.js";
import { createIdentity } from "../../identity/index.js";
import type { Cause, VerifiedInteraction } from "../../identity/types.js";
import { officeInstallations } from "../../office/installations.js";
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
  "fresh acknowledged then failure",
  "no engine",
  "confirmed",
  "confirmed then read error",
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
  const recoveryRead = mode === "recovery read" || mode === "confirmed then read error";
  const confirmed = mode === "confirmed" || mode === "confirmed then read error";
  const freshEffect = mode === "fresh acknowledged then failure";
  const fresh = freshEffect || mode === "fresh read";
  if (recoveryRead || freshEffect) {
    const prior = await SessionStore.open(workspace.office(address), office);
    await prior.close();
  }
  const path = join(workspace.stateDir, "private-recovery.sqlite");
  const snapshots = officeInstallations(workspace, installSessionStorage);
  const attempts = vi.fn<Parameters<Boot>[1]>();
  const dispatch = vi.fn();
  const runModel = vi.fn(async () => ({ stopReason: "stop" }));
  const readError = new Error("synthetic private storage detail");
  const cut = new InterruptedReceiptExecution("stop before settlement");
  const effect = confirmed || mode === "unknown";
  const expected = recoveryRead
    ? "I couldn't confirm the outcome of your earlier request. Check what happened before deciding whether to repeat it."
    : fresh
      ? "I couldn't confirm the outcome. Before trying again, check this chat for replies or files and check whether any requested action took effect."
      : mode === "unknown"
        ? "I couldn't confirm the outcome. Don't repeat the action yet. Look here for a completion notice or result, and check the affected service. If you're still unsure, ask an operator."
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
          run: async (_message, _reply, _platform, submission) => {
            if (!freshEffect) return runModel();
            const fence = submission.taskFence;
            if (!fence || fence.claim(1, "fixture action") !== "claimed")
              throw new Error("Missing fresh action admission");
            dispatch();
            expect(fence.acknowledge(1, "fixture action")).toBe(true);
            throw readError;
          },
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
              if (confirmed) expect(run.acknowledge(1, "fixture action")).toBe(true);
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
        (mode === "fresh read" && generation === 1) || (recoveryRead && generation === 2);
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
      } else if (generation === 1 && freshEffect) {
        await expect(commits.shift()!()).rejects.toBe(readError);
      } else if (generation === 1 && effect) {
        await expect(commits.shift()!()).rejects.toBe(cut);
      } else if (generation === 2 && !fresh) {
        expect(commits).toHaveLength(1);
        await commits.shift()!();
      }
      if (generation > 1) {
        await target.admit();
        expect(commits).toHaveLength(0);
      }
      const sent = expected && (generation > 1 || fresh);
      expect(attempts.mock.calls).toEqual(sent ? [[office, parent, expected]] : []);
      expect(dispatch).toHaveBeenCalledTimes(Number(effect || freshEffect));
      expect(runModel).not.toHaveBeenCalled();
    } finally {
      await target.stop();
      await runtime.shutdown();
      journal.close();
    }
  }
}

export async function checkOwnerTapFailure(
  workspace: Workspace,
  office: string,
  parent: number | null,
  outcome: "acknowledged" | "claimed" | "unknown",
  boot: (
    connect: ConnectNativeSource,
    record: (
      kind: "button" | "final" | "hint",
      chat: string,
      parent: number | null,
      text?: string,
    ) => void,
  ) => Promise<{
    issue(): Promise<unknown>;
    tap(valid: boolean): Promise<unknown>;
    stop(): Promise<void>;
  }>,
) {
  const snapshots = officeInstallations(workspace, installSessionStorage);
  const path = join(workspace.stateDir, "tap-failure.sqlite");
  const failure = new Error("fixture error after action dispatch");
  let dispatches = 0;
  const frames: {
    generation: number;
    kind: string;
    chat: string;
    parent: number | null;
    text?: string;
  }[] = [];
  for (const generation of [1, 2, 3]) {
    let evidence: Parameters<ConnectNativeSource>[0]["evidence"] | undefined;
    const journal = startTurnJournal(path, snapshots.officeRecords, (h: VerifiedInteraction) =>
      evidence?.(h),
    );
    const commits: (() => Promise<void>)[] = [];
    const target = await boot(
      async (native) => {
        const source = { ...native, evidence: snapshots.nativeIngress(native.evidence) };
        evidence = source.evidence;
        await mountLiveReceipts({
          source,
          journal,
          ...createIdentity({
            evidence: source.evidence,
            hostRecords: journal.facts,
            clock: Date.now,
          }),
          queue: (commit) => commits.push(commit),
          async consume(input, run) {
            if (input.text === "issue") {
              if (!run.issueButton) throw new Error("No admitted button issuer");
              await run.issueButton("Confirm", "approve");
              return undefined;
            }
            expect(input.text).toBe("approve");
            expect(run.claim(1, "fixture action")).toBe("claimed");
            dispatches++;
            if (outcome === "acknowledged") expect(run.acknowledge(1, "fixture action")).toBe(true);
            if (outcome === "unknown") expect(run.claim(1, "fixture action")).toBe("unknown");
            throw failure;
          },
        });
      },
      (kind, chat, replyTo, text) => frames.push({ generation, kind, chat, parent: replyTo, text }),
    );
    try {
      expect(commits).toHaveLength(0);
      await target.issue();
      if (generation === 1) {
        expect(commits).toHaveLength(1);
        await commits.shift()!();
        await target.tap(false);
        expect(commits).toHaveLength(0);
        await target.tap(true);
        expect(commits).toHaveLength(1);
        await expect(commits.shift()!()).rejects.toBe(failure);
      }
      await target.tap(true);
      expect(commits).toHaveLength(0);
      expect(dispatches).toBe(1);
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        expect(db.prepare("SELECT outcome FROM effects").all()).toEqual([{ outcome }]);
        expect(
          db.prepare("SELECT count(*) AS n FROM turns WHERE settled IS NOT NULL").get(),
        ).toEqual({ n: 2 });
        expect(db.prepare("SELECT count(*) AS n FROM replies").get()).toEqual({ n: 0 });
      } finally {
        db.close();
      }
    } finally {
      await target.stop();
      journal.close();
    }
  }
  expect(frames.filter((f) => f.kind === "button")).toHaveLength(1);
  const hints = frames.filter((f) => f.kind === "hint");
  expect(hints.map((f) => [f.generation, f.chat, f.text])).toEqual(
    [1, 2, 3].map((g) => [
      g,
      office,
      "This button is no longer available. Ask me for a new proposal.",
    ]),
  );
  expect(frames.filter((f) => f.kind === "final")).toEqual([
    {
      generation: 1,
      kind: "final",
      chat: office,
      parent,
      text:
        outcome === "acknowledged"
          ? "I couldn't confirm the outcome. Before trying again, check this chat for replies or files and check whether any requested action took effect."
          : "I couldn't confirm the outcome. Don't repeat the action yet. Look here for a completion notice or result, and check the affected service. If you're still unsure, ask an operator.",
    },
  ]);
}
