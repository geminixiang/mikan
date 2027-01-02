import { GrammyError } from "grammy";
import type { InlineKeyboardMarkup } from "grammy/types";
import { isJobRunId } from "../../events/jobs.js";
import type { ConversationResponder } from "../../runtime/types.js";
import { deriveSessionKey } from "../../sessions/session-key.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { responseContext } from "../shared.js";
import { suggestedReplyKeyboard, TELEGRAM_TAP_TS_PREFIX } from "./suggested-replies.js";
import type { TelegramEvent, TelegramResponseBot } from "./types.js";

import { responseParts, telegramTypingRefreshMs } from "../response-parts.js";

import { NoticeRefused, type ConfirmChatReply, type ProgressiveMessageWriter } from "../types.js";
export function telegramIsRateLimited(error: unknown) {
  return error instanceof GrammyError && error.ok === false && error.error_code === 429;
}

export function telegramNoticeFailure(error: unknown): never {
  if (telegramIsRateLimited(error)) throw new NoticeRefused("Telegram refused the notice");
  throw error;
}

export function createTelegramResponder(
  event: TelegramEvent,
  bot: TelegramResponseBot,
  confirm?: ConfirmChatReply,
  topic?: number,
): ConversationResponder {
  const conversationId = event.address.conversationId;
  const chatId = parseInt(conversationId);
  const replyToId = event.thread_ts ? parseInt(event.thread_ts) : null;
  const topicArgs: [number?] = topic === undefined ? [] : [topic];
  const remove = (id: string | number) => bot.deleteMessageRaw(chatId, Number(id));

  const sessionKey = deriveSessionKey(event);
  let confirmed: ReturnType<ConfirmChatReply> | undefined;
  function writer(...markup: [keyboard?: InlineKeyboardMarkup]): ProgressiveMessageWriter {
    function post(text: string) {
      if (topic !== undefined)
        return bot.postReply(chatId, replyToId ?? Number(event.ts), text, markup[0], topic);
      const keyboard = markup[0] ? markup : [];
      return replyToId !== null
        ? bot.postReply(chatId, replyToId, text, ...keyboard)
        : bot.postMessageRaw(chatId, text, ...keyboard);
    }
    return {
      visibleSuggestions: markup[0]?.inline_keyboard.flat().map((button) => button.text) ?? [],
      post: async (text) => {
        const id = await post(text);
        confirmed = confirm?.(String(id));
        return String(id);
      },
      update: (id, text) => bot.updateMessage(conversationId, id, text, ...markup),
      postExtra: post,
    };
  }

  const { responder } = createProgressiveRenderer({
    label: "Telegram",
    isRejectedWrite: telegramIsRateLimited,
    ...responseParts.telegram,
    errorPrefix: "Error: ",
    showsPartialAnswer: true,
    typing: {
      send: () => bot.sendTyping(chatId, ...topicArgs),
      intervalMs: telegramTypingRefreshMs,
    },
    responseErrorContext: (id) => ({
      ...responseContext(event, sessionKey, id),
      chatId,
      replyToId,
    }),
    ...writer(),
    withSuggestions: (suggestions) => writer(suggestedReplyKeyboard(suggestions, sessionKey)),
    delete: remove,
    deleteExtra: remove,
    logBotResponse: (text, id) => {
      if (confirmed?.id === id) confirmed.append(text);
    },
    uploadFile: (filePath, title) => bot.uploadFile(conversationId, filePath, title, ...topicArgs),
    react:
      isJobRunId(event.ts) || event.ts.startsWith(TELEGRAM_TAP_TS_PREFIX)
        ? undefined
        : (emoji) => bot.addReaction(conversationId, event.ts, emoji),
  });
  return {
    ...responder,
    postNotice: (text) => responder.postNotice!(text).catch(telegramNoticeFailure),
  };
}
