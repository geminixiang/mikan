import { commandMatcher } from "./manifest.js";
import type { CommandContext, CommandHandler, DesktopResult } from "./types.js";
import { portalNotConfiguredLines, replySummaryPrivately } from "./utils.js";

const matchDesktop = commandMatcher("desktop");
const TITLE = "Desktop";

export class DesktopCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    if (!matchDesktop(context.commandText)) return false;

    const { privateConversation, bot } = context;
    let lines: string[];
    if (!privateConversation && !bot.postPrivate && !bot.postPrivateDiagnostic) {
      lines = [
        "A desktop link gives full use of this conversation's sandbox, so it is sent only privately. Ask for it in a direct message with the bot.",
      ];
    } else {
      const { openDesktop, portalBaseUrl } = context.services;
      if (!openDesktop) lines = ["The desktop is not configured on the server."];
      else if (!portalBaseUrl) lines = portalNotConfiguredLines(TITLE);
      else lines = desktopSummary(await openDesktop(), portalBaseUrl);
    }
    await replySummaryPrivately(context, TITLE, lines);
    return true;
  }
}

function desktopSummary(started: DesktopResult, portalBaseUrl: string) {
  if (started === "outdated-image")
    return [
      "This conversation's sandbox is still running an older sandbox image without the desktop.",
      "It moves to the current image once it has been idle and stops; ask again after that.",
    ];
  if (started === "stopped")
    return [
      "This conversation's sandbox could not start. Try again, or ask the operator to check it.",
    ];
  return [`${portalBaseUrl}/desktop?token=${started.token}`, "Expires: 24 hours"];
}
