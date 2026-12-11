import { isUnattendedRunId } from "../events/jobs.js";
import * as log from "../log.js";
import type { ConversationEvent, MessagingBot } from "../types.js";
import { errorMessage } from "../unknown-values.js";

export async function senderDirectConversationId(
  event: ConversationEvent,
  bot: Pick<MessagingBot, "directConversationIdOf">,
): Promise<string | undefined> {
  if (isUnattendedRunId(event.ts)) return undefined;
  if (event.conversationKind === "direct") return event.address.conversationId;
  if (!bot.directConversationIdOf) return undefined;
  try {
    return await bot.directConversationIdOf(event.user);
  } catch (error) {
    log.logWarning(
      `[${event.address.conversationId}] Could not find the sender's direct conversation`,
      errorMessage(error),
    );
    return undefined;
  }
}
