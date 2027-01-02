import { Type } from "typebox";
import { defineGithubTool } from "./github-tool.js";
import { optionalString } from "../../../harness/tools/host-fn-tool.js";
import type { GithubCheckSummary, GithubChecksFns } from "../types.js";

export const GITHUB_CHECKS_TOOL = "github_checks";

const githubChecksSchema = Type.Object({
  branch: optionalString(
    "Branch whose CI checks to read (e.g. a pi/<name> branch you pushed). " +
      "Omit in a pull-request conversation to read the PR head's checks.",
  ),
  job_id: Type.Optional(
    Type.Number({
      description:
        "A [job …] id from the summary output (GitHub Actions checks) — returns that " +
        "CI job's log (tail) instead of the summary, for diagnosing a failing check.",
    }),
  ),
});

const FAILING_CONCLUSIONS = new Set(["failure", "timed_out", "action_required", "cancelled"]);

function isFailing({ conclusion }: GithubCheckSummary): boolean {
  return conclusion !== null && FAILING_CONCLUSIONS.has(conclusion);
}

function formatCheckLine(run: GithubCheckSummary): string {
  const state = run.status === "completed" ? (run.conclusion ?? "unknown") : run.status;
  const failed = isFailing(run);
  const marker =
    run.conclusion === null ? "…" : failed ? "✗" : run.conclusion === "success" ? "✓" : "−";
  const handle =
    run.source === "actions" ? `[job ${run.id}]` : "[commit status — logs not on GitHub]";
  const line = `${marker} ${run.name}: ${state} ${handle}${run.url ? ` (${run.url})` : ""}`;
  return failed && run.outputSummary
    ? `${line}\n  ↳ ${run.outputSummary.replace(/\s*\n\s*/g, " ")}`
    : line;
}

export function createGithubChecksTool() {
  const { tool, setFn } = defineGithubTool<GithubChecksFns, typeof githubChecksSchema>({
    name: GITHUB_CHECKS_TOOL,
    description:
      "Read CI status (GitHub Actions jobs and commit statuses) for a branch you pushed, or for this " +
      "conversation's pull request when branch is omitted. Pass job_id (a [job …] id, " +
      "GitHub Actions) from the summary to fetch that job's log. Commit statuses from external " +
      "CI keep logs on their own service: use " +
      "their summary/url, or reproduce the failure locally in your clone. Only available in " +
      "GitHub conversations.",
    parameters: githubChecksSchema,
    run: async (checksFns, args) => {
      if (args.job_id !== undefined) {
        const logText = await checksFns.getJobLog(args.job_id);
        return logText || "(empty log)";
      }

      const runs = await checksFns.getChecks(args.branch);
      if (!runs.length && !runs.partial) {
        return "No CI jobs or commit statuses found — CI may not have started yet; try again shortly.";
      }
      const completed = runs.filter((run) => run.status === "completed");
      const failing = completed.filter(isFailing);
      const summary = `${runs.length} check(s): ${completed.length} completed, ${runs.length - completed.length} running, ${failing.length} failing`;
      const notice = runs.partial
        ? "Partial results: GitHub has more pages. Counts cover only the checks shown.\n"
        : "";
      return notice + [summary, ...runs.map(formatCheckLine)].join("\n");
    },
  });

  return { tool, setGithubChecksFunction: setFn };
}
