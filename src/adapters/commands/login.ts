import { enrollmentCommandOf } from "../enrollment-commands.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { replySummary } from "./utils.js";

const UNAVAILABLE =
  "Personal accounts are unavailable. Ask the installation operator to verify the issuer before trying /login again.";

export class LoginCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    if (enrollmentCommandOf(context.commandText) === undefined) return false;
    if (!context.verifiedMessage) {
      await replySummary(context, "Vault", [
        "`/login` only works when you send it in the chat app itself, not through a link or a button.",
      ]);
      return true;
    }
    if (!context.directConversation || !context.owner) {
      await replySummary(context, "Vault", [
        "為了保護你的憑證，`/login` 只能在與機器人的私訊中使用。",
        "請先私訊機器人，再重新執行 `/login`。",
      ]);
      return true;
    }
    await replySummary(context, "Vault", [UNAVAILABLE]);
    return true;
  }
}
