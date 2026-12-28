import type { SlackAutoReplyMode } from "../../settings/types.js";
import { commandMatcher } from "./manifest.js";
import type { CommandContext, CommandHandler } from "./types.js";
import { replySummary } from "./utils.js";

const matchAutoReply = commandMatcher("autoreply");

const DESCRIPTIONS: Record<SlackAutoReplyMode, string> = {
  on: "Enabled. New messages in this channel will trigger mikan without a mention.",
  jev: "Jev-assisted. Jev decides per message whether it addresses mikan.",
  off: "Disabled. New messages in this channel must address mikan explicitly.",
};

function autoReplySummary(context: CommandContext, args: string[]) {
  if (context.platform !== "slack") return "Auto-reply is currently available on Slack only.";
  if (context.privateConversation)
    return "Auto-reply only applies to shared channels. Direct messages already reply automatically.";
  if (args.length !== 1 || !Object.hasOwn(DESCRIPTIONS, args[0]?.toLowerCase() ?? ""))
    return "Usage: `/pi-auto-reply <on|off|jev>`";
  const settings = context.services.settings;
  return settings && DESCRIPTIONS[settings.autoReply()];
}

export class AutoReplyCommandHandler implements CommandHandler {
  async tryHandle(context: CommandContext): Promise<boolean> {
    const args = matchAutoReply(context.commandText);
    if (!args) return false;

    const summary = autoReplySummary(context, args);
    if (summary !== undefined) await replySummary(context, "Auto-reply", [summary]);
    return true;
  }
}
