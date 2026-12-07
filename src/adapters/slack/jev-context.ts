import { join } from "node:path";
import { OFFICE_LOG_FILENAME } from "../../office/index.js";
import { readOfficeLog } from "../../office/log.js";

export interface RecentLine {
  ts: string;
  speaker: string;
  text: string;
  isMikan: boolean;
}

export type SlackNameResolver = (userId: string) => string | undefined;

export function humanizeMentions(
  text: string,
  resolve: SlackNameResolver,
  botUserId: string | null,
): string {
  return text.replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, (_match, id: string) => {
    if (botUserId && id === botUserId) return "@mikan";
    const name = resolve(id);
    return name ? `@${name}` : `@${id}`;
  });
}

interface ReadRecentScopeOptions {
  limit?: number;
  humanize?: (text: string) => string;
}

export function readRecentScope(
  conversationDir: string,
  event: { ts: string; thread_ts?: string },
  options: ReadRecentScopeOptions = {},
): RecentLine[] {
  const limit = options.limit ?? 12;
  const humanize = options.humanize ?? ((text: string) => text);
  const lines: RecentLine[] = [];
  for (const entry of readOfficeLog({ logPath: join(conversationDir, OFFICE_LOG_FILENAME) })) {
    if (typeof entry.ts !== "string" || typeof entry.text !== "string") continue;
    const threadTs = typeof entry.threadTs === "string" ? entry.threadTs : undefined;
    const inScope = event.thread_ts
      ? threadTs === event.thread_ts || entry.ts === event.thread_ts
      : threadTs === undefined;
    if (!inScope || entry.ts === event.ts) continue;
    const isMikan = entry.isMessagingBot === true && entry.user === "bot";
    const speaker = isMikan
      ? "mikan"
      : String(entry.displayName ?? entry.userName ?? entry.user ?? "unknown");
    const previous = lines.at(-1);
    if (previous && previous.isMikan && isMikan && previous.ts === entry.ts) {
      previous.text += entry.text;
      continue;
    }
    lines.push({ ts: entry.ts, speaker, text: entry.text, isMikan });
  }
  for (const line of lines) line.text = humanize(line.text);
  return lines.slice(-limit);
}

export function formatRecentScope(lines: RecentLine[]): string {
  return lines.length ? lines.map((l) => `- ${l.speaker}: ${l.text}`).join("\n") : "(none)";
}
