import { Type } from "typebox";
import { defineGithubTool } from "./github-tool.js";
import { optionalString } from "../../../harness/tools/host-fn-tool.js";
import type { GithubPrRequest, GithubPrResult } from "../types.js";

export const GITHUB_PR_TOOL = "github_pr";

export const githubPrSchema = Type.Object({
  branch: Type.String({
    description:
      'Branch you already pushed from your sandbox (e.g. "pi/fix-42"); it becomes the pull ' +
      "request head.",
  }),
  title: Type.String({ description: "Pull request title." }),
  body: optionalString("Pull request description (Markdown)."),
  base: optionalString("Target branch; defaults to the repository's default branch."),
  draft: Type.Optional(Type.Boolean({ description: "Open as a draft pull request." })),
});

type GithubPrFn = (request: GithubPrRequest) => Promise<GithubPrResult>;

export function createGithubPrTool() {
  const { tool, setFn } = defineGithubTool<GithubPrFn, typeof githubPrSchema>({
    name: GITHUB_PR_TOOL,
    description:
      "Open a GitHub pull request (or draft) for a branch you already pushed with git from " +
      "your sandbox. If the branch already has an open PR, returns that PR instead of " +
      "opening another. Only available in GitHub issue/PR conversations. You cannot merge — " +
      "humans review and merge the PR.",
    parameters: githubPrSchema,
    run: async (prFn, args) => {
      const result = await prFn(args);
      return result.updatedExisting
        ? `Branch already has PR #${result.number}: ${result.url}`
        : `Opened ${args.draft ? "draft " : ""}PR #${result.number}: ${result.url}`;
    },
  });

  return { tool, setGithubPrFunction: setFn };
}
