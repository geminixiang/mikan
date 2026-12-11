import type { MessagingBot, MessagingInfo } from "../runtime/types.js";

export const PRODUCT_NAME = "mikan";

type PlatformSource = MessagingBot | MessagingInfo | string;

function resolvePlatformName(source: PlatformSource): string {
  if (typeof source === "string") return source;
  if ("getMessagingInfo" in source) return source.getMessagingInfo().name;
  return source.name;
}

function supportsHtmlFormatting(platformName: string): boolean {
  return platformName === "telegram";
}

function formatItalic(platformName: string, text: string): string {
  return supportsHtmlFormatting(platformName) ? text : `_${text}_`;
}

function formatCode(platformName: string, text: string): string {
  return supportsHtmlFormatting(platformName) ? `<code>${text}</code>` : `\`${text}\``;
}

export function formatNothingRunning(source: PlatformSource): string {
  return formatItalic(resolvePlatformName(source), "Nothing running.");
}

export function formatStopping(source: PlatformSource): string {
  return formatItalic(resolvePlatformName(source), "Stopping…");
}

export function formatStopped(source: PlatformSource): string {
  return formatItalic(resolvePlatformName(source), "Stopped.");
}

export function formatRestarting(source: PlatformSource): string {
  return formatItalic(
    resolvePlatformName(source),
    "Restarting for an update; this reply was interrupted. Please send your message again.",
  );
}

export function formatContinuingRun(source: PlatformSource): string {
  return formatItalic(resolvePlatformName(source), "Restarted for an update; continuing.");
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
  const command = formatCode(platformName, stopCommand);
  const prefix =
    options?.scope === "thread" ? "Already working in this thread." : "Already working.";
  return formatItalic(platformName, `${prefix} Send ${command} to cancel.`);
}
