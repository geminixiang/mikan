import * as log from "../../log.js";
import { GithubApiError, GITHUB_MAX_COMMENT_LENGTH, githubPage, githubRetry } from "./client.js";
import { parseGithubConversationId } from "../../office/index.js";
import type {
  GithubApi,
  GithubCheckSummary,
  GithubPage,
  GithubIssueRequest,
  GithubPrRequest,
  GithubPrResult,
  GithubReadRequest,
  GithubReadResult,
} from "./types.js";

const MAX_LOG_CHARS = 20000;

function rethrowNotFound(err: unknown, message: string): never {
  if (err instanceof GithubApiError && err.status === 404) throw new Error(message, { cause: err });
  throw err;
}

export class GithubOps {
  constructor(private readonly client: GithubApi) {}

  async createPullRequest(
    conversationId: string,
    request: GithubPrRequest,
  ): Promise<GithubPrResult> {
    const { owner, repo } = parseGithubConversationId(conversationId);
    const repository = await githubRetry(() => this.client.getRepository(owner, repo));
    const base = request.base ?? repository.default_branch;
    try {
      const pr = await githubRetry(() =>
        this.client.createPullRequest(owner, repo, {
          title: request.title,
          head: request.branch,
          base,
          body: request.body,
          draft: request.draft,
        }),
      );
      log.logInfo(`[${conversationId}] Opened PR #${pr.number}: ${pr.html_url}`);
      return { number: pr.number, url: pr.html_url };
    } catch (err) {
      if (
        err instanceof GithubApiError &&
        err.status === 422 &&
        /already exists/i.test(err.message)
      ) {
        const existing = await this.client.findOpenPullRequestByBranch(owner, repo, request.branch);
        if (existing) {
          log.logInfo(
            `[${conversationId}] Branch already has PR #${existing.number}: ${existing.html_url}`,
          );
          return { number: existing.number, url: existing.html_url, updatedExisting: true };
        }
      }
      throw err;
    }
  }

  async getChecks(
    conversationId: string,
    branch?: string,
  ): Promise<GithubPage<GithubCheckSummary[]>> {
    const { owner, repo, number } = parseGithubConversationId(conversationId);
    let target = branch;
    if (!target) {
      let pr;
      try {
        pr = await githubRetry(() => this.client.getPullRequest(owner, repo, number));
      } catch (err) {
        if (!(err instanceof GithubApiError && err.status === 404)) throw err;
      }
      if (!pr?.head) {
        throw new Error(
          "This conversation is not a pull request — pass the branch whose checks you want.",
        );
      }
      target = pr.head.sha;
    }
    const status = await githubRetry(() => this.client.getCombinedStatus(owner, repo, target));
    const runs = await githubRetry(() => this.client.listWorkflowRuns(owner, repo, status.sha));
    let partial = !!(status.partial || runs.partial);
    const jobs = await Promise.all(
      runs.map(async (run) => {
        const runJobs = await githubRetry(() => this.client.listWorkflowJobs(owner, repo, run.id));
        if (runJobs.partial) partial = true;
        return runJobs.map(
          (job): GithubCheckSummary => ({
            id: job.id,
            name: run.name ? `${run.name} / ${job.name}` : job.name,
            status: job.status,
            conclusion: job.conclusion,
            url: job.html_url,
            source: "actions",
            outputSummary: null,
          }),
        );
      }),
    );
    const statuses = status.statuses.map(
      (entry): GithubCheckSummary => ({
        id: entry.id,
        name: entry.context,
        status: entry.state === "pending" ? "in_progress" : "completed",
        conclusion:
          entry.state === "pending" ? null : entry.state === "success" ? "success" : "failure",
        url: entry.target_url,
        source: "status",
        outputSummary: entry.description?.trim() ? entry.description.slice(0, 500) : null,
      }),
    );
    return githubPage([...jobs.flat(), ...statuses], partial);
  }

  async readGithub(conversationId: string, request: GithubReadRequest): Promise<GithubReadResult> {
    const { owner, repo, number: current } = parseGithubConversationId(conversationId);
    const issue = [owner, repo, request.number ?? current] as const;
    const { action: kind } = request;
    switch (kind) {
      case "pr":
        return { kind, pr: await githubRetry(() => this.client.getPullRequest(...issue)) };
      case "pr_files":
        return { kind, files: await githubRetry(() => this.client.listPullRequestFiles(...issue)) };
      case "pr_reviews": {
        const [reviews, threads] = await Promise.all([
          githubRetry(() => this.client.listPullRequestReviews(...issue)),
          githubRetry(() => this.client.listPullReviewComments(...issue)),
        ]);
        return { kind, reviews, threads };
      }
      case "issue":
        return { kind, issue: await githubRetry(() => this.client.getIssue(...issue)) };
      case "comments":
        return { kind, comments: await githubRetry(() => this.client.listIssueComments(...issue)) };
      case "list": {
        const issues = await githubRetry(() => {
          const { state, labels, creator } = request;
          return this.client.listIssues(owner, repo, { state, labels, creator });
        });
        return { kind, issues };
      }
      default:
        throw new Error(`Unknown github_read action: ${String(kind)}`);
    }
  }

  async manageIssue(conversationId: string, request: GithubIssueRequest): Promise<string> {
    const { owner, repo, number: current } = parseGithubConversationId(conversationId);
    const number = request.number ?? current;
    const issue = [owner, repo, number] as const;
    try {
      const { action, labels, label, assignees } = request;
      switch (action) {
        case "add_labels": {
          if (!labels?.length) throw new Error("add_labels requires a non-empty labels array.");
          await githubRetry(() => this.client.addIssueLabels(...issue, labels));
          return `Added label(s) ${labels.join(", ")} to #${number}.`;
        }
        case "remove_label": {
          if (!label) throw new Error("remove_label requires a label name.");
          await githubRetry(() => this.client.removeIssueLabel(...issue, label));
          return `Removed label ${label} from #${number}.`;
        }
        case "add_assignees":
        case "remove_assignees": {
          if (!assignees?.length)
            throw new Error(`${action} requires a non-empty assignees array.`);
          const adding = action === "add_assignees";
          await githubRetry(() =>
            adding
              ? this.client.addIssueAssignees(...issue, assignees)
              : this.client.removeIssueAssignees(...issue, assignees),
          );
          const users = assignees.map((login) => `@${login}`).join(", ");
          return adding
            ? `Assigned ${users} to #${number}.`
            : `Unassigned ${users} from #${number}.`;
        }
        case "close": {
          await githubRetry(() =>
            this.client.updateIssueState(...issue, "closed", request.state_reason),
          );
          return `Closed #${number}${request.state_reason ? ` as ${request.state_reason}` : ""}.`;
        }
        case "reopen": {
          await githubRetry(() => this.client.updateIssueState(...issue, "open"));
          return `Reopened #${number}.`;
        }
        default:
          throw new Error(`Unknown github_issue action: ${String(action)}`);
      }
    } catch (err) {
      rethrowNotFound(err, `Issue #${number} not found in ${owner}/${repo}.`);
    }
  }

  async replyToReviewThread(
    conversationId: string,
    commentId: number,
    body: string,
  ): Promise<{ url: string }> {
    if (!Number.isInteger(commentId) || commentId <= 0) {
      throw new Error(
        "comment_id must be the numeric id from an [PR review comment rc-<id> …] message.",
      );
    }
    const { owner, repo, number } = parseGithubConversationId(conversationId);
    const text =
      body.length > GITHUB_MAX_COMMENT_LENGTH
        ? `${body.slice(0, GITHUB_MAX_COMMENT_LENGTH)}\n…(truncated)`
        : body;
    try {
      const reply = await githubRetry(() =>
        this.client.replyToReviewComment(owner, repo, number, commentId, text),
      );
      return {
        url: `https://github.com/${owner}/${repo}/pull/${number}#discussion_r${reply.id}`,
      };
    } catch (err) {
      rethrowNotFound(
        err,
        `Comment ${commentId} is not a review comment on this PR. Take the id from an ` +
          `[PR review comment rc-<id> …] message in this conversation; do not guess ids.`,
      );
    }
  }

  async getJobLog(conversationId: string, jobId: number): Promise<string> {
    if (!Number.isInteger(jobId) || jobId <= 0) {
      throw new Error(
        "job_id must be a positive Actions job id taken from a [job …] entry in the github_checks summary.",
      );
    }
    const { owner, repo } = parseGithubConversationId(conversationId);
    let logText: string;
    try {
      logText = await githubRetry(() => this.client.getJobLog(owner, repo, jobId));
    } catch (err) {
      rethrowNotFound(
        err,
        `No GitHub Actions log for job ${jobId}. Logs are only available for checks reported ` +
          `by github-actions; external CI keeps logs on its own service — ` +
          `use that check's summary/url from github_checks, or reproduce the failure locally ` +
          `in your clone instead. Do not retry with other ids.`,
      );
    }
    return logText.length > MAX_LOG_CHARS
      ? `…(truncated to the last ${MAX_LOG_CHARS} chars)\n${logText.slice(-MAX_LOG_CHARS)}`
      : logText;
  }
}
