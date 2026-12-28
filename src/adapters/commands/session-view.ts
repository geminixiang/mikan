import { commandMatcher } from "./manifest.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { portalNotConfiguredLines, replySummaryPrivately } from "./utils.js";

const matchSession = commandMatcher("session");

export class SessionViewCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    if (!matchSession(context.commandText)) return false;

    await replySummaryPrivately(context, "Session", sessionSummary(context));
    return true;
  }
}

function sessionSummary(context: CommandContext) {
  if (!context.privateConversation && !context.bot.postPrivate)
    return ["為了保護對話內容，`/session` 目前只能在與機器人的私訊 / DM 中使用。"];
  if (!context.services.portalBaseUrl) return portalNotConfiguredLines("Session viewer");
  const url = context.services.issueSessionLink?.();
  return url
    ? [url, "Expires: 24 hours"]
    : ["目前還沒有可查看的 session。", "先和機器人對話一次，建立 session 後再試。"];
}
