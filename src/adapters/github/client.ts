import { withRetry } from "../shared.js";
import type {
  GithubClientOptions,
  GithubCollaboratorPermission,
  GithubCombinedStatus,
  GithubIssue,
  GithubIssueComment,
  GithubPage,
  GithubPullRequest,
  GithubPullRequestFile,
  GithubPullRequestReview,
  GithubReactionContent,
  GithubRepositoryDetails,
  GithubReviewComment,
  GithubWorkflowJob,
  GithubWorkflowRun,
} from "./types.js";

export class GithubApiError extends Error {
  constructor(
    public readonly status: number,
    method: string,
    path: string,
    detail: string,
  ) {
    super(`GitHub ${method} ${path} failed with ${status}: ${detail}`);
    this.name = "GithubApiError";
  }
}

export function githubIsRateLimited(err: Error): boolean {
  if (!(err instanceof GithubApiError)) return false;
  return err.status === 429 || (err.status === 403 && /rate limit/i.test(err.message));
}

export const githubRetry = <T>(fn: () => Promise<T>): Promise<T> =>
  withRetry(fn, { isRateLimited: githubIsRateLimited });

export function githubPage<T extends object>(data: T, partial: boolean): GithubPage<T> {
  return partial ? Object.assign(data, { partial }) : data;
}

export const GITHUB_MAX_COMMENT_LENGTH = 60000;

function issuePath(owner: string, repo: string, number: number) {
  return `/repos/${owner}/${repo}/issues/${number}`;
}

function pullPath(owner: string, repo: string, number: number) {
  return `/repos/${owner}/${repo}/pulls/${number}`;
}

interface PullPages {
  files: GithubPullRequestFile[];
  reviews: GithubPullRequestReview[];
  comments: GithubReviewComment[];
}

export class GithubClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GithubClientOptions) {
    this.token = options.token;
    this.baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async send(method: string, path: string, body?: unknown): Promise<Response> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "mikan",
        Authorization: `Bearer ${this.token}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new GithubApiError(response.status, method, path, detail || response.statusText);
    }
    return response;
  }

  private async write(method: "POST" | "PATCH" | "DELETE", path: string, body?: unknown) {
    await this.send(method, path, body);
  }

  private async text(path: string) {
    const response = await this.send("GET", path);
    return await response.text();
  }

  private async json<T extends object>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<GithubPage<T>> {
    const response = await this.send(method, path, body);
    if (response.status === 204) {
      throw new Error(`GitHub ${method} ${path} returned no body (${response.status})`);
    }
    const data = (await response.json()) as T;
    return githubPage(data, /;\s*rel="next"/i.test(response.headers.get("link") ?? ""));
  }

  async getAuthenticatedUser() {
    return this.json<{ login: string; id: number }>("GET", "/user");
  }

  async getRepository(owner: string, repo: string) {
    return await this.json<GithubRepositoryDetails>("GET", `/repos/${owner}/${repo}`);
  }

  async getCollaboratorPermission(
    owner: string,
    repo: string,
    username: string,
  ): Promise<GithubCollaboratorPermission> {
    try {
      return await this.json<GithubCollaboratorPermission>(
        "GET",
        `/repos/${owner}/${repo}/collaborators/${encodeURIComponent(username)}/permission`,
      );
    } catch (err) {
      if (err instanceof GithubApiError && err.status === 404) {
        return { permission: "none" };
      }
      throw err;
    }
  }

  async createPullRequest(
    owner: string,
    repo: string,
    params: { title: string; head: string; base: string; body?: string; draft?: boolean },
  ) {
    return await this.json<GithubPullRequest>("POST", `/repos/${owner}/${repo}/pulls`, params);
  }

  async getPullRequest(owner: string, repo: string, number: number) {
    return await this.json<GithubPullRequest>("GET", pullPath(owner, repo, number));
  }

  private pullPage<K extends keyof PullPages>(path: string, page: K) {
    return this.json<PullPages[K]>("GET", `${path}/${page}?per_page=100`);
  }

  async listPullRequestFiles(owner: string, repo: string, number: number) {
    return await this.pullPage(pullPath(owner, repo, number), "files");
  }

  async listPullRequestReviews(owner: string, repo: string, number: number) {
    return await this.pullPage(pullPath(owner, repo, number), "reviews");
  }

  async listIssueComments(owner: string, repo: string, number: number) {
    return await this.json<GithubIssueComment[]>(
      "GET",
      `${issuePath(owner, repo, number)}/comments?per_page=30`,
    );
  }

  async listIssues(
    owner: string,
    repo: string,
    filters: { state?: string; labels?: string; creator?: string } = {},
  ) {
    const params = new URLSearchParams({
      state: filters.state ?? "open",
      sort: "updated",
      direction: "desc",
      per_page: "30",
    });
    if (filters.labels) params.set("labels", filters.labels);
    if (filters.creator) params.set("creator", filters.creator);
    return await this.json<GithubIssue[]>("GET", `/repos/${owner}/${repo}/issues?${params}`);
  }

  async findOpenPullRequestByBranch(
    owner: string,
    repo: string,
    branch: string,
  ): Promise<GithubPullRequest | null> {
    const head = branch.includes(":") ? branch : `${owner}:${branch}`;
    const prs = await this.json<GithubPullRequest[]>(
      "GET",
      `/repos/${owner}/${repo}/pulls?state=open&head=${encodeURIComponent(head)}&per_page=1`,
    );
    return prs[0] ?? null;
  }

  async getCombinedStatus(owner: string, repo: string, ref: string) {
    return this.json<GithubCombinedStatus>(
      "GET",
      `/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}/status?per_page=100`,
    );
  }

  async listWorkflowRuns(owner: string, repo: string, headSha: string) {
    const data = await this.json<{ workflow_runs: GithubWorkflowRun[] }>(
      "GET",
      `/repos/${owner}/${repo}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=20`,
    );
    return githubPage(data.workflow_runs, !!data.partial);
  }

  async listWorkflowJobs(owner: string, repo: string, runId: number) {
    const data = await this.json<{ jobs: GithubWorkflowJob[] }>(
      "GET",
      `/repos/${owner}/${repo}/actions/runs/${runId}/jobs?per_page=100`,
    );
    return githubPage(data.jobs, !!data.partial);
  }

  async getJobLog(owner: string, repo: string, jobId: number) {
    return await this.text(`/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`);
  }

  async listPullReviewComments(owner: string, repo: string, number: number) {
    return await this.pullPage(pullPath(owner, repo, number), "comments");
  }

  async getIssue(owner: string, repo: string, number: number) {
    return await this.json<GithubIssue>("GET", issuePath(owner, repo, number));
  }

  async addIssueLabels(owner: string, repo: string, number: number, labels: string[]) {
    await this.write("POST", `${issuePath(owner, repo, number)}/labels`, { labels });
  }

  async removeIssueLabel(owner: string, repo: string, number: number, label: string) {
    await this.write(
      "DELETE",
      `${issuePath(owner, repo, number)}/labels/${encodeURIComponent(label)}`,
    );
  }

  async addIssueAssignees(owner: string, repo: string, number: number, assignees: string[]) {
    await this.write("POST", `${issuePath(owner, repo, number)}/assignees`, { assignees });
  }

  async removeIssueAssignees(owner: string, repo: string, number: number, assignees: string[]) {
    await this.write("DELETE", `${issuePath(owner, repo, number)}/assignees`, { assignees });
  }

  async updateIssueState(
    owner: string,
    repo: string,
    number: number,
    state: "open" | "closed",
    stateReason?: string,
  ) {
    await this.write("PATCH", issuePath(owner, repo, number), {
      state,
      state_reason: stateReason || undefined,
    });
  }

  async createIssueComment(owner: string, repo: string, number: number, body: string) {
    return this.json<GithubIssueComment>("POST", `${issuePath(owner, repo, number)}/comments`, {
      body,
    });
  }

  async updateIssueComment(owner: string, repo: string, commentId: number, body: string) {
    await this.write("PATCH", `/repos/${owner}/${repo}/issues/comments/${commentId}`, { body });
  }

  async deleteIssueComment(owner: string, repo: string, commentId: number) {
    await this.write("DELETE", `/repos/${owner}/${repo}/issues/comments/${commentId}`);
  }

  async createCommentReaction(
    owner: string,
    repo: string,
    commentId: number,
    content: GithubReactionContent,
  ) {
    await this.write("POST", `/repos/${owner}/${repo}/issues/comments/${commentId}/reactions`, {
      content,
    });
  }

  async replyToReviewComment(
    owner: string,
    repo: string,
    number: number,
    commentId: number,
    body: string,
  ) {
    return this.json<GithubReviewComment>(
      "POST",
      `${pullPath(owner, repo, number)}/comments/${commentId}/replies`,
      {
        body,
      },
    );
  }

  async createReviewCommentReaction(
    owner: string,
    repo: string,
    commentId: number,
    content: GithubReactionContent,
  ) {
    await this.write("POST", `/repos/${owner}/${repo}/pulls/comments/${commentId}/reactions`, {
      content,
    });
  }

  async createIssueReaction(
    owner: string,
    repo: string,
    number: number,
    content: GithubReactionContent,
  ) {
    await this.write("POST", `${issuePath(owner, repo, number)}/reactions`, { content });
  }
}
