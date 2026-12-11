import type { ConversationKind, PlatformName, PublishedAttachment } from "../office/types.js";
import type { ConversationResponder, MessagingBot } from "./types.js";
export interface PublicInput {
  conversation: string;
  thread?: string;
  occurrence: string;
  nativeId?: string;
  actor: string;
  actorName?: string;
  text: string;
  kind: ConversationKind;
  type: string;
  materialize(): Promise<readonly PublishedAttachment[]>;
  responder: ConversationResponder;
  bot: MessagingBot;
}

import { createOfficeAddress } from "../office/index.js";
import { resolveChatSessionKey } from "../sessions/session-key.js";
import type { RunSessionOptions } from "./types.js";

export type PublicLookup<H> = (
  actual: H,
) => Readonly<PublicInput & { platform: PlatformName; installation: string }> | undefined;
export type MountPublicRun = (
  connect: <H>(
    lookup: PublicLookup<H>,
    claim: (key: string) => boolean,
  ) => (actual: H) => () => Promise<void>,
) => void;
export function bindPublicRun<H>(
  lookup: PublicLookup<H>,
  dispatch: (turn: RunSessionOptions) => Promise<void>,
  claim: (key: string) => boolean,
) {
  return (actual: H) => {
    const facts = lookup(actual);
    let used = false;
    return async function commit() {
      if (arguments.length || used || !facts) return;
      used = true;
      const {
        platform,
        conversation,
        thread,
        kind,
        occurrence,
        actor,
        actorName,
        text,
        bot,
        responder,
        type,
      } = facts;
      const deliveryId = JSON.stringify([
        platform,
        facts.installation,
        conversation,
        facts.nativeId ?? occurrence,
      ]);
      const address = createOfficeAddress(platform, conversation);
      const sessionKey = resolveChatSessionKey({
        conversationId: conversation,
        conversationKind: kind,
        messageId: occurrence,
        threadTs: thread,
        persistentTopLevel: type === "session_view" || platform !== "telegram",
        scopeDirectThreads: type === "session_view" || platform === "slack",
      });
      const requestId =
        platform === "slack" && !facts.nativeId
          ? `slack:${conversation}:${occurrence}`
          : deliveryId;
      if (!claim(deliveryId)) return;
      const attachments = (await facts.materialize()).map(({ name, workspaceFile }) => ({
        name,
        workspaceFile,
      }));
      const event = {
        type,
        address,
        sessionKey,
        requestId,
        conversationKind: kind,
        ts: occurrence,
        thread_ts: thread,
        user: actor,
        text,
        attachments,
      };
      const message = {
        id: occurrence,
        address,
        sessionKey,
        requestId,
        conversationKind: kind,
        threadTs: thread,
        userId: actor,
        userName: actorName,
        text,
        attachments,
      };
      await dispatch({
        event,
        bot,
        context: {
          address,
          message,
          responder,
          platform:
            type === "session_view"
              ? { ...bot.getMessagingInfo(), diagnostics: { showUsageSummary: false } }
              : bot.getMessagingInfo(),
        },
      });
    };
  };
}
