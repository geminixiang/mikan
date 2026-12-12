import type { ConversationResponder } from "../../runtime/types.js";
import type { SlackEvent, SlackAdapterOptions, SlackResponderBot } from "./types.js";
import { createSlackResponseContext } from "./response-lifecycle.js";
import { planSlackAdapterSession } from "./session.js";

export function createSlackResponder(
  event: SlackEvent,
  slack: SlackResponderBot,
  adapterOptions: SlackAdapterOptions = {},
): ConversationResponder {
  const sessionPlan = planSlackAdapterSession(event, {
    initialMessageTs: adapterOptions.initialMessageTs,
  });
  return createSlackResponseContext({
    event,
    history: adapterOptions.history,
    slack,
    sessionPlan,
    replyMode: adapterOptions.replyMode ?? "top-level",
  });
}
