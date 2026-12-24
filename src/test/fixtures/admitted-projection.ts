import type { publicOfficeSnapshots } from "../../office/public-snapshots.js";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { listenSlackReceipts } from "../../adapters/slack/live-receipts.js";
import type { SlackSocketEventArgs } from "../../adapters/slack/types.js";
import { createIdentity } from "../../identity/index.js";
import { storedOfficeRecords } from "../../office/scope.js";
import type { WorkspaceProjection, Workspace, OfficeAddress } from "../../office/types.js";
import { installSessionStorage } from "../../sessions/session-store.js";
import { startTurnJournal } from "../../runtime/turn-journal.js";
import { mountLiveReceipts } from "../../runtime/live-receipts.js";

export async function withAdmittedProjection<T>(
  workspace: Workspace,
  address: OfficeAddress,
  consume: (
    projection: WorkspaceProjection,
    journal: ReturnType<typeof startTurnJournal>,
  ) => Promise<T>,
  snapshots?: ReturnType<typeof publicOfficeSnapshots>,
  peer = "peer",
  turn?: { journal: ReturnType<typeof startTurnJournal>; ts: string },
) {
  mkdirSync(workspace.stateDir, { recursive: true });
  const journal =
    turn?.journal ??
    startTurnJournal(
      join(workspace.stateDir, `${randomUUID()}.sqlite`),
      snapshots?.officeRecords ??
        storedOfficeRecords(workspace.stateDir, installSessionStorage, workspace),
    );
  let listener!: (args: SlackSocketEventArgs) => unknown;
  let commit!: () => Promise<void>;
  let result!: T;
  try {
    const native = await listenSlackReceipts({
      socket: {
        on: (_, fn) => {
          listener = fn;
        },
      },

      web: {
        auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
        users: {
          info: async () => ({
            ok: true,
            user: { id: peer, team_id: "acme", is_bot: false, is_app_user: false },
          }),
        },
        conversations: {
          info: async ({ channel }: { channel: string }) => ({
            ok: true,
            channel: { id: channel, is_im: true, user: peer },
          }),
        },
        chat: { postMessage: async () => ({ ok: true }) },
      },
    });
    const source = snapshots
      ? { ...native, evidence: snapshots.nativeIngress(native.evidence) }
      : native;
    const identity = createIdentity({
      evidence: source.evidence,
      hostRecords: journal.facts,
      clock: Date.now,
    });
    await mountLiveReceipts({
      ...identity,
      source,
      journal,
      queue(fn) {
        commit = fn;
      },
      consume: async (_, run) => {
        result = await consume(run.workspaceProjection(), journal);
        return undefined;
      },
    });
    await listener({
      ack: async () => {},
      body: { team_id: "acme" },
      event: {
        channel_type: "im",
        type: "message",
        channel: address.conversationId,
        user: peer,
        ts: turn?.ts ?? "100.1",
        text: "hello",
      },
    });
    await commit();
    return result;
  } finally {
    if (!turn) journal.close();
  }
}
