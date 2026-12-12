import { assertSessionKeyBelongsToConversation, threadSuffixOf } from "../sessions/session-key.js";
import type {
  ConversationRuntimeOptions,
  ConversationMessage,
  NoticeRoute,
  RegisteredDestination,
  QueueOutcome,
} from "./types.js";

export function installSlackStartup(
  enumerate: NonNullable<ConversationRuntimeOptions["startupTranscripts"]>,
  port: NonNullable<ConversationRuntimeOptions["slackStartup"]>,
  execute: (
    message: ConversationMessage,
    current: () => Promise<boolean>,
  ) => Promise<string | undefined>,
) {
  const routes = new WeakMap<RegisteredDestination, NoticeRoute>();
  const targetFor = port.bind((actual) => routes.get(actual));
  let boot: Promise<void> | undefined;
  port.install(function ready() {
    if (arguments.length) return Promise.resolve();
    return (boot ??= scan());
  });
  async function scan() {
    for await (const { address, sessionKey, requestId, id, pin, current } of enumerate()) {
      assertSessionKeyBelongsToConversation(sessionKey, address.conversationId);
      const thread = threadSuffixOf(sessionKey) ?? undefined;
      const actual = Object.freeze({}) as RegisteredDestination;
      routes.set(actual, Object.freeze({ address, sessionKey, thread }));
      const target = (() => {
        try {
          return targetFor(actual);
        } finally {
          routes.delete(actual);
        }
      })();
      if (!target) continue;
      let used = false,
        outcome: QueueOutcome = "closed";
      const { offer, reply, kind } = target;
      async function commit() {
        if (arguments.length || used) return;
        used = true;
        await Promise.resolve();
        if (outcome !== "accepted") return;
        if (!(await current())) return;
        const text = await execute(
          {
            address,
            sessionKey,
            threadTs: thread,
            requestId,
            transcriptPin: pin,
            id,
            conversationKind: kind,
            userId: "",
            text: "",
          },
          current,
        );
        if (text !== undefined) await reply(text);
      }
      outcome = port.admit(requestId, () => offer(commit));
    }
  }
}
