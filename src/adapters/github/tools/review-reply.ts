import { Type } from "typebox";
import { defineGithubTool } from "./github-tool.js";
import { githubReviewCommentTs } from "../ids.js";
import type { GithubReviewReplyFn } from "../types.js";

export const GITHUB_REVIEW_REPLY_TOOL = "github_review_reply";

const githubReviewReplySchema = Type.Object({
  comment_id: Type.Number({
    description:
      "Numeric id from an [PR review comment rc-<id> …] message in this conversation " +
      "(e.g. 8001 for rc-8001). The reply lands inside that comment's thread.",
  }),
  body: Type.String({ description: "Reply text (Markdown)." }),
});

export function createGithubReviewReplyTool() {
  const { tool, setFn } = defineGithubTool<GithubReviewReplyFn, typeof githubReviewReplySchema>({
    name: GITHUB_REVIEW_REPLY_TOOL,
    description:
      "Reply inside a specific PR review thread. Use the numeric id from an " +
      "[PR review comment rc-<id> …] message as comment_id; a plain response would post " +
      "as a normal PR comment instead of in-thread. Only available in GitHub PR conversations.",
    parameters: githubReviewReplySchema,
    run: async (replyFn, args) => {
      const result = await replyFn(args.comment_id, args.body);
      return `Replied in review thread ${githubReviewCommentTs(args.comment_id)}: ${result.url}`;
    },
  });

  return { tool, setGithubReviewReplyFunction: setFn };
}
