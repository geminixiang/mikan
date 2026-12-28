import type { InlineKeyboardMarkup } from "grammy/types";
import { isJobRunId } from "../../events/jobs.js";
import type { ConversationResponder } from "../../runtime/types.js";
import { deriveSessionKey } from "../../sessions/session-key.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { responseContext } from "../shared.js";
import { suggestedReplyKeyboard, TELEGRAM_TAP_TS_PREFIX } from "./suggested-replies.js";
import type { TelegramEvent, TelegramResponseBot } from "./types.js";

import { responseParts, telegramTypingRefreshMs } from "../response-parts.js";

import type { ConfirmChatReply, ProgressiveMessageWriter } from "../types.js";
export function createTelegramResponder(
  event: TelegramEvent,
  bot: TelegramResponseBot,
  confirm?: ConfirmChatReply,
): ConversationResponder {
  const conversationId = event.address.conversationId;
  const chatId = parseInt(conversationId);
  const replyToId = event.thread_ts ? parseInt(event.thread_ts) : null;

  const sessionKey = deriveSessionKey(event);
  let confirmed: ReturnType<ConfirmChatReply> | undefined;
  function writer(...markup: [keyboard?: InlineKeyboardMarkup]): ProgressiveMessageWriter {
    return {
      post: async (text) => {
        const keyboard = markup[0] ? markup : [];
        const id =
          replyToId !== null
            ? await bot.postReply(chatId, replyToId, text, ...keyboard)
            : await bot.postMessageRaw(chatId, text, ...keyboard);
        confirmed = confirm?.(String(id));
        return String(id);
      },
      update: (id, text) => bot.updateMessage(conversationId, id, text, ...markup),
      postExtra: (text) => bot.postMessageRaw(chatId, text, ...markup),
    };
  }

  return createProgressiveRenderer({
    label: "Telegram",
    ...responseParts.telegram,
    errorPrefix: "Error: ",
    showsPartialAnswer: true,
    typing: {
      send: () => bot.sendTyping(chatId),
      intervalMs: telegramTypingRefreshMs,
    },
    responseErrorContext: (id) => ({
      ...responseContext(event, sessionKey, id),
      chatId,
      replyToId,
    }),
    ...writer(),
    withSuggestions: (suggestions) => writer(suggestedReplyKeyboard(suggestions, sessionKey)),
    delete: (id) => bot.deleteMessageRaw(chatId, Number(id)),
    logBotResponse: (text, id) => {
      if (confirmed?.id === id) confirmed.append(text);
    },
    uploadFile: (filePath, title) => bot.uploadFile(conversationId, filePath, title),
    react:
      isJobRunId(event.ts) || event.ts.startsWith(TELEGRAM_TAP_TS_PREFIX)
        ? undefined
        : (emoji) => bot.addReaction(conversationId, event.ts, emoji),
  }).responder;
}
