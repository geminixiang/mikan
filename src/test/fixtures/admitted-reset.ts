import { join } from "node:path";
import { onTestFinished } from "vitest";
import { listenSlackReceipts } from "../../adapters/slack/live-receipts.js";
import type { SlackSocketEventArgs } from "../../adapters/slack/types.js";
import { connectPublicListener } from "../../adapters/public-occurrence.js";
import type { PublicConnection } from "../../adapters/types.js";
import { createIdentity } from "../../identity/index.js";
import { startTurnJournal } from "../../runtime/turn-journal.js";
import { storedOfficeRecords } from "../../office/scope.js";
import { installSessionStorage } from "../../sessions/session-store.js";
import {
  createConversationRuntime,
  publicFileReceipt,
} from "../../runtime/conversation-runtime.js";
import type {
  ConversationRuntimeOptions,
  MessagingBot,
  ConversationResponder,
} from "../../runtime/types.js";

export async function admittedResetRuntime(
  options: ConversationRuntimeOptions & {
    workspace: ReturnType<typeof import("../workspace-fixture.js").createWorkspace>;
  },
  bot: MessagingBot,
  responder: ConversationResponder,
) {
  const root = options.workspace.stateDir;
  const office = storedOfficeRecords(root, installSessionStorage, options.workspace);
  const journal = startTurnJournal(
    join(root, "reset-journal.sqlite"),
    office,
    undefined,
    undefined,
    { publicFileReceipt: (message) => publicFileReceipt(runtime, message) },
  );
  onTestFinished(() => journal.close());
  let receive!: (event: SlackSocketEventArgs) => unknown;
  const source = await listenSlackReceipts({
    socket: {
      on: (_, fn) => {
        receive = fn;
      },
    },

    web: {
      auth: { test: async () => ({ ok: true, team_id: "acme", user_id: "bot" }) },
      users: {
        info: async () => ({
          ok: true,
          user: { id: "peer", team_id: "acme", is_bot: false, is_app_user: false },
        }),
      },
      conversations: {
        info: async ({ channel }: { channel: string }) => ({
          ok: true,
          channel: { id: channel, is_im: true, user: "peer" },
        }),
      },
      chat: {
        postMessage: async (message) => {
          await bot.postMessage(message.channel, "text" in message ? (message.text ?? "") : "");
          return { ok: true };
        },
      },
    },
  });
  const identity = createIdentity({
    evidence: source.evidence,
    hostRecords: journal.facts,
    clock: Date.now,
  });
  let commit!: () => Promise<void>;
  let connect!: PublicConnection;
  const runtime: ReturnType<typeof createConversationRuntime> = createConversationRuntime(
    { ...options, attachBytes: journal.attachBytes },
    {
      ...identity,
      source,
      journal,
      queue(fn) {
        commit = fn;
      },
    },
    (install) => {
      connect = (listener) => install(listener.lookup, journal.claimPublic, office);
    },
  );
  const channel = connectPublicListener("slack", connect, () => "acme");
  let sequence = 0;
  function channelCommit(
    conversation = "C123",
    thread?: string,
    text = "/new",
    type: "message" | "session_view" = "message",
  ) {
    const id = `2000.${++sequence}`;
    return channel({
      conversation,
      thread,
      occurrence: id,
      nativeId: id,
      actor: "peer",
      nativeHumanInput: true,
      text,
      kind: "shared",
      type,
      materialize: async () => [],
      responder: {
        ...responder,
        respond: async (reply) => {
          await bot.postMessage(conversation, reply);
        },
      },
      bot,
    });
  }
  return {
    runtime,
    channelCommit,
    async dmReset(conversation = "C123") {
      await receive({
        body: { team_id: "acme" },
        event: {
          type: "message",
          channel_type: "im",
          channel: conversation,
          user: "peer",
          ts: `1000.${++sequence}`,
          text: "/new",
        },
        ack: async () => {},
      });
      await commit();
    },
    async channelReset(conversation = "C123") {
      await channelCommit(conversation)();
    },
  };
}
