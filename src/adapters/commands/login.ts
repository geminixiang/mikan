import { enrollmentCommandOf } from "../enrollment-commands.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { replySummary } from "./utils.js";

export class LoginCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    if (enrollmentCommandOf(context.commandText) === undefined) return false;
    await replySummary(context, "Vault", loginSummary(context));
    return true;
  }
}

function loginSummary(context: CommandContext) {
  if (!context.verifiedMessage)
    return [
      "`/login` only works when you send it in the chat app itself, not through a link or a button.",
    ];
  if (!context.directConversation || !context.owner)
    return [
      "為了保護你的憑證，`/login` 只能在與機器人的私訊中使用。",
      "請先私訊機器人，再重新執行 `/login`。",
    ];
  return ["Personal accounts are not enabled here."];
}
