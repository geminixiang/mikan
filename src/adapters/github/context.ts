import { isJobRunId } from "../../events/jobs.js";
import type { ConversationContext } from "../../runtime/types.js";
import { parseGithubConversationId } from "../../office/index.js";
import { createProgressiveRenderer } from "../progressive-renderer.js";
import { createEventMessage, persistentTopLevelSessionKey } from "../shared.js";
import { formatGithubContinuation } from "./bot.js";
import { GITHUB_MAX_COMMENT_LENGTH } from "./client.js";
import type { GithubCapability, GithubConversationBot, GithubEvent } from "./types.js";
import type { GithubConversationRef } from "../../office/types.js";

function repositoryGuide(
  capabilities: ReadonlySet<GithubCapability>,
  ref: GithubConversationRef,
): string {
  const read =
    `## Repository & pull requests\n` +
    `This sandbox has no GitHub credentials: a run triggered from GitHub never gets anyone's ` +
    `account. Public code is readable anonymously: clone it into your scratch directory with ` +
    `git clone https://github.com/${ref.owner}/${ref.repo}.git, and for this pull request run ` +
    `git fetch origin pull/${ref.number}/head:pr-${ref.number} inside the clone. Private ` +
    `repositories are not reachable from the sandbox.\n`;
  const shipping =
    `You cannot push. Propose code changes in your reply as a diff or suggestion block for a ` +
    `human to apply. Use github_checks to read this pull request's CI results` +
    (capabilities.has("push")
      ? `; github_pr opens a pull request from a branch that already exists on GitHub ` +
        `(draft: true for a draft).\n`
      : `.\n`);
  const lookup =
    `github_read looks up PR/issue metadata that a clone does not show (diff stats, ` +
    `changed files, review state, other issues in this repo)` +
    (capabilities.has("triage")
      ? `; github_issue manages labels, assignees, and close/reopen for triage.`
      : `.`);
  return read + shipping + lookup;
}

export function createGithubAdapters(
  event: GithubEvent,
  bot: GithubConversationBot,
): ConversationContext {
  const conversationId = event.address.conversationId;
  const ref = parseGithubConversationId(conversationId);

  const message = createEventMessage({
    platform: "github",
    event,
    sessionKey: persistentTopLevelSessionKey(event),
  });
  const baseInfo = bot.getMessagingInfo();
  const platform = {
    ...baseInfo,
    formattingGuide:
      `${baseInfo.formattingGuide}\n\n` +
      `## Conversation context\n` +
      `This conversation IS GitHub issue/PR ${ref.owner}/${ref.repo}#${ref.number}: the ` +
      `first message in the history is its title and body, and the following messages are ` +
      `its comments. When the user says "this issue", they mean #${ref.number}. Messages ` +
      `tagged [PR review comment rc-<id> …] are inline review threads on a diff line: ` +
      `answer those with the github_review_reply tool (comment_id = that id) so the reply ` +
      `lands in-thread — your normal response posts as a plain PR comment.\n\n` +
      repositoryGuide(bot.capabilities, ref),
    diagnostics: {
      showUsageSummary: false,
    },
  };

  const { responder } = createProgressiveRenderer({
    label: "GitHub",
    maxLength: GITHUB_MAX_COMMENT_LENGTH,
    formatContinuation: formatGithubContinuation,
    errorPrefix: "**Error:** ",
    logIntermediateResponses: true,
    responseErrorContext: (responseId) => ({
      platform: "github",
      conversationId,
      messageId: message.id,
      sessionKey: message.sessionKey,
      responseMessageId: responseId === null ? null : Number(responseId),
      conversationKind: message.conversationKind,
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
        answer: { replyTo: message.id, sessionKey: message.sessionKey },
      }),
    uploadFallbackNote: (name) =>
      `*(file \`${name}\` was produced, but the GitHub adapter cannot attach files to comments)*`,
    react: isJobRunId(event.ts)
      ? undefined
      : (emoji) => bot.addReaction(conversationId, event.ts, emoji),
  });

  return { address: message.address, message, responder, platform };
}
