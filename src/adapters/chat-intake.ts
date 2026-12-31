import { createOfficeAddress } from "../office/index.js";
import type { EdgeFacts } from "../identity/types.js";
import type { MessagingBot, MessagingEventHandler } from "../runtime/types.js";
import { connectChatReceipt } from "./chat-receipt.js";
import type { OwnerButton } from "./owner-button.js";
import { processMessageIntake } from "./intake.js";
import { connectPublicListener } from "./public-occurrence.js";
import { MessagingIntakeTracker, MessagingQueueMap } from "./shared.js";
import type { MessageIntakeOptions, NativeChatOptions, NativeEvent } from "./types.js";

const intakePolicy = {
  telegram: { label: "Telegram", scopeFallback: "always", busyPolicy: "reject" },
  discord: { label: "Discord", scopeFallback: "top-level", busyPolicy: "queue" },
} as const;

interface ChatTransport {
  platform: keyof typeof intakePolicy;
  bot: MessagingBot;
  handler: MessagingEventHandler;
  installed(): string | null;
  post?(channel: string, text: string): Promise<unknown>;
  postInThread?(channel: string, thread: string, text: string): Promise<unknown>;
  postReply?(channel: string, parent: string, text: string): Promise<unknown>;
}

interface DirectInput extends Pick<EdgeFacts, "user" | "occurrence"> {
  channel: string;
  peer: string;
  tap?: OwnerButton & { message: string };
}

type IncomingMessage = Pick<
  MessageIntakeOptions<NativeEvent & { sessionKey: string }>,
  "eventBase" | "addressed" | "commitPublic" | "react" | "replyToParentMessage"
>;

type ChatBindings = Pick<
  NativeChatOptions<unknown>,
  "installNoticeTarget" | "connectPublic" | "installIntake"
>;

export function createChatIntake(transport: ChatTransport, options: ChatBindings) {
  const { platform, bot, handler, installed, post, postInThread } = transport;
  const { label, scopeFallback, busyPolicy } = intakePolicy[platform];
  const tracker = new MessagingIntakeTracker(label);
  const queues = new MessagingQueueMap(label);
  let stopped = false;
  let lifetime = new AbortController();
  options.installNoticeTarget?.(
    queues.noticeTarget({
      platform,
      installation: installed,
      closed: () => stopped,
      kind: bot.conversationKindOf.bind(bot),
      postReply: transport.postReply,
      post: post ?? bot.postMessage.bind(bot),
      postInThread: postInThread ?? bot.postInThread?.bind(bot),
    }),
  );
  return {
    publicReceipt: options.connectPublic
      ? connectPublicListener(platform, options.connectPublic, installed)
      : undefined,
    record: connectChatReceipt(options.installIntake, () =>
      platform === "telegram" && stopped ? null : installed(),
    ),
    direct(installation: string, input: DirectInput): EdgeFacts {
      const { channel, user, peer, occurrence, tap } = input;
      const office = createOfficeAddress(platform, channel);
      const facts = { office, installation, user, peer, kind: "direct", occurrence } as const;
      return tap
        ? { ...facts, origin: "owner_action", click: { ...tap, channel } }
        : { ...facts, origin: "own_message" };
    },
    run: tracker.run.bind(tracker),
    enqueue(input: IncomingMessage) {
      return processMessageIntake({
        ...input,
        bot,
        handler,
        magicWord: { addressed: input.addressed, scopeFallback },
        busyPolicy,
        processAttachments: async () => [],
        queueKey: input.eventBase.sessionKey,
        enqueue: (key, work) => queues.get(key).admit(work),
      });
    },
    get stopped() {
      return stopped;
    },
    get signal() {
      return lifetime.signal;
    },
    start() {
      if (platform === "telegram") stopped = false;
      lifetime.abort();
      lifetime = new AbortController();
      if (platform === "discord") stopped = false;
      return lifetime.signal;
    },
    async stop(disconnect: () => Promise<void> | void) {
      stopped = true;
      lifetime.abort();
      try {
        const pending = disconnect();
        if (pending) await pending;
      } finally {
        await tracker.close();
        await queues.close();
      }
    },
  };
}
