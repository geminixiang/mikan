import { isJobRunId } from "../../events/jobs.js";
import type { ConversationResponder } from "../../runtime/types.js";
import { parseGithubConversationId } from "../../office/index.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { persistentTopLevelSessionKey } from "../shared.js";
import { formatGithubContinuation } from "./bot.js";
import { GITHUB_MAX_COMMENT_LENGTH } from "./client.js";
import type { GithubConversationBot, GithubEvent, GithubReplyPost } from "./types.js";

export function createGithubResponder(
  event: GithubEvent,
  bot: GithubConversationBot,
  postReply?: GithubReplyPost,
): ConversationResponder {
  const conversationId = event.address.conversationId;
  const ref = parseGithubConversationId(conversationId);

  const sessionKey = persistentTopLevelSessionKey(event);
  let confirmed: Awaited<ReturnType<GithubReplyPost>> | undefined;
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
      if (!postReply) return String(await bot.postComment(ref, text));
      confirmed = await postReply(text);
      return confirmed.id;
    },
    update: (id, text) => bot.updateMessage(conversationId, id, text),
    postExtra: async (text) => bot.postComment(ref, text),
    delete: async (id) => {
      await bot.deleteComment(ref, Number(id));
    },
    logBotResponse: (text, id) => {
      if (confirmed?.id === id) confirmed.append(text);
    },
    uploadFallbackNote: (name) =>
      `*(file \`${name}\` was produced, but the GitHub adapter cannot attach files to comments)*`,
    react: isJobRunId(event.ts)
      ? undefined
      : (emoji) => bot.addReaction(conversationId, event.ts, emoji),
  });

  return responder;
}
