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
export function privateResponseParts(platform: string, text: string) {
  if (platform !== "slack" && platform !== "telegram" && platform !== "discord")
    throw Error("No private reply renderer");
  const { maxLength, formatContinuation } = responseParts[platform];
  return splitText(text, maxLength, formatContinuation);
}
