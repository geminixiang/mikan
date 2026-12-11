import { isUnattendedRunId } from "../events/jobs.js";
import { isContinuedRunId } from "../harness/continued-run.js";
import * as log from "../log.js";
import type { ConversationEvent, MessagingBot, RunSender, RunTrigger } from "../types.js";
import { errorMessage } from "../unknown-values.js";

function triggerOf(event: ConversationEvent): RunTrigger {
  if (isContinuedRunId(event.ts)) return event.continuedTrigger ?? "unattended";
  return isUnattendedRunId(event.ts) ? "unattended" : "person";
}

export async function resolveRunSender(
  event: ConversationEvent,
  bot: Pick<MessagingBot, "directConversationIdOf">,
): Promise<RunSender> {
  if (triggerOf(event) === "unattended") return { trigger: "unattended" };
  if (event.conversationKind === "direct") {
    return { trigger: "person", directConversationId: event.address.conversationId };
  }
  try {
    return {
      trigger: "person",
      directConversationId: await bot.directConversationIdOf?.(event.user),
    };
  } catch (error) {
    log.logWarning(
      `[${event.address.conversationId}] Could not find the sender's direct conversation`,
      errorMessage(error),
    );
    return { trigger: "person" };
  }
}
