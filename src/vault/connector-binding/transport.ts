import { mediaType } from "../../media-type.js";
import { createParser } from "eventsource-parser";
import { githubGitRoute, gitRename } from "../../github-smart-http.js";
import type { TeamGitHubRead, TeamMetabaseCall } from "./types.js";
import { teamAction } from "./team-github.js";
import { teamMetabasePlan } from "./team-metabase.js";
import { randomUUID } from "node:crypto";
import { isRecord } from "../../unknown-values.js";
import { isHttpsOrLoopbackUrl } from "../private-database.js";
import { MintJournalFailure } from "../startup-diagnostic.js";
import { isTokenId, mintJournal } from "./journal.js";

interface ConnectorEndpoint {
  endpoint: string;
  adminToken: string;
  fetch?: typeof globalThis.fetch;
}

interface PrepareOpenConnectorOptions extends ConnectorEndpoint {
  issuerIdentity: string;
  journalFiles: Parameters<typeof mintJournal>[0];
  publicJournalFiles?: Parameters<typeof mintJournal>[0];
}

export const googleCloudService = "google_cloud";
const deploymentBrand = Symbol("OpenConnector deployment");
export type ConnectorDeployment = Readonly<{
  localOAuthServices(signal?: AbortSignal): Promise<string[]>;
  enrollment(service: string): Promise<unknown[]>;
  [deploymentBrand]: true;
  githubSmartHttp: boolean;
  cloudDownloads: boolean;
  readTeamGitHub(request: TeamGitHubRead): Promise<string>;
  callTeamMetabase(request: TeamMetabaseCall): Promise<string>;
}>;
const deployments = new WeakMap<ConnectorDeployment, Awaited<ReturnType<typeof startDeployment>>>();
const authProbe = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

const MAX_REPLY_BYTES = 4 * 1024 * 1024;

const requireDenied = (response: Response) => {
  void response.body?.cancel().catch(() => undefined);
  if (response.status !== 401) throw Error("OpenConnector runtime authentication is not enforced");
};

function safeOwnerReply(admin: string, bytes: Buffer, bearer: string) {
  const text = bytes
    .toString()
    .replace(/\\u([0-9a-f]{4})/gi, (_match, digits: string) =>
      String.fromCharCode(parseInt(digits, 16)),
    );
  return !text.includes(admin) && !text.includes(bearer);
}
function mcpHeaders(token?: string) {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-03-26",
  });
  if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
  return headers;
}
function connectorEndpoint(options: ConnectorEndpoint) {
  const { endpoint, adminToken, fetch: fetchFn = globalThis.fetch } = options;
  const url = URL.parse(endpoint);
  if (
    !adminToken.trim() ||
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !isHttpsOrLoopbackUrl(url)
  ) {
    throw new Error("Invalid OpenConnector deployment configuration");
  }

  if (url.pathname !== "/mcp") throw new Error("OpenConnector endpoint must target /mcp");
  const origin = url.origin;
  const runtimeUrl = url;

  async function request(
    target: URL,
    init: RequestInit,
    operation: string,
    redirect: "manual" | "error" = "error",
  ): Promise<Response> {
    try {
      init.signal?.throwIfAborted();
      const result = fetchFn(target, { ...init, redirect });
      return init.signal && (init.method === "GET" || init.body === authProbe)
        ? await waitForInspection(result, init.signal)
        : await result;
    } catch {
      init.signal?.throwIfAborted();
      throw new Error(`OpenConnector ${operation} failed`);
    }
  }

  function admin(method: string, path: string, body?: object, signal?: AbortSignal) {
    return request(
      new URL(path, origin),
      {
        method,
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
          : AbortSignal.timeout(10_000),
      },
      "token administration",
    );
  }

  function mcpRequest(body: string, signal: AbortSignal, operation: string, token?: string) {
    return request(
      runtimeUrl,
      { method: "POST", headers: mcpHeaders(token), body, signal },
      operation,
    );
  }

  return {
    url: url.href,
    admin,
    safeOwnerReply: safeOwnerReply.bind(null, adminToken),
    runtime(path: string, init: RequestInit) {
      return request(new URL(path, origin), init, "GitHub forwarding", "manual");
    },
    async checkAuthentication(signal?: AbortSignal) {
      const timeout = AbortSignal.timeout(10000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      for (const token of [undefined, `oct_invalid-${randomUUID()}`]) {
        requireDenied(await mcpRequest(authProbe, stop, "runtime authentication probe", token));
      }
    },
    mcp(token: string, body: string, signal?: AbortSignal) {
      const timeout = AbortSignal.timeout(120_000);
      return mcpRequest(
        body,
        signal ? AbortSignal.any([signal, timeout]) : timeout,
        "MCP request",
        token,
      );
    },
  };
}

const schemaField = (value: unknown, key: string) => (isRecord(value) ? value[key] : undefined);
async function detectContracts(endpoint: Endpoint) {
  try {
    const res = await endpoint.admin("GET", "/openapi.json");
    if (!res.ok) {
      await res.body?.cancel();
      return;
    }
    const paths = schemaField(JSON.parse(await boundedReply(res)), "paths");
    const git = advertisesGithubGit(paths, "{service}")
      ? "provider"
      : advertisesGithubGit(paths, "github")
        ? "legacy"
        : undefined;
    const downloads =
      [
        "/v1/download/{service}/{connection}/{path}",
        "get",
        "responses",
        "200",
        "content",
        "application/octet-stream",
        "schema",
        "format",
      ].reduce<unknown>(schemaField, paths) === "binary";
    return { git, downloads };
  } catch {
    return;
  }
}
function advertisesGithubGit(paths: unknown, servicePath: "{service}" | "github") {
  return ["git-upload-pack", "git-receive-pack"].every((service) =>
    [true, false].every((discovery) => {
      const path = `/v1/git/${servicePath}/{connection}/{owner}/{repo}/${discovery ? "info/refs" : service}`;
      const type = `application/x-${service}-${discovery ? "advertisement" : "result"}`;
      return (
        [
          path,
          discovery ? "get" : "post",
          "responses",
          "200",
          "content",
          type,
          "schema",
          "format",
        ].reduce<unknown>(schemaField, paths) === "binary"
      );
    }),
  );
}
async function boundedBytes(response: Response, limit: number, signal?: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  let size = 0;
  const chunks: Uint8Array[] = [];
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (signal?.aborted) cancel();
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) {
        cancel();
        throw new Error("OpenConnector response is too large");
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

async function boundedReply(response: Response) {
  return (await boundedBytes(response, MAX_REPLY_BYTES)).toString();
}
function singleEvent(text: string) {
  let payload: string | undefined;
  const parser = createParser({
    onEvent({ data }) {
      if (payload !== undefined) throw Error("Multiple OpenConnector events");
      payload = data;
    },
  });
  parser.feed(text + "\n\n");
  if (payload === undefined) throw Error("Missing OpenConnector event");
  return payload;
}
async function json(
  response: Response,
  operation: string,
  limit = MAX_REPLY_BYTES,
  signal?: AbortSignal,
  parse: (wire: string) => unknown = JSON.parse,
): Promise<unknown> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`OpenConnector ${operation} failed (HTTP ${response.status})`);
  }
  try {
    const text = (await boundedBytes(response, limit, signal)).toString();
    const sse = mediaType(response.headers.get("content-type"))?.essence === "text/event-stream";
    return parse(sse ? singleEvent(text) : text);
  } catch {
    throw new Error(`OpenConnector ${operation} failed`);
  }
}

function sameStrings(value: unknown, expected: readonly string[]): boolean {
  return (
    Array.isArray(value) &&
    value.length === expected.length &&
    expected.every((item, i) => item === value[i])
  );
}

function rpcResult(reply: unknown) {
  if (
    !isRecord(reply) ||
    reply.jsonrpc !== "2.0" ||
    reply.id !== 1 ||
    Object.hasOwn(reply, "error") ||
    !isRecord(reply.result) ||
    Object.hasOwn(reply.result, "error")
  )
    throw new Error("OpenConnector MCP request failed");
  return reply.result;
}
type Endpoint = ReturnType<typeof connectorEndpoint>;
type Journal = ReturnType<typeof mintJournal>;

async function readInventory(
  endpoint: Endpoint,
  path: string,
  operation: string,
  signal?: AbortSignal,
) {
  try {
    return await json(
      await endpoint.admin("GET", path, undefined, signal),
      operation,
      MAX_REPLY_BYTES,
      signal,
    );
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}
async function tokenInventory(endpoint: Endpoint, signal?: AbortSignal) {
  const tokens = await readInventory(endpoint, "/api/runtime-tokens", "token inventory", signal);
  if (!Array.isArray(tokens)) throw new Error("OpenConnector returned an invalid token inventory");
  return tokens.map((token: unknown) => {
    if (
      !isRecord(token) ||
      !isTokenId(token.id) ||
      typeof token.name !== "string" ||
      !Array.isArray(token.allowedConnections)
    ) {
      throw new Error("OpenConnector returned an invalid token inventory");
    }
    return {
      record: { ...token, lastUsedAt: undefined },
      id: token.id,
      name: token.name,
    };
  });
}

async function revokeToken(endpoint: Endpoint, id: string, bearer?: string): Promise<void> {
  const response = await endpoint.admin("DELETE", `/api/runtime-tokens/${id}`);
  if (response.status === 404) {
    if (response.body) void response.body.cancel().catch(() => undefined);
  } else {
    const receipt = await json(response, "token revocation");
    if (!isRecord(receipt) || receipt.id !== id || receipt.revoked !== true)
      throw Error("OpenConnector did not confirm token revocation");
  }
  if (bearer) requireDenied(await endpoint.mcp(bearer, authProbe, AbortSignal.timeout(10000)));
  else if ((await tokenInventory(endpoint)).some((token) => token.id === id))
    throw Error("OpenConnector retained a revoked token");
}

interface MintRecovery {
  endpoint: Endpoint;
  journal: Journal;
  tokens: Awaited<ReturnType<typeof tokenInventory>>;
}

async function reconcileMint(
  { endpoint, journal, tokens }: MintRecovery,
  name: string,
  knownId: string | null,
): Promise<boolean> {
  const matches = tokens.filter((token) => token.id === knownId || token.name === name);
  if (matches.length > 1)
    throw new Error("OpenConnector mint intent matches multiple token records");
  const match = matches[0];
  if (match && (match.name !== name || (knownId !== null && match.id !== knownId)))
    throw Error("OpenConnector mint identity changed");
  if (!match && !knownId) return false;
  if (match) {
    journal.record(name, match.id);
    await revokeToken(endpoint, match.id);
  }
  journal.forget(name);
  return true;
}

async function reconcileMints(endpoint: Endpoint, journal: Journal): Promise<void> {
  if (!journal.entries().length) return;
  const tokens = await tokenInventory(endpoint);
  let unresolved = false;
  for (const [name, knownId] of journal.entries()) {
    if (!(await reconcileMint({ endpoint, journal, tokens }, name, knownId))) unresolved = true;
  }
  if (unresolved) throw new Error("OpenConnector has an unresolved mint intent");
}

type MintAction =
  | { downloadConnection: string }
  | { teamConnection: string; action: string }
  | { githubConnection: string; access: "api" | "git" | "git-push" }
  | { discover: true }
  | { ownerConnections: readonly string[] };
function mintPolicy(action: MintAction, ownerScope: string, name: string) {
  if ("downloadConnection" in action)
    return {
      name,
      scope: ownerScope,
      allowConnect: false,
      allowedConnections: [action.downloadConnection],
      allowedActions: [],
      blockedActions: ["*"],
      allowedProxies: [`download:${googleCloudService}`],
      allowedTriggers: [],
    };
  if ("teamConnection" in action)
    return {
      name,
      scope: ownerScope,
      allowConnect: false,
      allowedConnections: [action.teamConnection],
      allowedActions: [action.action],
      blockedActions: [],
      allowedProxies: [],
      allowedTriggers: [],
    };
  if ("ownerConnections" in action || "discover" in action) {
    if (
      !/^p2:[a-f0-9]{64}$/.test(ownerScope) ||
      ("ownerConnections" in action && !action.ownerConnections.length)
    )
      throw Error("Invalid owner MCP scope");
    return {
      name,
      scope: ownerScope,
      allowConnect: false,
      allowedConnections: "discover" in action ? [] : action.ownerConnections,
      allowedActions: [],
      blockedActions: "discover" in action ? ["*"] : [`${googleCloudService}.*`],
      allowedProxies: [],
      allowedTriggers: [],
    };
  }
  return {
    name,
    scope: ownerScope,
    allowConnect: false,
    allowedConnections: [action.githubConnection],
    allowedActions: [],
    blockedActions: ["*"],
    allowedProxies:
      action.access === "api"
        ? ["github"]
        : action.access === "git-push"
          ? ["github", "github-git", "github-git-push"]
          : ["github", "github-git"],
    allowedTriggers: [],
  };
}
function ownerPost(endpoint: Endpoint, token: string) {
  return async (body: string, signal: AbortSignal) => {
    const response = await endpoint.mcp(token, body, signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw Error("Owner MCP request failed");
    }
    const bytes = await boundedBytes(response, MAX_REPLY_BYTES, signal);
    if (!endpoint.safeOwnerReply(bytes, token)) throw Error("Unsafe issuer reply");
    const sse = mediaType(response.headers.get("content-type"))?.essence === "text/event-stream";
    return new Response(bytes.byteLength ? new Uint8Array(bytes) : null, {
      status: response.status,
      headers: { "content-type": sse ? "text/event-stream" : "application/json" },
    });
  };
}
function ownerInventory(endpoint: Endpoint, token: string, ownerScope: string) {
  return {
    async discover() {
      const stop = AbortSignal.timeout(10000);
      const apps = await json(
        await endpoint.runtime("/v1/apps", {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          signal: stop,
        }),
        "owner app discovery",
        MAX_REPLY_BYTES,
        stop,
      );
      if (!isRecord(apps) || apps.success !== true || !Array.isArray(apps.data))
        throw Error("Invalid owner app discovery");
      return apps.data.flatMap((app: unknown) =>
        isRecord(app) &&
        app.status === "active" &&
        (app.scope === ownerScope || (app.scope === undefined && app.authType === "no_auth")) &&
        typeof app.id === "string" &&
        app.id &&
        typeof app.service === "string"
          ? [
              {
                id: app.id,
                service: app.service,
                alias:
                  app.scope === ownerScope &&
                  app.authType === "oauth2" &&
                  typeof app.alias === "string" &&
                  app.alias.trim() === app.alias
                    ? app.alias
                    : undefined,
              },
            ]
          : [],
      );
    },
  };
}
async function mintScopedToken(
  endpoint: Endpoint,
  journal: Journal,
  action: MintAction,
  ownerScope: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const name = `mikan-${"teamConnection" in action ? "public" : "dm"}:${randomUUID()}`;
  const policy = mintPolicy(action, ownerScope, name);
  journal.record(name, null);
  let knownId: string | undefined;
  const revoke = async (id: string, bearer?: string) => {
    await revokeToken(endpoint, id, bearer);
    journal.forget(name);
  };
  try {
    const created = await json(
      await endpoint.admin("POST", "/api/runtime-tokens", policy, signal),
      "token creation",
      MAX_REPLY_BYTES,
      AbortSignal.timeout(10_000),
    );
    const record = isRecord(created) && isRecord(created.record) ? created.record : undefined;
    const id = record?.name === name && isTokenId(record.id) ? record.id : undefined;
    const token = isRecord(created) && typeof created.token === "string" ? created.token : "";
    knownId = id;
    if (id) journal.record(name, id);
    signal?.throwIfAborted();
    if (
      !id ||
      !record ||
      record.scope !== policy.scope ||
      (record.allowConnect !== undefined && record.allowConnect !== false) ||
      !sameStrings(record.blockedActions, policy.blockedActions) ||
      !/^oct_[A-Za-z0-9_-]+$/.test(token) ||
      !sameStrings(record.allowedConnections, policy.allowedConnections) ||
      !sameStrings(record.allowedActions, policy.allowedActions) ||
      !sameStrings(record.allowedProxies, policy.allowedProxies) ||
      !sameStrings(record.allowedTriggers, [])
    ) {
      throw new Error("OpenConnector did not issue the requested scoped token");
    }
    const probeTimeout = AbortSignal.timeout(10_000);
    const probeSignal = signal ? AbortSignal.any([signal, probeTimeout]) : probeTimeout;
    const probe = await json(
      await endpoint.mcp(token, authProbe, probeSignal),
      "scoped authentication probe",
      MAX_REPLY_BYTES,
      probeSignal,
    );
    const listed = rpcResult(probe);
    if ((listed.isError !== undefined && listed.isError !== false) || !Array.isArray(listed.tools))
      throw Error("OpenConnector did not accept the scoped runtime token");
    await endpoint.checkAuthentication(signal);
    signal?.throwIfAborted();
    return {
      record,
      ownerPost: ownerPost(endpoint, token),
      ...ownerInventory(endpoint, token, ownerScope),
      revoke: () => revoke(id, token),
      download: (path: string, requestSignal: AbortSignal) =>
        endpoint.runtime(path, {
          method: "GET",
          signal: requestSignal,
          headers: { Authorization: `Bearer ${token}`, "Accept-Encoding": "identity" },
        }),
      github: (options: GithubSnapshot) => githubRequest(endpoint, token, options),
    };
  } catch (error) {
    const cleanup = knownId
      ? revoke(knownId).then(() => true)
      : tokenInventory(endpoint).then((tokens) =>
          reconcileMint({ endpoint, journal, tokens }, name, null),
        );
    if (!(await cleanup.catch(() => false))) {
      throw new Error("OpenConnector mint failed and issuer revocation is unconfirmed", {
        cause: error,
      });
    }
    signal?.throwIfAborted();
    throw error;
  }
}

function waitForInspection<T>(result: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    result.finally(() => signal.removeEventListener("abort", abort)).then(resolve, reject);
  });
}
async function prepareJournals(options: PrepareOpenConnectorOptions, endpoint: Endpoint) {
  if (!options.issuerIdentity?.trim()) throw Error("Missing attested issuer identity");
  const journal = mintJournal(options.journalFiles, endpoint.url, options.issuerIdentity);
  const publicJournal =
    options.publicJournalFiles &&
    mintJournal(options.publicJournalFiles, endpoint.url, options.issuerIdentity, "public");
  try {
    await reconcileMints(endpoint, journal);
    if (publicJournal) await reconcileMints(endpoint, publicJournal);
  } catch {
    throw new MintJournalFailure("reconcile", "OpenConnector has an unresolved mint intent");
  }
  await endpoint.checkAuthentication();
  return { journal, publicJournal };
}
interface TeamAccess {
  connection: string;
  current(): boolean;
  signal: AbortSignal;
}
interface TeamPlan {
  scope: string;
  action: string;
  body: string;
  read(result: unknown): string;
  refusal?(result: unknown): string;
}
interface TeamAction {
  endpoint: Endpoint;
  journal: Journal | undefined;
  request: TeamAccess;
  service: string;
  timeoutMs: number;
  plan(app: unknown): TeamPlan;
}
async function runTeamAction({ endpoint, journal, request, service, timeoutMs, plan }: TeamAction) {
  if (!journal || !request.current() || !isTokenId(request.connection))
    throw Error(`Team ${service} is unavailable`);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]);
  const lookup = async () => {
    const detail = await readInventory(
      endpoint,
      `/v1/connections/by-id/${request.connection}`,
      `${service} connection lookup`,
      signal,
    );
    if (schemaField(detail, "success") !== true) throw Error(`${service} connection lookup failed`);
    return plan(schemaField(detail, "data"));
  };
  const planned = await lookup();
  if (!request.current()) throw Error("Channel access retired");
  const token = await mintScopedToken(
    endpoint,
    journal,
    { teamConnection: request.connection, action: planned.action },
    planned.scope,
    signal,
  );
  try {
    if (!request.current()) throw Error("Channel access retired");
    const reply = await token.ownerPost(planned.body, signal);
    const result = rpcResult(await json(reply, `team ${service}`, MAX_REPLY_BYTES, signal));
    if ((result.isError && !planned.refusal) || !request.current())
      throw Error(`${service} read unavailable`);
    const output =
      result.isError && planned.refusal
        ? planned.refusal(result.structuredContent)
        : planned.read(result.structuredContent);
    if ((await lookup()).body !== planned.body || !request.current())
      throw Error(`${service} connection changed`);
    return output;
  } finally {
    await token.revoke();
  }
}
async function startDeployment(options: PrepareOpenConnectorOptions) {
  const endpoint = connectorEndpoint(options);
  const { journal, publicJournal } = await prepareJournals(options, endpoint);
  const contracts = await detectContracts(endpoint);
  const gitContract = contracts?.git;
  return {
    githubSmartHttp: gitContract !== undefined,
    readTeamGitHub: (request: TeamGitHubRead) =>
      runTeamAction({
        endpoint,
        journal: publicJournal,
        request,
        service: "GitHub",
        timeoutMs: 30000,
        plan: (app) => teamAction(request, app),
      }),
    async callTeamMetabase(request: TeamMetabaseCall) {
      const plan = teamMetabasePlan(request);
      return runTeamAction({
        endpoint,
        journal: publicJournal,
        request,
        service: "Metabase",
        timeoutMs: 90000,
        plan,
      });
    },
    async localOAuthServices(signal = AbortSignal.timeout(10000)) {
      const reply = await endpoint.admin("GET", "/api/oauth/configs", undefined, signal);
      const configs = await json(reply, "OAuth services", MAX_REPLY_BYTES, signal);
      if (!Array.isArray(configs)) throw Error("Invalid OAuth services");
      return configs
        .flatMap((config: unknown) =>
          isRecord(config) &&
          config.configured === true &&
          isRecord(config.oauthSource) &&
          config.oauthSource.mode === "local" &&
          Array.isArray(config.missingFields) &&
          !config.missingFields.length &&
          typeof config.service === "string" &&
          !config.service.includes(options.adminToken) &&
          /^[a-zA-Z0-9_-]{1,256}$/.test(config.service)
            ? [config.service]
            : [],
        )
        .toSorted();
    },
    async enrollment(service: string) {
      if (!/^[a-zA-Z0-9_-]{1,256}$/.test(service)) throw Error("Invalid provider name");
      const signal = AbortSignal.timeout(10000);
      const reply = await endpoint.admin(
        "GET",
        `/v1/providers/${service}/setup`,
        undefined,
        signal,
      );
      if (reply.status === 404) {
        await reply.body?.cancel();
        return [];
      }
      const envelope = await json(reply, "provider setup", MAX_REPLY_BYTES, signal);
      const data = schemaField(envelope, "data");
      if (
        schemaField(envelope, "success") !== true ||
        !isRecord(data) ||
        data.service !== service ||
        !Array.isArray(data.auth)
      )
        throw Error("Invalid provider setup");
      return data.auth.map((a: unknown) => schemaField(a, "type"));
    },
    async ownerApps(scope: string) {
      const reader = await mintScopedToken(endpoint, journal, { discover: true }, scope);
      try {
        return await reader.discover();
      } finally {
        await reader.revoke();
      }
    },
    mintGithub(forward: GithubSnapshot) {
      const { connection, operation } = forward;
      const push = gitContract === "provider" && operation?.service === "git-receive-pack";
      const access = operation ? (push ? "git-push" : "git") : "api";
      return mintScopedToken(
        endpoint,
        journal,
        { githubConnection: connection.id, access },
        connection.scope,
      );
    },
    downloads: contracts?.downloads === true,
    mintDownload: (id: string, scope: string) =>
      mintScopedToken(endpoint, journal, { downloadConnection: id }, scope),
    mintOwner: (ids: readonly string[], scope: string) =>
      mintScopedToken(endpoint, journal, { ownerConnections: ids }, scope),
  };
}

function selectGitHubConnection(body: string, alias: string | undefined) {
  if (!alias) return body;
  const rpc: unknown = JSON.parse(body);
  if (!isRecord(rpc) || rpc.method !== "tools/call" || !isRecord(rpc.params)) return body;
  const { name, arguments: args } = rpc.params;
  if (
    (name !== "get_action_guide" && name !== "execute_action") ||
    !isRecord(args) ||
    typeof args.actionId !== "string" ||
    !args.actionId.startsWith("github.") ||
    Object.hasOwn(args, "connectionName")
  )
    return body;
  args.connectionName = alias;
  return JSON.stringify(rpc);
}

export async function bindOwnerMcp(
  deployment: ConnectorDeployment,
  scope: string,
  current: () => boolean,
  stop: AbortSignal,
  eligible: (
    apps: readonly { id: string; service: string }[],
    signal: AbortSignal,
  ) => readonly string[] | undefined | Promise<readonly string[] | undefined>,
) {
  const runtime = deployments.get(deployment);
  if (!runtime || !current()) return;
  const apps = await runtime.ownerApps(scope);
  const ownerConnections = current() && (await eligible(apps, stop));
  if (!ownerConnections || !ownerConnections.length || !current()) return;
  const github = apps.filter(
    (app) => app.service === "github" && ownerConnections.includes(app.id),
  );
  const alias = github.length === 1 ? github[0]?.alias : undefined;
  const token = await runtime.mintOwner(ownerConnections, scope);
  if (!current()) {
    await token.revoke();
    return;
  }
  return {
    revoke: token.revoke,
    async post(body: string, caller?: AbortSignal) {
      const signal = AbortSignal.any([stop, ...(caller ? [caller] : [])]);
      signal.throwIfAborted();
      const allowed = current() && (await eligible(apps, signal));
      if (!current() || !allowed || !ownerConnections.every((id) => allowed.includes(id)))
        throw Error("Owner MCP work retired");
      const response = await token.ownerPost(selectGitHubConnection(body, alias), signal);
      if (!current()) throw Error("Owner MCP work retired");
      return response;
    },
  };
}

interface ComputerGithubForward {
  deployment: ConnectorDeployment;
  connection: { id: string; scope: string; alias: string; service: string; principal: string };
  current(): boolean;
  verify(): Promise<boolean>;
  route: "git" | "api";
  request: {
    method: string;
    path: string;
    body: Buffer;
    protocol?: string;
    headers?: Record<string, string>;
    signal: AbortSignal;
    submitted?(): void;
    trackRevoke?(revoke: () => Promise<void>): () => void;
    beforeSend?(): Promise<boolean>;
  };
}
interface GithubReply {
  status: number;
  body: Buffer;
  contentType?: string;
  headers?: Record<string, string>;
  stream?: AsyncIterable<Uint8Array>;
  cancel?(): void;
}
const maxGithubReply = 16 * 1024 * 1024;
const forwardedReplyHeaders =
  /^(?:content-type|link|retry-after|x-(?:accepted-)?oauth-scopes|x-github-(?:request-id|media-type)|x-ratelimit-[a-z]+)$/;
function replyHeaders(value: unknown) {
  const kept: Record<string, string> = {};
  if (isRecord(value))
    for (const [name, text] of Object.entries(value))
      if (typeof text === "string" && forwardedReplyHeaders.test(name)) kept[name] = text;
  return kept;
}
function isJsonObject(text: string) {
  try {
    return isRecord(JSON.parse(text));
  } catch {
    return false;
  }
}
function githubFailure(status: number, message: string, headers?: unknown) {
  return {
    status,
    body: Buffer.from(isJsonObject(message) ? message : JSON.stringify({ message })),
    headers: { ...replyHeaders(headers), "content-type": "application/json" },
  };
}
function githubSnapshot(input: ComputerGithubForward) {
  const snapshot = { ...input };
  const request = { ...snapshot.request };
  const connection = { ...snapshot.connection };
  const operation =
    snapshot.route === "git" ? githubGitRoute(request.method, request.path) : undefined;
  if (
    snapshot.route === "git" &&
    (!operation || operation.path !== request.path || !/^[\w-]+$/.test(connection.id))
  )
    throw Error("Unsupported Git request");
  return { ...snapshot, connection, request, operation };
}
type GithubSnapshot = ReturnType<typeof githubSnapshot>;
async function* bodyKeepingResponseReachable(response: Response) {
  if (response.body) yield* response.body;
}
async function gitRequest(
  endpoint: Endpoint,
  headers: Headers,
  forward: GithubSnapshot,
): Promise<GithubReply> {
  const { connection, request } = forward;
  const { path, method, body, signal: abort } = request;
  const operation = forward.operation;
  if (!operation) throw Error("Unsupported Git request");
  const { service, discovery } = operation;
  if (!discovery) headers.set("content-type", `application/x-${service}-request`);
  if (request.protocol) headers.set("git-protocol", request.protocol);
  request.submitted?.();
  const res = await endpoint.runtime(`/v1/git/github/${connection.id}${path}`, {
    method,
    headers,
    body: !discovery ? new Uint8Array(body) : undefined,
    signal: abort,
  });
  if (res.status !== 200) {
    await res.body?.cancel();
    const location = gitRename(
      res.headers.get("location") ?? "",
      `/v1/git/github/${connection.id}`,
      operation,
    );
    return {
      status: res.status,
      body: Buffer.alloc(0),
      headers: location ? { location } : undefined,
    };
  }
  const type = `application/x-${service}-${discovery ? "advertisement" : "result"}`;
  if (res.headers.get("content-type") !== type) {
    await res.body?.cancel();
    throw Error("Invalid Git response type");
  }
  if (!discovery && service === "git-upload-pack" && res.body)
    return {
      status: 200,
      contentType: type,
      body: Buffer.alloc(0),
      stream: bodyKeepingResponseReachable(res),
    };
  return {
    status: 200,
    contentType: type,
    body: await boundedBytes(res, discovery ? 64 * 1024 * 1024 : MAX_REPLY_BYTES),
  };
}
async function githubRequest(
  endpoint: Endpoint,
  token: string,
  forward: GithubSnapshot,
): Promise<GithubReply> {
  const { connection, route, request } = forward;
  const { path, method, body, signal } = request;
  const headers = new Headers({ authorization: `Bearer ${token}` });
  const abort = signal;
  if (route === "git") return gitRequest(endpoint, headers, forward);
  if (!path.startsWith("/") || path.startsWith("//") || /[\\#\s]/.test(path))
    throw Error("Unsupported API path");
  headers.set("x-oo-connector-app-id", connection.id);
  headers.set("content-type", "application/json");
  let content: unknown;
  if (body.length)
    try {
      content = JSON.parse(body.toString());
    } catch {
      return githubFailure(415, "Only JSON request bodies are supported here.");
    }
  const payload = JSON.stringify({
    method,
    endpoint: path,
    headers: request.headers,
    body: content,
  });
  request.submitted?.();
  const response = await endpoint.runtime("/v1/proxy/github", {
    headers,
    method: "POST",
    body: payload,
    signal: abort,
  });
  if (!response.ok) {
    if (
      response.status < 400 ||
      mediaType(response.headers.get("content-type"))?.essence !== "application/json"
    ) {
      await response.body?.cancel();
      return { status: response.status, body: Buffer.alloc(0) };
    }
    const envelope: unknown = JSON.parse(await boundedReply(response));
    const data = isRecord(envelope) && envelope.success === false ? envelope.data : undefined;
    if (!isRecord(data) || typeof data.status !== "number" || !isRecord(envelope))
      return { status: response.status, body: Buffer.alloc(0) };
    return githubFailure(
      data.status,
      typeof envelope.message === "string" ? envelope.message : "GitHub refused the request.",
      data.headers,
    );
  }
  if (Number(response.headers.get("content-length") ?? 0) > maxGithubReply) {
    await response.body?.cancel();
    return githubFailure(422, "GitHub's reply is too large to pass through here.");
  }
  const result = await json(response, "GitHub response", maxGithubReply);
  if (
    !isRecord(result) ||
    result.success !== true ||
    !isRecord(result.data) ||
    typeof result.data.status !== "number"
  )
    throw Error("Invalid GitHub reply");
  const { data, status, bodyEncoding } = result.data;
  const kept = replyHeaders(result.data.headers);
  const subtype = mediaType(kept["content-type"])?.subtype;
  const reply =
    typeof data === "string" && bodyEncoding === "base64"
      ? Buffer.from(data, "base64")
      : typeof data === "string" && subtype !== "json" && !subtype?.endsWith("+json")
        ? Buffer.from(data)
        : Buffer.from(data === null ? "" : (JSON.stringify(data) ?? ""));
  return { status, body: reply, headers: kept };
}
export async function forwardComputerGithub(input: ComputerGithubForward): Promise<GithubReply> {
  const options = githubSnapshot(input);
  const { deployment, connection, current, request } = options;
  const runtime = deployments.get(deployment);
  const live = () => !request.signal.aborted && current();
  if (!runtime || !deployment.githubSmartHttp || connection.service !== "github" || !live())
    throw Error("No current GitHub computer");
  const mint = runtime.mintGithub(options);
  const stop = new AbortController();
  const lifetime = AbortSignal.any([request.signal, stop.signal]);
  const idle = setTimeout(() => stop.abort(), 120_000);
  let deleting: Promise<void> | undefined;
  const revoke = () => (deleting ??= mint.then((token) => token.revoke()));
  const untrack = request.trackRevoke?.(revoke);
  const finish = async () => {
    clearTimeout(idle);
    lifetime.removeEventListener("abort", retire);
    await revoke();
    untrack?.();
  };
  function retire() {
    void finish().catch(() => undefined);
  }
  async function* transfer(stream: AsyncIterable<Uint8Array>) {
    try {
      for await (const chunk of stream) {
        if (!live()) throw Error("GitHub computer grant changed");
        idle.refresh();
        yield chunk;
      }
    } finally {
      await finish().catch(() => undefined);
    }
  }
  let streaming = false;
  lifetime.addEventListener("abort", retire, { once: true });
  try {
    const token = await mint;
    lifetime.throwIfAborted();
    if (!(await options.verify())) return { status: 401, body: Buffer.alloc(0) };
    if ((request.beforeSend && !(await request.beforeSend())) || !live())
      throw Error("GitHub computer changed before dispatch");
    lifetime.throwIfAborted();
    const reply = await token.github({ ...options, request: { ...request, signal: lifetime } });
    if (!live()) throw Error("GitHub computer grant changed");
    if (!reply.stream) return reply;
    streaming = true;
    return { ...reply, stream: transfer(reply.stream), cancel: () => stop.abort() };
  } finally {
    if (!streaming) await finish();
  }
}
export async function prepareOpenConnector(
  options: PrepareOpenConnectorOptions,
): Promise<ConnectorDeployment> {
  const runtime = await startDeployment(options);
  const deployment: ConnectorDeployment = Object.freeze({
    [deploymentBrand]: true as const,
    localOAuthServices: runtime.localOAuthServices,
    enrollment: runtime.enrollment,
    githubSmartHttp: runtime.githubSmartHttp,
    cloudDownloads: runtime.downloads,
    readTeamGitHub: runtime.readTeamGitHub,
    callTeamMetabase: runtime.callTeamMetabase,
  });
  deployments.set(deployment, runtime);
  return deployment;
}

interface CloudDownload {
  maxBytes: number;
  deployment: ConnectorDeployment;
  connection: { service: typeof googleCloudService; id: string; scope: string };
  segments: readonly string[];
  verify(scope: string, id: string): Promise<boolean>;
  current(): boolean;
  signal: AbortSignal;
  trackRevoke(revoke: () => Promise<void>): () => void;
  write(chunk: Uint8Array, signal: AbortSignal): Promise<void>;
}
function validDownloadPart(part: string, i: number, parts: string[]): boolean {
  if (typeof part !== "string") return false;
  if (/^[a-zA-Z0-9._@+-]+$/.test(part)) return part !== "." && part !== "..";
  if (i !== parts.length - 1) return false;
  if (/^@[a-z0-9][a-z0-9._-]*%2[fF][a-z0-9][a-z0-9._-]*$/.test(part)) return true;
  return (
    part === "" &&
    parts[i - 2] === "simple" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(parts[i - 1] ?? "")
  );
}
export async function forwardCloudDownload(options: CloudDownload): Promise<void> {
  const runtime = deployments.get(options.deployment);
  const { id, scope, service } = options.connection;
  const { maxBytes } = options;
  const parts = [...options.segments];
  if (
    !runtime?.downloads ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    service !== googleCloudService ||
    !/^p2:[a-f0-9]{64}$/.test(scope) ||
    !isTokenId(id) ||
    !parts.length ||
    !parts.every(validDownloadPart)
  )
    throw Error("Unavailable download");
  const path = `/v1/download/${googleCloudService}/${id}/${parts.join("/")}`;
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  const idle = setTimeout(() => stop.abort(), 120_000);
  function check() {
    signal.throwIfAborted();
    if (!options.current()) throw Error("Download retired");
  }
  async function verify() {
    check();
    if (!(await waitForInspection(options.verify(scope, id), signal)))
      throw Error("Unverified download");
    check();
  }
  try {
    await verify();
  } catch (error) {
    clearTimeout(idle);
    throw error;
  }
  const mint = Promise.resolve().then(() => {
    if (signal.aborted || !options.current()) return undefined;
    return runtime.mintDownload(id, scope);
  });
  let retiring: Promise<void> | undefined;
  const revoke = () => {
    stop.abort();
    return (retiring ??= mint.then((grant) => grant?.revoke()));
  };
  let untrack: (() => void) | undefined;
  try {
    untrack = options.trackRevoke(revoke);
    const grant = await mint;
    if (!grant) throw Error("Download retired");
    await verify();
    check();
    const reply = await grant.download(path, signal);
    await deliver(reply);
  } finally {
    clearTimeout(idle);
    try {
      await revoke();
    } finally {
      untrack?.();
    }
  }
  async function deliver(reply: Response) {
    const { reader, expected, limit } = openDownload(reply, maxBytes, parts.at(-1) ?? "");
    let bytes = 0;

    try {
      for (;;) {
        check();
        const chunk = await waitForInspection(reader.read(), signal);
        check();
        if (chunk.done) {
          if (expected !== undefined && bytes !== expected) throw Error("Incomplete download");
          return;
        }
        if (!chunk.value.byteLength) continue;
        bytes += chunk.value.byteLength;
        if (bytes > limit) throw Error("Oversized download");
        idle.refresh();
        await waitForInspection(options.write(chunk.value, signal), signal);
        check();
        idle.refresh();
      }
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}
const binary = "application/octet-stream";
const artifactTypes = [
  [".tgz", [binary, "application/gzip", "application/x-gzip"]],
  [".whl", [binary, "application/zip"]],
] as const;
function openDownload(reply: Response, maxBytes: number, artifact: string) {
  const header = reply.headers.get("content-length");
  const expected = header === null ? undefined : Number(header);
  const limit = expected ?? maxBytes;
  const types: readonly string[] = artifactTypes.find(([suffix]) =>
    artifact.endsWith(suffix),
  )?.[1] ?? [binary];

  if (
    reply.status !== 200 ||
    !reply.body ||
    !types.includes(reply.headers.get("content-type") ?? "") ||
    reply.headers.has("content-encoding") ||
    (header !== null &&
      (!/^\d+$/.test(header) || !Number.isSafeInteger(expected) || limit > maxBytes))
  ) {
    void reply.body?.cancel().catch(() => undefined);
    throw Error("Download rejected");
  }
  return { reader: reply.body.getReader(), expected, limit };
}
