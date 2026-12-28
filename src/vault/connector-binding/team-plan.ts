import { isRecord } from "../../unknown-values.js";

interface TeamCall {
  scope: string;
  connection: string;
  action: string;
  input: object;
  render(data: Record<string, unknown>): string;
}
type TeamProvider =
  | { service: "github"; owner: string; permission: string; allowed: ReadonlySet<string> }
  | { service: "metabase" };
export function teamPlan(app: unknown, plan: TeamCall & TeamProvider) {
  const { scope, connection, service, action, input, render } = plan;
  const github = service === "github";
  const authType = github ? "custom_credential" : "api_key";
  if (
    !isRecord(app) ||
    app.id !== connection ||
    app.service !== service ||
    app.scope !== scope ||
    app.status !== "active" ||
    app.authType !== authType ||
    app.marketplace !== undefined ||
    (github &&
      (typeof app.providerAccountId !== "string" ||
        app.providerAccountId.toLowerCase() !== plan.owner.toLowerCase())) ||
    typeof app.alias !== "string" ||
    !app.alias ||
    app.alias.trim() !== app.alias ||
    (github &&
      (!Array.isArray(app.scopes) ||
        !app.scopes.includes(plan.permission) ||
        !app.scopes.every((p) => plan.allowed.has(p))))
  )
    throw Error(
      github
        ? "A read-only GitHub App installation is required"
        : "A team-scoped Metabase API key connection is required",
    );
  const alias = app.alias;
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
        result.connection.service !== service ||
        result.connection.authType !== authType ||
        result.connection.connectionName !== alias ||
        !isRecord(result.data)
      )
        throw Error(github ? "Unconfirmed GitHub App response" : "Unconfirmed Metabase response");
      return render(result.data);
    },
  };
}
