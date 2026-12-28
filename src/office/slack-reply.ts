import { confirmedReply } from "./confirmed-reply.js";
import type { ChatTarget, SlackSend, Workspace } from "./types.js";
interface ReplyTarget extends ChatTarget {
  confirmed?(reply: string): void;
  installation: string;
  occurrence?: string;
  thread?: string;
  sessionKey?: string;
  check(): void;
}
const targets = new WeakMap<object, ReplyTarget>();
export function registerSlackReplyTarget<T extends object>(target: T, binding: ReplyTarget) {
  targets.set(target, binding);
  return target;
}
export function slackReplyTransport(workspace: Workspace) {
  return (lookup: (proof: object) => SlackSend | undefined) => (proof: object) => {
    const sent = lookup(proof);
    const bound = sent && targets.get(sent.target);
    if (
      !sent ||
      !bound ||
      bound.workspace.root !== workspace.root ||
      bound.workspace.stateDir !== workspace.stateDir ||
      bound.installation !== sent.installation ||
      bound.address.conversationId !== sent.channel ||
      !sent.ts ||
      (sent.thread !== bound.thread &&
        !(bound.thread === undefined && sent.thread === bound.occurrence))
    )
      throw new Error("Foreign Slack reply confirmation");
    bound.check();
    const result = confirmedReply({
      workspace,
      address: bound.address,
      identity: bound.identity,
      id: sent.ts,
      check: bound.check,
      user: "bot",
      sessionKey:
        bound.sessionKey ??
        (bound.thread
          ? bound.address.conversationId + ":" + bound.thread
          : bound.address.conversationId),
      replyTo: bound.occurrence,
      threadTs: sent.thread,
      suggestions: sent.suggestions,
    });
    return Object.freeze({
      id: result.id,
      append(text: string) {
        if (arguments.length !== 1) throw new Error("Expected confirmed reply text");
        result.append(text);
        if (text.trim()) bound.confirmed?.(result.id);
      },
    });
  };
}
