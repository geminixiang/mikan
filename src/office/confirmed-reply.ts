import type { ChatTarget } from "./types.js";
import { pinOfficeChat } from "./chat-file.js";
interface ConfirmedReplyOptions extends ChatTarget {
  id: string;
  check: () => void;
  user: string;
  displayName?: string;
  replyTo?: string;
  suggestions?: readonly string[];
  sessionKey: string;
  threadTs?: string;
}
export function confirmedReply(options: ConfirmedReplyOptions) {
  const { workspace, address, identity, id, check } = options;
  const { user, displayName, replyTo, sessionKey, threadTs, suggestions } = options;
  return Object.freeze({
    id,
    append: function (text: string) {
      check();
      if (arguments.length !== 1 || typeof text !== "string")
        throw new Error("Expected reply text");
      const file = pinOfficeChat(workspace, address);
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
