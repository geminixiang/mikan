import { isContinuedRunId } from "../harness/continued-run.js";
import * as log from "../log.js";
import type { ConversationEvent, MessagingBot, RunSender, RunTrigger } from "../types.js";
import { errorMessage } from "../unknown-values.js";

function triggerOf(event: ConversationEvent): RunTrigger {
  if (isContinuedRunId(event.ts)) return event.continuedTrigger ?? "other";
  return event.origin === "message" ? "message" : "other";
}

export async function resolveRunSender(
  event: ConversationEvent,
  bot: Pick<MessagingBot, "directConversationIdOf">,
): Promise<RunSender> {
  if (triggerOf(event) === "other") return { trigger: "other" };
  if (event.conversationKind === "direct") {
    return { trigger: "message", directConversationId: event.address.conversationId };
  }
  try {
    return {
      trigger: "message",
      directConversationId: await bot.directConversationIdOf?.(event.user),
    };
  } catch (error) {
    log.logWarning(
      `[${event.address.conversationId}] Could not find the sender's direct conversation`,
      errorMessage(error),
    );
    return { trigger: "message" };
  }
}
