import type { MessagingBot, MessagingInfo } from "../runtime/types.js";

export const PRODUCT_NAME = "mikan";

type PlatformSource = MessagingBot | MessagingInfo | string;

function resolvePlatformName(source: PlatformSource): string {
  if (typeof source === "string") return source;
  if ("getMessagingInfo" in source) return source.getMessagingInfo().name;
  return source.name;
}

function formatItalic(source: PlatformSource, text: string): string {
  return resolvePlatformName(source) === "telegram" ? text : `_${text}_`;
}

export function formatNothingRunning(source: PlatformSource): string {
  return formatItalic(source, "Nothing running.");
}

export function formatStopping(source: PlatformSource): string {
  return formatItalic(source, "Stopping…");
}

export function formatStopped(source: PlatformSource): string {
  return formatItalic(source, "Stopped.");
}

export function formatRestarting(source: PlatformSource): string {
  return formatItalic(
    source,
    "Restarting for an update; this reply was interrupted. Please send your message again.",
  );
}

interface FormatAlreadyWorkingOptions {
  scope?: "thread";
}

export function formatAlreadyWorking(
  source: PlatformSource,
  stopCommand: string,
  options?: FormatAlreadyWorkingOptions,
): string {
  const platformName = resolvePlatformName(source);
  const command =
    platformName === "telegram" ? `<code>${stopCommand}</code>` : `\`${stopCommand}\``;
  const prefix =
    options?.scope === "thread" ? "Already working in this thread." : "Already working.";
  return formatItalic(platformName, `${prefix} Send ${command} to cancel.`);
}
