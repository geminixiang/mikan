import { SessionViewCommandHandler } from "../../adapters/commands/session-view.js";
import { DesktopCommandHandler } from "../../adapters/commands/desktop.js";
import type { CommandContext } from "../../adapters/commands/types.js";
import type { MessagingEventHandler } from "../../runtime/types.js";
export const bearerCanary = "private-command-canary";
export const issueCanaryCommand: MessagingEventHandler["handleEvent"] = async (
  event,
  bot,
  context,
) => {
  const c: CommandContext = {
    bot,
    responder: context.responder,
    platform: event.address.platform,
    address: event.address,
    platformUserId: event.user,
    conversationId: event.address.conversationId,
    sessionKey: context.message.sessionKey,
    commandText: event.text,
    privateConversation: event.conversationKind === "direct",
    directConversation: event.conversationKind === "direct",
    verifiedMessage: true,
    messagingInfo: context.platform,
    services: {
      portalBaseUrl: "https://example.com",
      issueSessionLink: () => `https://example.com/session?token=${bearerCanary}`,
      openDesktop: async () => ({ token: bearerCanary }),
      adminTokenStore: {
        create: () => {
          throw Error("unexpected admin token");
        },
      },
    },
  };
  if (
    !(await new SessionViewCommandHandler().tryHandle(c)) &&
    !(await new DesktopCommandHandler().tryHandle(c))
  )
    throw Error("unexpected command");
};
