import { expect, vi } from "vitest";
import { listenSlackReceipts } from "../../adapters/slack/live-receipts.js";
import type { SlackSocketEventArgs } from "../../adapters/slack/types.js";
import { createIdentity } from "../../identity/index.js";
import { mountLiveReceipts } from "../../runtime/live-receipts.js";
import type { startTurnJournal } from "../../runtime/turn-journal.js";

export function slackFileSource() {
  const route = { installation: "team", peer: "U1" };
  let receive!: (args: SlackSocketEventArgs) => unknown;
  const uploads = vi.fn(async (_file: unknown) => ({
    ok: true,
    files: [{ ok: true, files: [{ id: "F1" }] }],
  }));
  const post = vi.fn(async () => ({ ok: true, channel: "D1", ts: "3" }));
  function listen() {
    return listenSlackReceipts({
      socket: {
        on: (_, listener) => {
          receive = listener;
        },
      },
      web: {
        auth: { test: async () => ({ ok: true, team_id: route.installation, user_id: "bot" }) },
        users: {
          info: async () => ({
            ok: true,
            user: {
              id: route.peer,
              team_id: route.installation,
              is_bot: false,
              is_app_user: false,
            },
          }),
        },
        conversations: {
          info: async () => ({ ok: true, channel: { id: "D1", is_im: true, user: route.peer } }),
        },
        chat: { postMessage: post },
        files: { uploadV2: uploads },
      },
    });
  }
  async function admit(journal: ReturnType<typeof startTurnJournal>) {
    const source = { ...(await listen()), recovery: undefined };
    const identity = createIdentity({
      evidence: source.evidence,
      hostRecords: journal.facts,
      clock: Date.now,
    });
    const queue = vi.fn();
    await mountLiveReceipts({
      ...identity,
      source,
      journal,
      queue,
      consume: async () => {
        throw Error("Unexpected run");
      },
    });
    await receive({
      ack: async () => {},
      body: { team_id: "team" },
      event: {
        type: "message",
        channel_type: "im",
        channel: "D1",
        user: "U1",
        ts: "2",
        thread_ts: "1",
        text: "clean file",
      },
    });
    expect(queue).toHaveBeenCalledOnce();
  }
  return { route, uploads, post, listen, admit };
}
