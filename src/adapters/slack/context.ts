import { noticeFailure } from "./confirm-delivery.js";
import type { ConversationResponder } from "../../runtime/types.js";
import type { SlackEvent, SlackAdapterOptions, SlackResponderBot } from "./types.js";
import { createSlackResponseContext } from "./response-lifecycle.js";
import { planSlackAdapterSession } from "./session.js";

export function createSlackResponder(
  event: SlackEvent,
  slack: SlackResponderBot,
  adapterOptions: SlackAdapterOptions = {},
): ConversationResponder {
  const responder = createSlackResponseContext({
    event,
    slack,
    sessionPlan: planSlackAdapterSession(event, adapterOptions),
    history: adapterOptions.history,
    replyMode: adapterOptions.replyMode ?? "top-level",
  });
  return { ...responder, postNotice: (text) => responder.postNotice!(text).catch(noticeFailure) };
}
