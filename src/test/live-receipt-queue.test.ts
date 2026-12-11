import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { listenSlackReceipts } from "../adapters/slack/live-receipts.js";
import { createIdentity } from "../identity/index.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";
import type { SlackSocketEventArgs } from "../adapters/slack/types.js";

test("queued DM receipts cannot exchange text, attachments, or reply destinations", async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), "mikan-receipt-"));
  const journal = startTurnJournal(join(dir, "turns.sqlite"));
  onTestFinished(() => {
    journal.close();
    rmSync(dir, { force: true, recursive: true });
  });
  let receive!: (args: SlackSocketEventArgs) => unknown;
  const post = vi.fn(async (_message: unknown) => ({ ok: true }));
  const source = await listenSlackReceipts({
    socket: {
      on(event, listener) {
        expect(event).toBe("message");
        receive = listener;
      },
    },
    web: {
      auth: { test: async () => ({ ok: true, team_id: "install-a", user_id: "bot" }) },
      users: {
        info: async () => ({
          ok: true,
          user: { id: "alice", team_id: "install-a", is_bot: false, is_app_user: false },
        }),
      },
      conversations: { info: async () => ({ ok: true, channel: { is_im: true, user: "alice" } }) },
      chat: { postMessage: post },
    },
  });
  const identity = createIdentity({
    evidence: source.evidence,
    hostRecords: () => undefined,
    clock: Date.now,
  });
  const queued: (() => Promise<void>)[] = [];
  const inputs: string[] = [];
  mountLiveReceipts({
    source,
    journal,
    causeOwner: identity.causeOwner,
    persistenceFor: identity.persistenceFor,
    attestDM: identity.attestDM,
    bindAdmission: identity.bindAdmission,
    queue: (commit) => {
      queued.push(commit);
    },
    consume: async (receipt) => {
      inputs.push(receipt.text);
      return receipt.text + ":" + receipt.attachments.map((a) => a.name).join(",");
    },
  });
  const deliver = (text: string, thread: string) =>
    receive({
      ack: async () => {},
      body: { team_id: "install-a" },
      event: {
        type: "message",
        channel_type: "im",
        channel: "D1",
        user: "alice",
        ts: thread + ".1",
        thread_ts: thread,
        text,
        files: [{ name: text + ".txt" }],
      },
    });
  await Promise.all([deliver("first", "100"), deliver("second", "200")]);
  await deliver("first", "100");
  expect(queued).toHaveLength(2);
  await Reflect.apply(queued[0]!, undefined, [{ text: "second", reply: post }]);
  expect(inputs).toEqual([]);
  await queued[1]!();
  await queued[0]!();
  await queued[1]!();
  expect(inputs).toEqual(["second", "first"]);
  expect(post.mock.calls).toEqual([
    [{ channel: "D1", thread_ts: "200", text: "second:second.txt" }],
    [{ channel: "D1", thread_ts: "100", text: "first:first.txt" }],
  ]);
});
