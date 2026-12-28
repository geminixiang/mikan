import type { ConversationKind } from "../../office/types.js";
import type { CommandContext } from "./types.js";

async function replyDiagnosticWithContext(
  { responder }: CommandContext,
  text: string,
  options?: DiagnosticOptions,
): Promise<void> {
  await responder.setTyping(false);
  await responder.setWorking(false);
  await responder.respondDiagnostic(text, options);
}

type DiagnosticOptions = Parameters<CommandContext["responder"]["respondDiagnostic"]>[1];

export async function replyPrivatelyWithContext(
  context: CommandContext,
  text: string,
  options?: DiagnosticOptions,
): Promise<void> {
  const { bot, conversationId, platformUserId } = context;
  if (!context.privateConversation && bot.postPrivateDiagnostic) {
    await bot.postPrivateDiagnostic(conversationId, platformUserId, text, options);
  } else if (!context.privateConversation && bot.postPrivate) {
    await bot.postPrivate(conversationId, platformUserId, text);
  } else {
    await replyDiagnosticWithContext(context, text, options);
  }
}

export function portalNotConfiguredLines(feature: string): string[] {
  return [
    `${feature} is not configured.`,
    "Set `MIKAN_LINK_URL` or `MIKAN_LINK_PORT` on the server.",
  ];
}

function summaryReply(send: typeof replyDiagnosticWithContext) {
  return async (context: CommandContext, title: string, lines: string[]) => {
    await send(context, formatCommandSummary(title, lines), { style: "muted" });
  };
}

export const replySummary = summaryReply(replyDiagnosticWithContext);
export const replySummaryPrivately = summaryReply(replyPrivatelyWithContext);

export function formatCommandSummary(title: string, lines: string[]): string {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  const compactLines =
    nonEmpty.length <= 2 ? nonEmpty : [nonEmpty[0], nonEmpty.slice(1).join(" · ")];
  return [`_${title}_`, ...compactLines].join("\n");
}

export function isPrivateConversation(event: {
  conversationKind: ConversationKind;
  type: string;
}): boolean {
  return (
    event.conversationKind === "direct" || event.type === "dm" || event.type === "private_command"
  );
}
