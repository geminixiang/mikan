import { isEventRunId } from "../../events/index.js";
import { isJobRunId } from "../../events/jobs.js";
import type { ConversationResponder } from "../../runtime/types.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { persistentTopLevelSessionKey } from "../shared.js";
import { responseParts, discordTypingRefreshMs } from "../response-parts.js";
import { formatDiscordMarkdown } from "./format.js";
import type { DiscordEvent, DiscordResponseBot, DiscordReceiptOffice } from "./types.js";

function isDiscordMessageReference(id: string | undefined): id is string {
  return typeof id === "string" && id !== "" && !isEventRunId(id) && !isJobRunId(id);
}

export function createDiscordResponder(
  event: DiscordEvent,
  bot: DiscordResponseBot,
  office: DiscordReceiptOffice | undefined,
): ConversationResponder {
  const conversationId = event.address.conversationId;
  const channelId = conversationId;
  const threadTargetId = isDiscordMessageReference(event.thread_ts) ? event.thread_ts : undefined;
  const replyTargetId =
    event.parentMessageId ?? (isDiscordMessageReference(event.ts) ? event.ts : undefined);

  const sessionKey = persistentTopLevelSessionKey(event);

  function postFirst(text: string): Promise<string> {
    if (threadTargetId) return bot.postInThread(channelId, threadTargetId, text);
    if (replyTargetId) return bot.postReply(channelId, replyTargetId, text);
    return bot.postMessage(channelId, text);
  }

  const { responder } = createProgressiveRenderer({
    label: "Discord",
    ...responseParts.discord,
    errorPrefix: "*Error:* ",
    workingIndicator: " ...",
    showsPartialAnswer: true,
    typing: {
      send: () => bot.sendTyping(channelId),
      intervalMs: discordTypingRefreshMs,
      stopOnSend: true,
    },
    prepareSource: (text) => formatDiscordMarkdown(text),
    responseErrorContext: (responseId) => ({
      platform: "discord",
      conversationId,
      channelId,
      messageId: event.ts,
      sessionKey,
      responseMessageId: responseId,
      threadTs: threadTargetId,
      replyTargetId,
      conversationKind: event.conversationKind,
    }),
    post: postFirst,
    update: (id, text) => bot.updateMessageRaw(channelId, id, text),
    postExtra: async (text, responseId) => {
      if (threadTargetId) return bot.postInThread(channelId, threadTargetId, text);
      if (replyTargetId) return bot.postReply(channelId, replyTargetId, text);
      if (responseId !== null) return bot.postReply(channelId, responseId, text);
      return bot.postMessage(channelId, text);
    },
    delete: (id) => bot.deleteMessageRaw(channelId, id),
    logBotResponse: (text, id) =>
      office?.logResponse({ text, ts: id, answer: { replyTo: event.ts, sessionKey } }),
    uploadFile: (filePath, title) => bot.uploadFile(channelId, filePath, title),
    react: isDiscordMessageReference(event.ts)
      ? (emoji) => bot.addReaction(channelId, event.ts, emoji)
      : undefined,
  });

  return responder;
}
