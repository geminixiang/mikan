import type { ChatPostMessageResponse, WebAPICallResult } from "@slack/web-api";

export function confirmedPost(
  sent: ChatPostMessageResponse,
  channel: string,
): sent is ChatPostMessageResponse & { channel: string; ts: string } {
  return Boolean(sent.ok && sent.channel === channel && sent.ts);
}

export function confirmedThreadPost(
  sent: ChatPostMessageResponse,
  channel: string,
  thread: string | null,
): sent is ChatPostMessageResponse & { channel: string; ts: string } {
  return confirmedPost(sent, channel) && (sent.message?.thread_ts ?? null) === thread;
}

export function confirmedStreamMessage(result: WebAPICallResult, channel: string) {
  return result.ok &&
    "channel" in result &&
    result.channel === channel &&
    "ts" in result &&
    typeof result.ts === "string"
    ? result.ts
    : undefined;
}
