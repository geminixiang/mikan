import { Type } from "typebox";
import { defineGithubTool } from "./github-tool.js";
import { githubReviewCommentTs } from "../ids.js";
import { optionalString, choiceParameter } from "../../../harness/tools/host-fn-tool.js";
import type { GithubPage, GithubPullRequest, GithubReadFn, GithubReadResult } from "../types.js";

export const GITHUB_READ_TOOL = "github_read";

export const githubReadSchema = Type.Object({
  action: choiceParameter(
    ["pr", "pr_files", "pr_reviews", "issue", "comments", "list"],
    "pr: PR metadata (state, base/head, diff stats). pr_files: changed files. " +
      "pr_reviews: submitted reviews + open inline threads (with rc- ids for " +
      "github_review_reply). issue: issue metadata. comments: recent conversation " +
      "comments. list: issues/PRs in this repo.",
  ),
  state: optionalString("list only: open | closed | all (default open)."),
  labels: optionalString("list only: comma-separated label names to filter by."),
  creator: optionalString("list only: filter by author login."),
});

const MAX_BODY_CHARS = 1000;
const MAX_COMMENT_CHARS = 500;
const MAX_REVIEW_BODY_CHARS = 300;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function formatPr(pr: GithubPullRequest): string {
  const flags = [
    pr.state ?? "unknown",
    pr.draft ? "draft" : null,
    pr.merged ? "merged" : null,
    pr.mergeable_state ? `mergeable_state: ${pr.mergeable_state}` : null,
  ].filter(Boolean);
  return [
    `PR #${pr.number}: ${pr.title ?? ""} [${flags.join(", ")}]`,
    `${pr.head?.ref ?? "?"} → ${pr.base?.ref ?? "?"} | ${pr.changed_files ?? "?"} files, +${pr.additions ?? "?"} -${pr.deletions ?? "?"}`,
    pr.user ? `author: @${pr.user.login}` : null,
    pr.body ? truncate(pr.body, MAX_BODY_CHARS) : "(no description)",
  ]
    .filter(Boolean)
    .join("\n");
}

function formatReviews({
  reviews,
  threads,
}: Extract<GithubReadResult, { kind: "pr_reviews" }>): string {
  const reviewLines = reviews
    .filter((review) => review.state !== "PENDING")
    .map((review) => {
      const body = review.body?.trim() ? ` — ${truncate(review.body, MAX_REVIEW_BODY_CHARS)}` : "";
      return `@${review.user.login}: ${review.state}${body}`;
    });
  const replyCounts = new Map<number | undefined, number>();
  for (const { in_reply_to_id: parent } of threads) {
    replyCounts.set(parent, (replyCounts.get(parent) ?? 0) + 1);
  }
  const threadLines = threads
    .filter((comment) => comment.in_reply_to_id === undefined)
    .map((comment) => {
      const location = comment.line !== null ? `${comment.path}:${comment.line}` : comment.path;
      const count = replyCounts.get(comment.id) ?? 0;
      const replyNote = count ? ` (${count} repl${count === 1 ? "y" : "ies"})` : "";
      return `${githubReviewCommentTs(comment.id)} ${location} @${comment.user.login}${replyNote}: ${truncate(comment.body, MAX_REVIEW_BODY_CHARS)}`;
    });
  return [
    reviewLines.length ? `Reviews:\n${reviewLines.join("\n")}` : "No submitted reviews.",
    threadLines.length
      ? `Inline threads (reply with github_review_reply):\n${threadLines.join("\n")}`
      : "No inline review threads.",
  ].join("\n\n");
}

function pageNotice(...pages: GithubPage<unknown[]>[]): string {
  return pages.some((page) => page.partial)
    ? "Partial results: GitHub has more pages. Only first-page data is shown.\n"
    : "";
}

function formatResult(result: GithubReadResult): string {
  switch (result.kind) {
    case "pr":
      return formatPr(result.pr);
    case "pr_files": {
      if (result.files.length === 0) return "No changed files.";
      const lines = result.files.map(
        (file) => `${file.status.padEnd(8)} ${file.filename} +${file.additions} -${file.deletions}`,
      );
      return (
        pageNotice(result.files) + [`${result.files.length} changed file(s):`, ...lines].join("\n")
      );
    }
    case "pr_reviews":
      return pageNotice(result.reviews, result.threads) + formatReviews(result);
    case "issue": {
      const issue = result.issue;
      const labels = (issue.labels ?? []).map((label) => label.name).join(", ");
      const assignees = (issue.assignees ?? []).map((assignee) => `@${assignee.login}`).join(", ");
      return [
        `#${issue.number}: ${issue.title} [${issue.state ?? "unknown"}${issue.pull_request ? ", PR" : ""}]`,
        labels ? `labels: ${labels}` : null,
        assignees ? `assignees: ${assignees}` : null,
        `author: @${issue.user.login}`,
        issue.body ? truncate(issue.body, MAX_BODY_CHARS) : "(no body)",
      ]
        .filter(Boolean)
        .join("\n");
    }
    case "comments": {
      return (
        pageNotice(result.comments) +
        (result.comments
          .map(
            (comment) =>
              `@${comment.user.login} (${comment.created_at}): ${truncate(comment.body, MAX_COMMENT_CHARS)}`,
          )
          .join("\n") || "No comments.")
      );
    }
    case "list": {
      return (
        pageNotice(result.issues) +
        (result.issues
          .map((issue) => {
            const labels = (issue.labels ?? []).map((label) => label.name).join(", ");
            const kind = issue.pull_request ? "PR" : "issue";
            return `#${issue.number} [${issue.state ?? "?"} ${kind}] ${issue.title}${labels ? ` (${labels})` : ""}`;
          })
          .join("\n") || "No matching issues.")
      );
    }
  }
}

export function createGithubReadTool() {
  const { tool, setFn } = defineGithubTool<GithubReadFn, typeof githubReadSchema>({
    name: GITHUB_READ_TOOL,
    description:
      "Read GitHub metadata for this repo: PR state/diff stats (pr), changed files " +
      "(pr_files), reviews and open inline threads (pr_reviews), issue metadata (issue), " +
      "recent comments (comments) on this conversation’s issue or PR, or a filtered listing " +
      "(list) in the same repository. Only available in GitHub conversations.",
    parameters: githubReadSchema,
    run: async (readFn, args) => formatResult(await readFn(args)),
  });

  return { tool, setGithubReadFunction: setFn };
}
