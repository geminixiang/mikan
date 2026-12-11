import type { ConnectNotices, MessagingBot } from "../runtime/types.js";
export function observeNotices(bots: Record<string, MessagingBot>): ConnectNotices {
  return (lookup) => (actual) => {
    const route = lookup(actual);
    return async (notice) => {
      if (!route) return "closed";
      const bot = bots[route.address.platform];
      if (!bot) return "closed";
      const conversationKind = bot.conversationKindOf?.(route.address.conversationId) ?? "shared";
      return bot.enqueueEvent({
        address: route.address,
        type: notice.kind === "scheduled" || conversationKind === "shared" ? "mention" : "dm",
        conversationKind,
        user: notice.kind === "scheduled" ? "EVENT" : "JOB",
        ts: route.occurrence,
        thread_ts: route.thread,
        sessionKey: route.sessionKey,
        text: notice.text,
      })
        ? "accepted"
        : "full";
    };
  };
}
