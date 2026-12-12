import { slashForms, matchCommand } from "./manifest.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { replySummary } from "./utils.js";

export class NewCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    if (!matchCommand(context.commandText, slashForms("new"))) return false;
    await replySummary(context, "New Session", [
      "Session reset requires a verified conversation occurrence.",
    ]);
    return true;
  }
}
