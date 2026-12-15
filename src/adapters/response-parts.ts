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

function telegramPartEnd(text: string, end: number) {
  return text.codePointAt(end - 1)! > 0xffff || text.startsWith("\r\n", end - 1) ? end - 1 : end;
}

export function telegramNoticeParts(text: string): string[] {
  const { maxLength, formatContinuation } = responseParts.telegram;
  const parts = splitText(text, maxLength, formatContinuation, telegramPartEnd);
  const last = parts.length - 1;
  if (last > 0 && !parts[last]!.trim()) parts[last] = `(last ${parts.length})\n${parts[last]}`;
  return parts;
}

export function telegramPlainParts(text: string): string[] {
  if (text.length <= telegramPlainLimit) return [text];
  const parts: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const prefix = `(part ${parts.length + 1})\n`;
    const end = telegramPartEnd(
      text,
      Math.min(text.length, offset + telegramPlainLimit - prefix.length),
    );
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
