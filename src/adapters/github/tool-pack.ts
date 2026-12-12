import { createGithubChecksTool } from "./tools/checks.js";
import { createGithubPrTool } from "./tools/pr.js";
import { createGithubIssueTool } from "./tools/issue.js";
import { createGithubReadTool } from "./tools/read.js";
import { createGithubReviewReplyTool } from "./tools/review-reply.js";
import type { PlatformToolPack } from "../../harness/tools/types.js";
import type { GithubIssueTools } from "./issue-tools.js";
import type { GithubCapability } from "./types.js";

export function createGithubToolPack(
  capabilities: ReadonlySet<GithubCapability>,
  bound: () => GithubIssueTools | undefined,
): PlatformToolPack {
  const { tool: githubPrTool, setGithubPrFunction } = createGithubPrTool();
  const { tool: githubChecksTool, setGithubChecksFunction } = createGithubChecksTool();
  const { tool: githubReviewReplyTool, setGithubReviewReplyFunction } =
    createGithubReviewReplyTool();
  const { tool: githubReadTool, setGithubReadFunction } = createGithubReadTool();
  const { tool: githubIssueTool, setGithubIssueFunction } = createGithubIssueTool();

  return {
    tools: [
      ...(capabilities.has("push") ? [githubPrTool] : []),
      githubChecksTool,
      githubReviewReplyTool,
      githubReadTool,
      ...(capabilities.has("triage") ? [githubIssueTool] : []),
    ],
    bindRun() {
      const ops = arguments.length ? undefined : bound();
      setGithubPrFunction(ops?.createPullRequest ?? null);
      setGithubChecksFunction(ops ? { getChecks: ops.getChecks, getJobLog: ops.getJobLog } : null);
      setGithubReviewReplyFunction(ops?.replyToReviewThread ?? null);
      setGithubReadFunction(ops?.readGithub ?? null);
      setGithubIssueFunction(ops?.manageIssue ?? null);
    },
  };
}
