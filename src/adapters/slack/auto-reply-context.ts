import { formatRecentScope, humanizeMentions, type SlackNameResolver } from "./jev-context.js";

import type { SlackRecentLine } from "../../office/types.js";

export const JEV_ADDRESSED_INSTRUCTIONS =
  "Given the recent Slack conversation, does the NEW message address, ask, or request the mikan AI assistant to do something (including continuing something mikan was already helping with), rather than being conversation between humans that needs no reply from mikan? A message that @-mentions a specific person other than mikan is directed at that person.";

interface BuildAutoReplyStateOptions {
  speaker?: string;
  resolveName?: SlackNameResolver;
  botUserId?: string | null;
}

export function buildAutoReplyState(
  history: readonly SlackRecentLine[],
  event: { ts: string; thread_ts?: string; user: string; text: string },
  options: BuildAutoReplyStateOptions = {},
): string {
  const resolve = options.resolveName ?? (() => undefined);
  const humanize = (text: string) => humanizeMentions(text, resolve, options.botUserId ?? null);
  const recent = history.map((line) => ({ ...line, text: humanize(line.text) }));
  const header = event.thread_ts
    ? `Slack thread reply. mikan has ${recent.some((l) => l.isMikan) ? "already replied" : "not replied"} in this thread.`
    : "Slack channel top-level message.";
  return [
    header,
    "The AI assistant is named mikan; mentions of other people appear as @Name.",
    "",
    "Recent messages (oldest first):",
    formatRecentScope(recent),
    "",
    `NEW message from ${options.speaker ?? event.user}:`,
    humanize(event.text),
  ].join("\n");
}
