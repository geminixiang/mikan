import { commandMatcher } from "./manifest.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { replySummary } from "./utils.js";

const matchAdmin = commandMatcher("admin", { stripMention: true });

export class AdminCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    if (!matchAdmin(context.commandText)) return false;
    await replySummary(context, "Admin", [
      "`/admin` only works when you send it in the chat app itself, in a direct conversation with mikan.",
    ]);
    return true;
  }
}
