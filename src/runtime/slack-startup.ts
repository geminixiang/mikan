import { bindDestination } from "./registered-notice.js";
import {
  assertSessionKeyBelongsToConversation,
  platformThreadOf,
} from "../sessions/session-key.js";
import type { ConversationRuntimeOptions, ConversationMessage, QueueOutcome } from "./types.js";

export function installSlackStartup(
  enumerate: NonNullable<ConversationRuntimeOptions["startupTranscripts"]>,
  port: NonNullable<ConversationRuntimeOptions["slackStartup"]>,
  execute: (
    message: ConversationMessage,
    current: () => Promise<boolean>,
  ) => Promise<string | undefined>,
) {
  const targetFor = bindDestination((lookup) => port.bind(lookup));
  let boot: Promise<void> | undefined;
  port.install(function ready() {
    if (arguments.length) return Promise.resolve();
    return (boot ??= scan());
  });
  async function scan() {
    const seen = new Set<string>();
    for await (const {
      address,
      sessionKey,
      requestId,
      id,
      pin,
      viewerOnly,
      current,
      resumed,
      withOffice,
    } of enumerate()) {
      assertSessionKeyBelongsToConversation(sessionKey, address.conversationId);
      if (seen.has(requestId)) continue;
      seen.add(requestId);
      const thread = platformThreadOf(sessionKey);
      const target = targetFor(Object.freeze({ address, sessionKey, thread }));
      if (!target) continue;
      let firstAdmission = false,
        used = false,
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
            if (!viewerOnly && firstAdmission) {
              await reply("Restarted; continuing");
              announced = true;
              if (!(await check())) {
                refusal = "Not resumed: that conversation already finished.";
                return;
              }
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
          if (!viewerOnly && resumed() && text !== undefined) await reply(text);
        } finally {
          if (announced && !resumed()) await reply(refusal);
        }
      }
      const notice = port.admit(requestId, () => {
        firstAdmission = true;
        return offer(commit);
      });
      outcome = notice === "accepted" && !firstAdmission ? offer(commit) : notice;
    }
  }
}
