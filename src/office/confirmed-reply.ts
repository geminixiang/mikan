import { pinOfficeChat } from "./chat-file.js";
import type { Workspace, OfficeAddress } from "./types.js";
interface ConfirmedReplyOptions {
  workspace: Workspace;
  address: OfficeAddress;
  identity: string;
  id: string;
  check: () => void;
  user: string;
  displayName?: string;
  replyTo?: string;
  suggestions?: readonly string[];
  sessionKey: string;
  threadTs?: string;
}
export function confirmedReply({
  workspace,
  address,
  identity,
  id,
  check,
  user,
  displayName,
  replyTo,
  sessionKey,
  threadTs,
  suggestions,
}: ConfirmedReplyOptions) {
  return Object.freeze({
    id,
    append: function (text: string) {
      check();
      if (arguments.length !== 1 || typeof text !== "string")
        throw new Error("Expected reply text");
      const file = pinOfficeChat(workspace.root, address);
      try {
        if (file.identity !== identity) throw new Error("Office chat changed");
        file.append(
          JSON.stringify({
            date: new Date().toISOString(),
            ts: id,
            user,
            displayName,
            threadTs,
            text,
            isMessagingBot: true,
            replyTo,
            suggestions,
            sessionKey,
          }) + "\n",
        );
      } finally {
        file.close();
      }
    },
  });
}
