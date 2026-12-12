import { commandForms, matchCommand } from "./manifest.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { portalNotConfiguredLines, replySummaryPrivately } from "./utils.js";

const SESSION_VIEW_COMMANDS = commandForms("session");

export class SessionViewCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    if (!matchCommand(context.commandText, SESSION_VIEW_COMMANDS)) return false;

    if (!context.privateConversation && !context.bot.postPrivate) {
      await replySummaryPrivately(context, "Session", [
        "為了保護對話內容，`/session` 目前只能在與機器人的私訊 / DM 中使用。",
      ]);
      return true;
    }

    if (!context.services.portalBaseUrl) {
      await replySummaryPrivately(context, "Session", portalNotConfiguredLines("Session viewer"));
      return true;
    }

    const url = context.services.issueSessionLink?.();
    if (!url) {
      await replySummaryPrivately(context, "Session", [
        "目前還沒有可查看的 session。",
        "先和機器人對話一次，建立 session 後再試。",
      ]);
      return true;
    }

    await replySummaryPrivately(context, "Session", [url, "Expires: 24 hours"]);
    return true;
  }
}
