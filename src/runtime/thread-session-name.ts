import type { ThreadRootMessage } from "./types.js";
const THREAD_SESSION_NAME_MAX_CHARS = 80;

export function buildThreadSessionName(message: ThreadRootMessage | null): string | undefined {
  const firstLine = message?.text
    ?.split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return undefined;
  const chars = Array.from(firstLine);
  const title =
    chars.length > THREAD_SESSION_NAME_MAX_CHARS
      ? `${chars.slice(0, THREAD_SESSION_NAME_MAX_CHARS).join("")}…`
      : firstLine;
  const userLabel = message?.userName || message?.user || "unknown";
  return `[${userLabel}]: ${title}`;
}
