import { isJobRunId } from "../../events/jobs.js";
import type { ConversationResponder } from "../../runtime/types.js";
import { parseGithubConversationId } from "../../office/index.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { persistentTopLevelSessionKey, responseContext } from "../shared.js";
import { GITHUB_MAX_COMMENT_LENGTH } from "./client.js";
import type { GithubConversationBot, GithubEvent, GithubReplyPost } from "./types.js";

export const formatGithubContinuation = (partNum: number): string => `*(continued ${partNum})*`;

export function createGithubResponder(
  event: GithubEvent,
  bot: GithubConversationBot,
  postReply?: GithubReplyPost,
): ConversationResponder {
  const conversationId = event.address.conversationId;
  const ref = parseGithubConversationId(conversationId);

  const sessionKey = persistentTopLevelSessionKey(event);
  let confirmed: Awaited<ReturnType<GithubReplyPost>> | undefined;
  return createProgressiveRenderer({
    label: "GitHub",
    maxLength: GITHUB_MAX_COMMENT_LENGTH,
    formatContinuation: formatGithubContinuation,
    errorPrefix: "**Error:** ",
    logIntermediateResponses: true,
    responseErrorContext: (id) =>
      responseContext(event, sessionKey, id === null ? null : Number(id)),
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
  }).responder;
}
