import { join } from "node:path";
import { onTestFinished } from "vitest";
import { connectPublicListener } from "../../adapters/public-occurrence.js";
import type { PublicConnection } from "../../adapters/types.js";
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

export async function admittedConversationRuntime(
  options: ConversationRuntimeOptions & {
    workspace: ReturnType<typeof import("../workspace-fixture.js").createWorkspace>;
  },
  bot: MessagingBot,
  responder: ConversationResponder,
  installation = "acme",
) {
  const root = options.workspace.stateDir;
  const office = storedOfficeRecords(root, installSessionStorage, options.workspace);
  const journal = startTurnJournal(
    join(root, "conversation-journal.sqlite"),
    office,
    undefined,
    undefined,
    { publicFileReceipt: (message) => publicFileReceipt(runtime, message) },
  );
  onTestFinished(() => journal.close());
  let connect!: PublicConnection;
  const runtime: ReturnType<typeof createConversationRuntime> = createConversationRuntime(
    { ...options, attachBytes: journal.attachBytes },
    undefined,
    (install) => {
      connect = (listener) => install(listener.lookup, journal.claimPublic, office);
    },
  );
  const channel = connectPublicListener("slack", connect, () => installation);
  let sequence = 0;
  function channelCommit(
    conversation = "C123",
    thread?: string,
    text = "hello",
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
  return { runtime, channelCommit };
}
