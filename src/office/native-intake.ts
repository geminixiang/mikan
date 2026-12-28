import { openIntakeChat } from "./chat-file.js";
import { stageReceiptFiles } from "./receipt-files.js";
import type { Workspace, BindInstallation, NativeChatReceipt } from "./types.js";
import { confirmedReply } from "./confirmed-reply.js";
export function nativeIntake(
  platform: "discord" | "telegram",
  workspace: Workspace,
  bind: BindInstallation,
) {
  return (lookup: (actual: object) => NativeChatReceipt | undefined) => {
    const spent = new WeakSet<object>();
    return (actual: object) => {
      const receipt = lookup(actual);
      if (
        !receipt ||
        spent.has(actual) ||
        !receipt.nativeId ||
        !receipt.user ||
        (receipt.direct &&
          receipt.user !== (platform === "telegram" ? receipt.channel : receipt.peer))
      )
        return false;
      spent.add(actual);
      const address = { platform, conversationId: receipt.channel };
      const current = bind(address, receipt.installation, receipt.direct ? "direct" : "shared");
      if (!current) return false;
      const { office, file, target } = openIntakeChat(workspace, address);
      try {
        if (!current() || lookup(actual) !== receipt) return false;
        file.append(
          JSON.stringify({
            ts: receipt.ts,
            date: receipt.date,
            threadTs: receipt.direct ? undefined : receipt.thread,
            user: receipt.user,
            userName: receipt.userName,
            text: receipt.text,
            isMessagingBot: false,
            attachments: receipt.files.map((name) => ({ name })),
          }) + "\n",
        );
        const check = () => {
          if (!current() || !receipt.active()) throw new Error("Inactive native reply");
        };
        const attachments = receipt.attachments;
        if (attachments) {
          const items = Array.from(attachments.items);
          attachments.bind(stageReceiptFiles(office, items, check));
        }
        return (proof: object) => {
          check();
          const id = receipt.replyId(proof);
          if (!id) throw new Error("Missing outbound confirmation");
          return confirmedReply({
            ...target,
            id,
            check,
            user: "bot",
            replyTo: receipt.ts,
            sessionKey: receipt.sessionKey ?? receipt.channel,
            threadTs: receipt.thread,
          });
        };
      } finally {
        file.close();
      }
    };
  };
}
