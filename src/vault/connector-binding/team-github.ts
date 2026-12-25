import type { TeamGitHubRead } from "./types.js";
import { isRecord } from "../../unknown-values.js";

const reads = {
  readme: { action: "github.get_repository_readme", permission: "contents:read" },
  pulls: { action: "github.list_pull_requests", permission: "pull_requests:read" },
  issues: { action: "github.list_repository_issues", permission: "issues:read" },
} as const;
const allowed = new Set<string>([
  "metadata:read",
  ...Object.values(reads).map((r) => r.permission),
]);
export const repositoryName = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,100}$/;
export function teamAction(request: TeamGitHubRead, app: unknown) {
  const { view, repository, connection, installation } = request;
  if (
    !Object.hasOwn(reads, view) ||
    !repositoryName.test(repository) ||
    !/^T[A-Z0-9]+$/.test(installation)
  )
    throw Error("Invalid team GitHub request");
  const [owner, repo] = repository.split("/");
  const scope = `team:slack:${installation}`;
  const { action, permission } = reads[view];
  if (
    !isRecord(app) ||
    app.id !== connection ||
    app.service !== "github" ||
    app.scope !== scope ||
    app.status !== "active" ||
    app.authType !== "custom_credential" ||
    app.marketplace !== undefined ||
    typeof app.providerAccountId !== "string" ||
    app.providerAccountId.toLowerCase() !== owner!.toLowerCase() ||
    typeof app.alias !== "string" ||
    !app.alias ||
    app.alias.trim() !== app.alias ||
    !Array.isArray(app.scopes) ||
    !app.scopes.includes(permission) ||
    !app.scopes.every((p) => allowed.has(p))
  )
    throw Error("A read-only GitHub App installation is required");
  const alias = app.alias;
  const input = view === "readme" ? { owner, repo } : { owner, repo, state: "open", perPage: 30 };
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "execute_action",
      arguments: { actionId: action, connectionName: alias, input },
    },
  });
  return {
    scope,
    action,
    body,
    read(result: unknown) {
      if (
        !isRecord(result) ||
        result.ok !== true ||
        !isRecord(result.connection) ||
        result.connection.id !== connection ||
        result.connection.service !== "github" ||
        result.connection.authType !== "custom_credential" ||
        result.connection.connectionName !== alias ||
        !isRecord(result.data)
      )
        throw Error("Unconfirmed GitHub App response");
      return project(view, repository, result.data);
    },
  };
}
function project(view: TeamGitHubRead["view"], repo: string, data: Record<string, unknown>) {
  const url = `https://github.com/${repo.toLowerCase()}/`;
  if (view === "readme") {
    if (
      typeof data.decoded_content !== "string" ||
      typeof data.html_url !== "string" ||
      !data.html_url.toLowerCase().startsWith(url + "blob/")
    )
      throw Error("Unexpected README source");
    return JSON.stringify({
      repository: repo,
      readme: data.decoded_content.slice(0, 32000),
      truncated: data.decoded_content.length > 32000,
    });
  }
  const records = view === "pulls" ? data.pull_requests : data.issues;
  if (!Array.isArray(records) || records.length > 30) throw Error("Invalid GitHub listing");
  const items = records.map((row) => {
    if (
      !isRecord(row) ||
      typeof row.number !== "number" ||
      !Number.isSafeInteger(row.number) ||
      row.number < 1 ||
      typeof row.title !== "string" ||
      typeof row.html_url !== "string" ||
      row.html_url.toLowerCase() !== url + (view === "pulls" ? "pull/" : "issues/") + row.number
    )
      throw Error("Unexpected GitHub item source");
    return { number: row.number, title: row.title.slice(0, 512), url: row.html_url };
  });
  return JSON.stringify({ repository: repo, view, items, firstPageOnly: true });
}
