import { isEventRunId } from "../../events/index.js";
import { isJobRunId } from "../../events/jobs.js";
import type { ConversationResponder } from "../../runtime/types.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { persistentTopLevelSessionKey, responseContext } from "../shared.js";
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
  const channelId = event.address.conversationId;
  const threadTargetId = isDiscordMessageReference(event.thread_ts) ? event.thread_ts : undefined;
  const replyTargetId =
    event.parentMessageId ?? (isDiscordMessageReference(event.ts) ? event.ts : undefined);

  const sessionKey = persistentTopLevelSessionKey(event);

  function post(text: string, responseId: string | null = null): Promise<string> {
    if (threadTargetId) return bot.postInThread(channelId, threadTargetId, text);
    if (replyTargetId) return bot.postReply(channelId, replyTargetId, text);
    if (responseId !== null) return bot.postReply(channelId, responseId, text);
    return bot.postMessage(channelId, text);
  }

  return createProgressiveRenderer({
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
    responseErrorContext: (id) => ({
      ...responseContext(event, sessionKey, id),
      channelId,
      threadTs: threadTargetId,
      replyTargetId,
    }),
    post,
    update: (id, text) => bot.updateMessageRaw(channelId, id, text),
    postExtra: async (text, responseId) => post(text, responseId),
    delete: (id) => bot.deleteMessageRaw(channelId, id),
    logBotResponse: (text, id) =>
      office?.logResponse({ text, ts: id, answer: { replyTo: event.ts, sessionKey } }),
    uploadFile: (filePath, title) => bot.uploadFile(channelId, filePath, title),
    react: isDiscordMessageReference(event.ts)
      ? (emoji) => bot.addReaction(channelId, event.ts, emoji)
      : undefined,
  }).responder;
}
