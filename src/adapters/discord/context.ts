import { NoticeRefused } from "../types.js";
import { RateLimitError } from "discord.js";
import { isEventRunId } from "../../events/index.js";
import { isJobRunId } from "../../events/jobs.js";
import type { ConversationResponder } from "../../runtime/types.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { persistentTopLevelSessionKey, responseContext } from "../shared.js";
import { responseParts, discordTypingRefreshMs } from "../response-parts.js";
import { formatDiscordMarkdown } from "./format.js";
import type { DiscordEvent, DiscordResponseBot, DiscordReceiptOffice } from "./types.js";

export class DiscordLookupFailed extends Error {}

function rejectedWrite(error: unknown) {
  return error instanceof DiscordLookupFailed || error instanceof RateLimitError;
}

export function discordNoticeFailure(error: unknown): never {
  if (rejectedWrite(error)) throw new NoticeRefused("Discord notice not sent");
  throw error;
}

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
  const destination = threadTargetId ?? channelId;
  const remove = (id: string | number) => bot.deleteMessageRaw(destination, String(id));
  const replyTargetId =
    event.parentMessageId ?? (isDiscordMessageReference(event.ts) ? event.ts : undefined);

  const sessionKey = persistentTopLevelSessionKey(event);

  function post(text: string, responseId: string | null = null): Promise<string> {
    if (threadTargetId) return bot.postInThread(channelId, threadTargetId, text);
    if (replyTargetId) return bot.postReply(channelId, replyTargetId, text);
    if (responseId !== null) return bot.postReply(channelId, responseId, text);
    return bot.postMessage(channelId, text);
  }

  const { responder } = createProgressiveRenderer({
    label: "Discord",
    isRejectedWrite: rejectedWrite,
    ...responseParts.discord,
    errorPrefix: "*Error:* ",
    workingIndicator: " ...",
    showsPartialAnswer: true,
    typing: {
      send: () => bot.sendTyping(destination),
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
    update: (id, text) => bot.updateMessageRaw(destination, id, text),
    postExtra: async (text, responseId) => post(text, responseId),
    delete: remove,
    deleteExtra: remove,
    logBotResponse: (text, id) =>
      office?.logResponse({ text, ts: id, answer: { replyTo: event.ts, sessionKey } }),
    uploadFile: (filePath, title) => bot.uploadFile(destination, filePath, title),
    react: isDiscordMessageReference(event.ts)
      ? (emoji) => bot.addReaction(destination, event.ts, emoji)
      : undefined,
  });
  return {
    ...responder,
    postNotice: (text) => responder.postNotice!(text).catch(discordNoticeFailure),
  };
}
