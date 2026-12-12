import { pinOfficeChat } from "./chat-file.js";
import type { Workspace, OfficeAddress } from "./types.js";

import { confirmedReply } from "./confirmed-reply.js";
interface NativeChatReceipt {
  replyId(proof: object): string | undefined;
  active(): boolean;
  sessionKey?: string;
  installation: string;
  nativeId: string;
  channel: string;
  direct: boolean;
  peer?: string;
  user: string;
  userName?: string;
  text: string;
  date: string;
  ts: string;
  thread?: string;
  files: readonly string[];
}
export function nativeIntake(
  platform: "discord" | "telegram",
  workspace: Workspace,
  bind: (
    address: OfficeAddress,
    installation: string,
    kind: "direct" | "shared",
  ) => (() => boolean) | undefined,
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
      workspace.office(address).ensure();
      const file = pinOfficeChat(workspace.root, address);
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
        const identity = file.identity;
        const check = () => {
          if (!current() || !receipt.active()) throw new Error("Inactive native reply");
        };
        return (proof: object) => {
          check();
          const id = receipt.replyId(proof);
          if (!id) throw new Error("Missing outbound confirmation");
          return confirmedReply({
            workspace,
            address,
            identity,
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
