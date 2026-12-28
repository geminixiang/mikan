import { AdminCommandHandler } from "./admin.js";
import { AutoReplyCommandHandler } from "./auto-reply.js";
import { CompactCommandHandler } from "./compact.js";
import { DesktopCommandHandler } from "./desktop.js";
import { LoginCommandHandler } from "./login.js";
import { HANDLER_NAMES, type HandlerName } from "./manifest.js";
import { ModelCommandHandler } from "./model.js";
import { SessionViewCommandHandler } from "./session-view.js";
import type { CommandContext, CommandHandler, ModelRegistry } from "./types.js";

type HandlerConstructor = new (modelRegistry: ModelRegistry) => CommandHandler;
const constructors: Record<HandlerName, HandlerConstructor> = {
  admin: AdminCommandHandler,
  autoreply: AutoReplyCommandHandler,
  login: LoginCommandHandler,
  session: SessionViewCommandHandler,
  desktop: DesktopCommandHandler,
  model: ModelCommandHandler,
  compact: CompactCommandHandler,
};

export function defaultCommandHandlers(modelRegistry: ModelRegistry): CommandHandler[] {
  return HANDLER_NAMES.map((name) => new constructors[name](modelRegistry));
}

export async function dispatchCommand(
  handlers: readonly CommandHandler[],
  context: CommandContext,
): Promise<boolean> {
  for (const handler of handlers) {
    if (await handler.tryHandle(context)) return true;
  }
  return false;
}
