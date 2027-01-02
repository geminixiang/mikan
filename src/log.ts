import type { Usage } from "@earendil-works/pi-ai";
import chalk from "chalk";

function timestamp(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `[${hh}:${mm}:${ss}]`;
}

function formatContext(ctx: LogContext): string {
  const session = ctx.sessionId ? `:${ctx.sessionId}` : "";
  if (ctx.conversationId.startsWith("D")) {
    return `[DM:${ctx.userName || ctx.conversationId}${session}]`;
  }
  const conversation = ctx.conversationName || ctx.conversationId;
  const user = ctx.userName || "unknown";
  return `[${conversation.startsWith("#") ? conversation : `#${conversation}`}:${user}${session}]`;
}

function logConversationActivity(ctx: LogContext, message: string): void {
  console.log(chalk.yellow(`${timestamp()} ${formatContext(ctx)} ${message}`));
}

export function logToolStart(ctx: LogContext, toolName: string): void {
  logConversationActivity(ctx, `↳ ${toolName}`);
}

export function logToolSuccess(ctx: LogContext, toolName: string, durationMs: number): void {
  const duration = (durationMs / 1000).toFixed(1);
  logConversationActivity(ctx, `✓ ${toolName} (${duration}s)`);
}

export function logToolError(ctx: LogContext, toolName: string, durationMs: number): void {
  const duration = (durationMs / 1000).toFixed(1);
  logConversationActivity(ctx, `✗ ${toolName} (${duration}s)`);
}

export function logAgentRunStart(
  ctx: LogContext,
  provider: string,
  model: string,
  modelName?: string,
): void {
  const displayName = modelName && modelName !== model ? ` (${modelName})` : "";
  console.log(
    chalk.blue(
      `${timestamp()} ${formatContext(ctx)} ▶ Agent run: ${provider}/${model}${displayName}`,
    ),
  );
}

export function logResponseStart(ctx: LogContext): void {
  logConversationActivity(ctx, "→ Streaming response...");
}

export function logThinking(ctx: LogContext, length: number): void {
  logConversationActivity(ctx, `💭 Thinking (${length} chars)`);
}

export function logResponse(ctx: LogContext, length: number): void {
  logConversationActivity(ctx, `💬 Response (${length} chars)`);
}

export function logInfo(message: string): void {
  console.log(chalk.blue(`${timestamp()} [system] ${message}`));
}

export function logWarning(message: string, details?: string): void {
  console.log(chalk.yellow(`${timestamp()} [system] ⚠ ${message}`));
  if (details) {
    const indented = details
      .split("\n")
      .map((line) => `           ${line}`)
      .join("\n");
    console.log(chalk.dim(indented));
  }
}

function formatTokenCount(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

type UsageSummary = Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite"> & {
  cost: Usage["cost"];
};

export function logUsageSummary(
  ctx: LogContext,
  usage: UsageSummary,
  contextTokens?: number,
  contextWindow?: number,
): string {
  const lines = ["_Usage Summary_"];
  const cacheHitBase = usage.input + usage.cacheRead + usage.cacheWrite;
  const cacheHitPct =
    cacheHitBase > 0 ? ((usage.cacheRead / cacheHitBase) * 100).toFixed(1) : "0.0";
  lines.push(
    `Input: ${usage.input.toLocaleString()} tokens · ${usage.cacheRead.toLocaleString()} cached · CH ${cacheHitPct}%`,
  );
  lines.push(`Output: ${usage.output.toLocaleString()} tokens`);
  if (contextTokens && contextWindow) {
    const contextPercent = ((contextTokens / contextWindow) * 100).toFixed(1);
    lines.push(
      `Context: ${formatTokenCount(contextTokens)} / ${formatTokenCount(contextWindow)} (${contextPercent}%)`,
    );
  }
  const costParts: string[] = [
    `\$${usage.cost.input.toFixed(4)} in`,
    `\$${usage.cost.cacheRead.toFixed(4)} cache read`,
    ...(usage.cost.cacheWrite ? [`\$${usage.cost.cacheWrite.toFixed(4)} cache write`] : []),
    `\$${usage.cost.output.toFixed(4)} out`,
  ];
  lines.push(`Cost: *\$${usage.cost.total.toFixed(4)}* · Catalog: ${costParts.join(" + ")}`);

  logConversationActivity(ctx, "💰 Usage");
  const cached = usage.cacheRead > 0 ? ` (+${usage.cacheRead.toLocaleString()} cached)` : "";
  console.log(
    chalk.dim(
      `           in ${usage.input.toLocaleString()}${cached} → out ${usage.output.toLocaleString()} = $${usage.cost.total.toFixed(4)}`,
    ),
  );

  return lines.join("\n");
}

export function logStartup(workingDir: string, sandbox: string): void {
  console.log("Starting mikan...");
  console.log(`  Working directory: ${workingDir}`);
  console.log(`  Sandbox: ${sandbox}`);
}

export function logConnected(platform: string): void {
  console.log(`⚡️ Mikan connected to ${platform} and listening!`);
  console.log("");
}

export function logBackfillStart(channelCount: number): void {
  logInfo(`Backfilling ${channelCount} channels...`);
}

export function logBackfillChannel(channelName: string, messageCount: number): void {
  logInfo(`  #${channelName}: ${messageCount} messages`);
}

export function logBackfillComplete(totalMessages: number, durationMs: number): void {
  const duration = (durationMs / 1000).toFixed(1);
  logInfo(`Backfill complete: ${totalMessages} messages in ${duration}s`);
}

export interface LogContext {
  conversationId: string;
  userName?: string;
  conversationName?: string;
  sessionId?: string;
}
