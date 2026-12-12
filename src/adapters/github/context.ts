import { isJobRunId } from "../../events/jobs.js";
import type { ConversationResponder } from "../../runtime/types.js";
import { parseGithubConversationId } from "../../office/index.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { persistentTopLevelSessionKey } from "../shared.js";
import { formatGithubContinuation } from "./bot.js";
import { GITHUB_MAX_COMMENT_LENGTH } from "./client.js";
import type { GithubConversationBot, GithubEvent } from "./types.js";

export function createGithubResponder(
  event: GithubEvent,
  bot: GithubConversationBot,
): ConversationResponder {
  const conversationId = event.address.conversationId;
  const ref = parseGithubConversationId(conversationId);

  const sessionKey = persistentTopLevelSessionKey(event);
  const { responder } = createProgressiveRenderer({
    label: "GitHub",
    maxLength: GITHUB_MAX_COMMENT_LENGTH,
    formatContinuation: formatGithubContinuation,
    errorPrefix: "**Error:** ",
    logIntermediateResponses: true,
    responseErrorContext: (responseId) => ({
      platform: "github",
      conversationId,
      messageId: event.ts,
      sessionKey,
      responseMessageId: responseId === null ? null : Number(responseId),
      conversationKind: event.conversationKind,
    }),
    post: async (text) => {
      return String(await bot.postComment(ref, text));
    },
    update: (id, text) => bot.updateMessage(conversationId, id, text),
    postExtra: async (text) => bot.postComment(ref, text),
    delete: async (id) => {
      await bot.deleteComment(ref, Number(id));
    },
    logBotResponse: (text, id) =>
      bot.logBotResponse(conversationId, text, id, undefined, {
        answer: { replyTo: event.ts, sessionKey },
      }),
    uploadFallbackNote: (name) =>
      `*(file \`${name}\` was produced, but the GitHub adapter cannot attach files to comments)*`,
    react: isJobRunId(event.ts)
      ? undefined
      : (emoji) => bot.addReaction(conversationId, event.ts, emoji),
  });

  return responder;
}
