import {
  assertSessionConversationId,
  conversationIdOf,
  makeThreadSessionKey,
  threadSuffixOf,
} from "../../sessions/session-key.js";
import type { ConversationKind } from "../../office/types.js";
import type {
  SlackEvent,
  SlackAdapterOptions,
  SlackAdapterSessionPlan,
  SlackEventAnchorRunPlan,
  SlackSessionRef,
} from "./types.js";

type SlackSessionEventLike = Pick<SlackEvent, "address" | "ts" | "thread_ts" | "sessionKey">;

export function formatSlackSessionKey(ref: SlackSessionRef): string {
  return ref.kind === "channel" ? ref.channelId : makeThreadSessionKey(ref.channelId, ref.threadTs);
}

export function parseSlackSessionKey(sessionKey: string): SlackSessionRef {
  const threadTs = threadSuffixOf(sessionKey);
  if (threadTs === null) {
    return { kind: "channel", channelId: sessionKey };
  }
  return { kind: "thread", channelId: conversationIdOf(sessionKey), threadTs };
}

export const SLACK_ACTION_TS_PREFIX = "action:";

export function slackConversationKind(channelId: string): ConversationKind {
  return channelId.startsWith("D") ? "direct" : "shared";
}

export function resolveSlackSessionKey(channelId: string, threadTs?: string): string {
  return threadTs
    ? makeThreadSessionKey(channelId, threadTs)
    : assertSessionConversationId(channelId);
}

export function isSlackMessageTs(ts: unknown): ts is string {
  return typeof ts === "string" && /^\d+\.\d+$/.test(ts);
}

export function resolveSlackResponseRootTs(
  event: Pick<SlackSessionEventLike, "ts" | "thread_ts">,
): string | undefined {
  return event.thread_ts ?? (isSlackMessageTs(event.ts) ? event.ts : undefined);
}

export function planSlackAdapterSession(
  event: SlackSessionEventLike,
  { initialMessageTs }: Pick<SlackAdapterOptions, "initialMessageTs"> = {},
): SlackAdapterSessionPlan {
  const sessionKey =
    event.sessionKey ?? resolveSlackSessionKey(event.address.conversationId, event.thread_ts);

  return {
    sessionKey,
    rootTs: initialMessageTs ?? resolveSlackResponseRootTs(event),
    initialMessageTs,
    isThreaded: !!event.thread_ts,
  };
}

export function planSlackEventAnchorRun<T extends SlackSessionEventLike>(
  event: T,
  anchorTs?: string,
): SlackEventAnchorRunPlan<T & { sessionKey?: string }> {
  if (!anchorTs || event.thread_ts) return { event };
  const sessionKey = resolveSlackSessionKey(event.address.conversationId, anchorTs);
  return { event: { ...event, sessionKey }, initialMessageTs: anchorTs };
}
