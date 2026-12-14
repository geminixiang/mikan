import { DISCORD_V2_TEXT_LIMIT } from "./discord/components.js";
import { splitText } from "./shared.js";

export const discordTypingRefreshMs = 8000;
export const telegramTypingRefreshMs = 4000;
export const responseParts = {
  slack: { maxLength: 35000, formatContinuation: (n: number) => `_(continued ${n})_` },
  telegram: { maxLength: 30000, formatContinuation: (n: number) => `(continued ${n})` },
  discord: {
    maxLength: DISCORD_V2_TEXT_LIMIT - 100,
    formatContinuation: (n: number) => `*(continued ${n})*`,
  },
};
export const telegramPlainLimit = 4096;

export function telegramPlainParts(text: string): string[] {
  if (text.length <= telegramPlainLimit) return [text];
  const parts: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const prefix = `(part ${parts.length + 1})\n`;
    let end = Math.min(text.length, offset + telegramPlainLimit - prefix.length);
    if (text.codePointAt(end - 1)! > 0xffff || text.startsWith("\r\n", end - 1)) end--;
    const heading = end === text.length ? `(last ${parts.length + 1})\n` : prefix;
    parts.push(heading + text.slice(offset, end));
    offset = end;
  }
  return parts;
}

export function privateResponseParts(platform: string, text: string) {
  if (platform !== "slack" && platform !== "telegram" && platform !== "discord")
    throw Error("No private reply renderer");
  const { maxLength, formatContinuation } = responseParts[platform];
  return splitText(text, maxLength, formatContinuation);
}
