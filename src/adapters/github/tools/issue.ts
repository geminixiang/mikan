import { Type } from "typebox";
import { defineGithubTool } from "./github-tool.js";
import { optionalString, choiceParameter } from "../../../harness/tools/host-fn-tool.js";
import type { GithubIssueFn } from "../types.js";

export const GITHUB_ISSUE_TOOL = "github_issue";

export const githubIssueSchema = Type.Object({
  action: choiceParameter(
    ["add_labels", "remove_label", "add_assignees", "remove_assignees", "close", "reopen"],
    "Issue management action.",
  ),
  labels: Type.Optional(
    Type.Array(Type.String(), { description: "add_labels: label names to add." }),
  ),
  label: optionalString("remove_label: the label name to remove."),
  assignees: Type.Optional(
    Type.Array(Type.String(), {
      description: "add_assignees / remove_assignees: GitHub logins.",
    }),
  ),
  state_reason: Type.Optional(
    choiceParameter(["completed", "not_planned"], "close: why the issue is being closed."),
  ),
});

export function createGithubIssueTool() {
  const { tool, setFn } = defineGithubTool<GithubIssueFn, typeof githubIssueSchema>({
    name: GITHUB_ISSUE_TOOL,
    description:
      "Manage issues in this repo: add/remove labels, add/remove assignees, close " +
      "(optionally with state_reason) or reopen. Changes apply only to this conversation's issue.",
    parameters: githubIssueSchema,
    run: (issueFn, args) => issueFn(args),
  });

  return { tool, setGithubIssueFunction: setFn };
}
