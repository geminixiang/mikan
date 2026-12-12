import { confirmedReply } from "./confirmed-reply.js";
import type { Workspace, OfficeAddress } from "./types.js";
interface ReplyTarget {
  workspace: Workspace;
  address: OfficeAddress;
  identity: string;
  installation: string;
  occurrence?: string;
  thread?: string;
  sessionKey?: string;
  check(): void;
}
interface SlackSend {
  target: object;
  installation: string;
  channel: string;
  ts: string;
  thread?: string;
  suggestions?: readonly string[];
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
    return confirmedReply({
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
  };
}
