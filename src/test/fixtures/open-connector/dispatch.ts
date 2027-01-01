import { createHash } from "node:crypto";
import { bindOwnedFiles } from "../../../infrastructure/owned-files.js";
import { mkdtempSync, realpathSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";

function fixtureStateDir(): string {
  const path = mkdtempSync(join(tmpdir(), "mikan-oc-"));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

export function fixtureJournalFiles(dir = fixtureStateDir()) {
  const pin = bindOwnedFiles(realpathSync(dir), [
    {
      ref: "public-mint-intents.json",
      modes: ["read", "writeAtomic"],
      maxBytes: 4 * 1024 * 1024,
    },
    {
      ref: "open-connector-mint-intents.json",
      modes: ["read", "writeAtomic"],
      maxBytes: 4 * 1024 * 1024,
    },
  ]);
  onTestFinished(pin.close);
  return pin.files;
}

export const adminToken = "test-admin-canary";
export const endpoint = "http://127.0.0.1:3737/mcp";
export const ownerA = { id: "account-a", alias: "alice", principal: "alice" };
export const ownerB = { id: "account-b", alias: "default", principal: "bob" };

const root = "/v1/git/github/{connection}/{owner}/{repo}/";
const binary = { schema: { type: "string", format: "binary" } };
export const githubGitSpec = Object.fromEntries(
  ["info/refs", "git-upload-pack", "git-receive-pack"].map((op) => {
    const discovery = op === "info/refs";
    const content = Object.fromEntries(
      (discovery ? ["git-upload-pack", "git-receive-pack"] : [op]).map((service) => [
        `application/x-${service}-${discovery ? "advertisement" : "result"}`,
        binary,
      ]),
    );
    return [root + op, { [discovery ? "get" : "post"]: { responses: { 200: { content } } } }];
  }),
);

interface Call {
  id: number;
  method: string;
  params: {
    name: string;
    arguments: {
      query?: string;
      actionId: string;
      connectionName?: string;
      input?: Record<string, unknown>;
    };
  };
}

interface Policy {
  scope?: string;
  allowConnect?: boolean;
  allowedProxies?: string[];
  allowedTriggers?: string[];
  name: string;
  allowedConnections?: string[];
  allowedActions?: string[];
  blockedActions?: string[];
}

function hash(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

function matches(pattern: string, action: string): boolean {
  if (pattern === "*") return true;
  return pattern.endsWith(".*") ? action.startsWith(pattern.slice(0, -1)) : action === pattern;
}

export function openConnectorFixture(
  independentAuth = true,
  credentials?: { admin: string; nextBearer(): string },
) {
  const replies: Response[] = [];
  let count = 0;
  const accounts = [ownerA, ownerB];
  const settings: {
    independentAuth: boolean;
    output?: unknown;
    scopeOf?(id: string): string | undefined;
    apps?(scope: string): unknown[];
  } = { independentAuth };
  const tokens = new Map<string, Policy & { id: string }>();
  const dispatches: string[] = [];
  const mint = (policy: Policy) => {
    const id = `token-${++count}`;
    const token = credentials?.nextBearer() ?? `oct_runtime-canary-${count}`;
    const record = {
      allowedConnections: [],
      allowedActions: [],
      blockedActions: [],
      allowedProxies: [],
      allowedTriggers: [],
      ...policy,
      id,
    };
    tokens.set(hash(token), record);
    return { token, record };
  };

  const fetch: typeof globalThis.fetch = async (target, init) => {
    const request = new Request(target, init);
    const { pathname } = new URL(request.url);
    const bearer = request.headers.get("authorization")?.slice("Bearer ".length) ?? "";
    if (
      pathname === "/v1/connections" &&
      request.method === "GET" &&
      bearer === (credentials?.admin ?? adminToken)
    )
      return Response.json({ success: true, data: [], meta: {} });
    if (request.method === "GET" && /^\/v1\/providers\/[^/]+\/setup$/.test(pathname)) {
      if (bearer !== (credentials?.admin ?? adminToken)) return new Response(null, { status: 401 });
      const service = pathname.split("/")[3];
      if (!service || service === "not-a-service") return new Response(null, { status: 404 });
      return Response.json({
        success: true,
        data: {
          service,
          auth: [
            {
              type: ["openai", "anthropic", "openrouter", "gemini", "vercel", "metabase"].includes(
                service,
              )
                ? "api_key"
                : "oauth2",
            },
          ],
        },
      });
    }
    if (pathname === "/v1/apps") {
      const policy = tokens.get(hash(bearer));
      if (!policy?.scope || !policy.blockedActions?.includes("*") || policy.allowConnect !== false)
        return new Response(null, { status: 403 });
      return Response.json({ success: true, data: settings.apps?.(policy.scope) ?? [] });
    }
    if (pathname.startsWith("/v1/actions/")) {
      const id = pathname.slice("/v1/actions/".length),
        policy = tokens.get(hash(bearer));
      if (policy?.allowedActions?.length !== 1 || policy.allowedActions[0] !== id)
        return new Response(null, { status: 403 });
      const file =
        id === "sentry.list_organization_integrations"
          ? "sentry-integration-metadata.json"
          : id === "github.get_repository"
            ? "github-repo-metadata.json"
            : id === "github.get_current_user"
              ? "github-self-metadata.json"
              : undefined;
      if (!file) return new Response(null, { status: 404 });
      return Response.json({
        success: true,
        data: JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")),
      });
    }
    if (pathname === "/v1/actions" || pathname.startsWith("/v1/git/"))
      return new Response(null, { status: settings.independentAuth || tokens.size ? 401 : 200 });
    if (pathname.startsWith("/api/")) {
      if (bearer !== (credentials?.admin ?? adminToken)) return new Response(null, { status: 401 });
      if (pathname === "/api/connections" && request.method === "GET") return Response.json([]);
      if (pathname === "/api/runtime-tokens" && request.method === "POST") {
        return Response.json(mint((await request.json()) as Policy), { status: 201 });
      }
      if (pathname === "/api/runtime-tokens" && request.method === "GET") {
        return Response.json([...tokens.values()]);
      }
      for (const [key, record] of tokens) {
        if (pathname === `/api/runtime-tokens/${record.id}` && request.method === "DELETE") {
          tokens.delete(key);
          return Response.json({ id: record.id, revoked: true });
        }
      }
      return new Response(null, { status: 404 });
    }
    if (pathname !== "/mcp" || request.method !== "POST")
      return new Response(null, { status: 405 });
    const policy = tokens.get(hash(bearer));
    if (!policy && (settings.independentAuth || tokens.size))
      return new Response(null, { status: 401 });
    const rpc = (await request.json()) as Call;
    if (policy && rpc.method === "tools/call" && replies.length) return replies.shift()!;
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (rpc.method === "initialize")
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        },
      });
    if (rpc.method === "tools/list")
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          tools: [
            {
              name: "execute_action",
              inputSchema: {
                type: "object",
                properties: {
                  actionId: { type: "string" },
                  connectionName: { type: "string" },
                  input: { type: "object" },
                },
              },
            },
            {
              name: "search_actions",
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
            },
          ],
        },
      });
    const { actionId, connectionName, input } = rpc.params.arguments;
    const payload = (structuredContent: unknown) =>
      Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          structuredContent,
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
        },
      });
    if (rpc.params.name === "search_actions") {
      const query = rpc.params.arguments.query;
      return payload({
        ok: true,
        data:
          query &&
          ["sentry.list_organization_integrations", "github.get_repository"].includes(query) &&
          policy?.allowedActions?.includes(query) &&
          accounts.some((a) => policy.allowedConnections?.includes(a.id))
            ? [{ id: query, available: true }]
            : [],
      });
    }
    const deny = (code: string) => payload({ ok: false, error: { code } });
    if (rpc.method !== "tools/call") return deny("unsupported_fixture_request");
    if (
      ![
        "example.read",
        "example.write",
        "google_cloud.future_write",
        "google_cloud_mcp.list_servers",
        "github.get_current_user",
        "sentry.list_organization_integrations",
      ].includes(actionId)
    )
      return deny("unknown_action");
    if (policy?.blockedActions?.some((pattern) => matches(pattern, actionId)))
      return deny("action_blocked");
    if (
      policy?.allowedActions?.length &&
      !policy.allowedActions.some((pattern) => matches(pattern, actionId))
    ) {
      return deny("action_not_allowed");
    }
    const connection = accounts.find(
      (account) =>
        (account.alias === (connectionName ?? "default") || account.id === connectionName) &&
        (!settings.scopeOf || settings.scopeOf(account.id) === policy?.scope),
    );
    if (
      policy?.allowedConnections?.length &&
      !policy.allowedConnections.includes(connection?.id ?? "")
    ) {
      return deny("connection_not_allowed");
    }
    if (!connection) return deny("credential_not_found");
    if (rpc.params.name === "get_action_guide") return payload({ ok: true, data: { actionId } });
    if (rpc.params.name !== "execute_action") return deny("unsupported_fixture_tool");
    dispatches.push(connection.principal);
    if (actionId === "github.get_current_user") {
      if (
        !input ||
        Object.keys(input).length ||
        !policy?.scope?.startsWith("p2:") ||
        policy.allowedActions?.length !== 1 ||
        policy.allowedConnections?.length !== 1 ||
        policy.allowConnect !== false ||
        policy.allowedProxies?.length !== 0 ||
        policy.allowedTriggers?.length !== 0
      )
        return deny("invalid_policy");
      return payload({
        ok: true,
        executionId: "self",
        auditPersisted: true,
        connection: {
          id: connection.id,
          connectionName: connection.alias,
          authType: "oauth2",
          service: "github",
          profile: { accountId: connection.principal },
          default: false,
        },
        data: settings.output ?? { id: 101, login: connection.principal, type: "User" },
      });
    }
    return payload({
      ok: true,
      data:
        settings.output ??
        (input?.echoSecrets ? [adminToken, bearer] : { principal: connection.principal }),
    });
  };
  return { fetch, mint, dispatches, settings, accounts, replies };
}

export async function rawAction(
  fetch: typeof globalThis.fetch,
  token: string,
  args: Record<string, unknown>,
) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "execute_action", arguments: args },
    }),
  });
  if (!response.ok) return response.status;
  const reply = (await response.json()) as { result: { structuredContent: unknown } };
  return reply.result.structuredContent;
}
