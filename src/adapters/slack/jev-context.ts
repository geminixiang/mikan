import type { SlackRecentLine } from "../../office/types.js";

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

export function formatRecentScope(lines: SlackRecentLine[]): string {
  return lines.length ? lines.map((l) => `- ${l.speaker}: ${l.text}`).join("\n") : "(none)";
}
