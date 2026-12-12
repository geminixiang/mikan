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
    for await (const {
      address,
      sessionKey,
      requestId,
      id,
      pin,
      current,
      resumed,
      withOffice,
    } of enumerate()) {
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
      const { offer, reply } = target;
      async function commit() {
        if (arguments.length || used) return;
        used = true;
        await Promise.resolve();
        if (outcome !== "accepted") return;
        let announced = false;
        let refusal = "Not resumed: the interrupted run did not restart.";
        try {
          const text = await withOffice(async (scope) => {
            const view = scope.officeView();
            const check = () => current(scope.sessionStorage());
            if (!(await check())) return;
            await reply("Restarted; continuing");
            announced = true;
            if (!(await check())) {
              refusal = "Not resumed: that conversation already finished.";
              return;
            }
            return execute(
              {
                address: view.address,
                projection: scope.workspaceProjection(),
                sessionKey,
                threadTs: thread,
                requestId,
                transcriptPin: pin,
                id,
                conversationKind: view.kind,
                userId: "",
                text: "",
              },
              check,
            );
          });
          if (resumed() && text !== undefined) await reply(text);
        } finally {
          if (announced && !resumed()) await reply(refusal);
        }
      }
      outcome = port.admit(requestId, () => offer(commit));
    }
  }
}
