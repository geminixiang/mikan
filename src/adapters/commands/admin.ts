import { slashForms, matchCommand } from "./manifest.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { replySummary } from "./utils.js";

const ADMIN_COMMANDS = slashForms("admin");

export class AdminCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    if (!matchCommand(context.commandText, ADMIN_COMMANDS, { stripMention: true })) return false;
    await replySummary(context, "Admin", [
      "`/admin` only works when you send it in the chat app itself, in a direct conversation with mikan.",
    ]);
    return true;
  }
}
