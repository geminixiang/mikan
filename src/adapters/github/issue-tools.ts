import { GITHUB_PR_TOOL } from "./tools/pr.js";
import { GITHUB_CHECKS_TOOL } from "./tools/checks.js";
import { GITHUB_REVIEW_REPLY_TOOL } from "./tools/review-reply.js";
import { GITHUB_READ_TOOL } from "./tools/read.js";
import { GITHUB_ISSUE_TOOL } from "./tools/issue.js";
import type { PlatformGithubOps } from "./types.js";
export type GithubIssueTools = {
  [K in keyof PlatformGithubOps]: PlatformGithubOps[K] extends (
    selector: string,
    ...args: infer A
  ) => infer R
    ? (...args: A) => R
    : never;
};
export function githubIssueToolScopes() {
  const issued = new WeakMap<object, GithubIssueTools>();
  return {
    bind(ops: PlatformGithubOps, issue: string, current: () => boolean) {
      const grant = Object.freeze({});
      function guarded<A extends unknown[], T>(
        name: string,
        run: (issue: string, ...args: A) => T,
      ) {
        return (...args: A) => {
          if (!current()) throw new Error(`${name}: GitHub issue turn retired`);
          return run.call(ops, issue, ...args);
        };
      }
      const tools: GithubIssueTools = {
        createPullRequest: guarded(GITHUB_PR_TOOL, ops.createPullRequest),
        getChecks: guarded(GITHUB_CHECKS_TOOL, ops.getChecks),
        getJobLog: guarded(GITHUB_CHECKS_TOOL, ops.getJobLog),
        replyToReviewThread: guarded(GITHUB_REVIEW_REPLY_TOOL, ops.replyToReviewThread),
        readGithub: guarded(GITHUB_READ_TOOL, (id, request) => {
          if ("number" in request) throw new Error("Issue selection is bound to the admitted turn");
          return ops.readGithub(id, request);
        }),
        manageIssue: guarded(GITHUB_ISSUE_TOOL, (id, request) => {
          if ("number" in request) throw new Error("Issue selection is bound to the admitted turn");
          return ops.manageIssue(id, request);
        }),
      };
      issued.set(grant, Object.freeze(tools));
      return grant;
    },
    resolve(grant: object | undefined) {
      return grant && issued.get(grant);
    },
  };
}
