import { parseGithubConversationId } from "../office/index.js";
import type { MessagingInfo } from "./types.js";

export function githubPresentation(
  conversation: string,
  capabilities: ReadonlySet<string> | undefined,
): MessagingInfo {
  const { owner, repo, number } = parseGithubConversationId(conversation);
  const guide = [
    `## GitHub Formatting (GitHub Flavored Markdown)\nUse Markdown, tables, task lists, fenced code and suggestion blocks. Reference issues as #123; @mentions notify people.`,
    `This conversation is ${owner}/${repo}#${number}. The first message is the issue or pull request title and body; later messages are comments. A normal reply posts a top-level comment.`,
    `The sandbox has no GitHub credentials. Public code can be read anonymously with git clone https://github.com/${owner}/${repo}.git. For a pull request, fetch pull/${number}/head from origin. Private repositories cannot be cloned from the sandbox. You cannot push; propose changes as a diff or suggestion block.`,
  ];
  if (capabilities) {
    guide.push(
      "Answer inline [PR review comment rc-<id> …] messages with github_review_reply (comment_id = that id) to keep the reply on the diff line. Use github_read for issue/PR metadata and github_checks for CI results.",
    );
    if (capabilities.has("push"))
      guide.push("github_pr opens a pull request from an existing branch.");
    if (capabilities.has("triage"))
      guide.push("github_issue manages labels, assignees and issue state.");
  }
  return {
    name: "github",
    trustModel: "membership",
    channels: [],
    users: [],
    formattingGuide: guide.join("\n\n"),
    diagnostics: { showUsageSummary: false },
  };
}
