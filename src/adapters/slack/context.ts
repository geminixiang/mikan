import type { ConversationContext, ConversationResponder } from "../../runtime/types.js";
import { createConversationMessage } from "../../runtime/conversation-input.js";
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
    slack,
    sessionPlan,
    replyMode: adapterOptions.replyMode ?? "top-level",
  });
}

export function createSlackAdapters(
  event: SlackEvent,
  slack: SlackResponderBot,
  adapterOptions: SlackAdapterOptions = {},
): ConversationContext {
  const sessionPlan = planSlackAdapterSession(event, {
    initialMessageTs: adapterOptions.initialMessageTs,
  });
  const message = createConversationMessage({
    platform: "slack",
    conversationId: event.address.conversationId,
    address: event.address,
    id: event.ts,
    sessionKey: sessionPlan.sessionKey,
    conversationKind: event.conversationKind,
    userId: event.user,
    userName: slack.getUser(event.user)?.userName,
    text: event.text,
    attachments: event.attachments,
    threadTs: event.thread_ts,
    requestId: event.requestId,
  });
  return {
    address: message.address,
    message,
    responder: createSlackResponder(event, slack, adapterOptions),
    platform: slack.getMessagingInfo(),
  };
}
