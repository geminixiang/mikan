import type { GarDownload } from "../types.js";
import { isDeepStrictEqual } from "node:util";
import { isGarRepositoryName } from "../../gar-repository.js";
import { mediaType } from "../../media-type.js";
import { createParser } from "eventsource-parser";
import { githubGitRoute, gitRename } from "../../github-smart-http.js";
import type { TeamGitHubRead, TeamMetabaseCall, TeamAccess } from "./types.js";
import type { teamPlan } from "./team-plan.js";
import { teamAction } from "./team-github.js";
import { teamMetabasePlan } from "./team-metabase.js";
import { randomUUID } from "node:crypto";
import { isRecord } from "../../unknown-values.js";
import { validatedIssuer } from "../private-database.js";
import { AccountPinRefused, MintJournalFailure } from "../startup-diagnostic.js";
import { isTokenId, mintJournal } from "./journal.js";

export interface ConnectorEndpoint {
  endpoint: string;
  adminToken: string;
  fetch?: typeof globalThis.fetch;
}

interface PrepareOpenConnectorOptions extends ConnectorEndpoint {
  issuerIdentity: string;
  journalFiles: Parameters<typeof mintJournal>[0];
  publicJournalFiles?: Parameters<typeof mintJournal>[0];
}

export function validConnectorId(id: string) {
  return /^[a-zA-Z0-9_-]{1,256}$/.test(id);
}
export const googleCloudService = "google_cloud";
const deploymentBrand = Symbol("OpenConnector deployment");
export type ConnectorDeployment = ReturnType<typeof publicDeployment>;
const deployments = new WeakMap<ConnectorDeployment, Awaited<ReturnType<typeof startDeployment>>>();
const authProbe = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });

const MAX_REPLY_BYTES = 4 * 1024 * 1024;

function deadline(signal?: AbortSignal, ms = 10_000) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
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
  const url = validatedIssuer(URL.parse(endpoint), adminToken);
  if (!url) {
    throw new Error("Invalid OpenConnector deployment configuration");
  }

  if (url.pathname !== "/mcp") throw new Error("OpenConnector endpoint must target /mcp");
  const origin = url.origin;

  async function request(
    target: URL,
    init: RequestInit,
    operation: string,
    redirect: "manual" | "error" = "error",
  ): Promise<Response> {
    try {
      init.signal?.throwIfAborted();
      const result = fetchFn(target, { ...init, redirect });
      return init.signal &&
        (init.method === "GET" || init.method === "HEAD" || init.body === authProbe)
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
        body: JSON.stringify(body),
        signal: deadline(signal),
      },
      "token administration",
    );
  }

  const mcpRequest = (body: string, signal: AbortSignal, operation: string, token?: string) => {
    return request(url, { method: "POST", headers: mcpHeaders(token), body, signal }, operation);
  };

  return {
    url: url.href,
    admin,
    safeOwnerReply: safeOwnerReply.bind(null, adminToken),
    runtime(path: string, init: RequestInit, operation = "GitHub forwarding") {
      return request(new URL(path, origin), init, operation, "manual");
    },
    async checkAuthentication(signal?: AbortSignal) {
      const stop = deadline(signal);
      for (const token of [undefined, `oct_invalid-${randomUUID()}`]) {
        requireDenied(await mcpRequest(authProbe, stop, "runtime authentication probe", token));
      }
    },
    mcp(token: string, body: string, signal?: AbortSignal) {
      return mcpRequest(body, deadline(signal, 120_000), "MCP request", token);
    },
  };
}

const schemaField = (value: unknown, key: string) => (isRecord(value) ? value[key] : undefined);
export function connectorData(reply: unknown) {
  return isRecord(reply) && reply.success === true && isRecord(reply.data) ? reply.data : undefined;
}
function responseSchema(paths: unknown, path: string, method: string, type: string) {
  return [path, method, "responses", "200", "content", type, "schema"].reduce<unknown>(
    schemaField,
    paths,
  );
}
function advertisesBinary(paths: unknown, path: string, method: string, type: string) {
  return schemaField(responseSchema(paths, path, method, type), "format") === "binary";
}
async function detectContracts(endpoint: Endpoint) {
  try {
    const res = await endpoint.admin("GET", "/openapi.json");
    if (!res.ok) {
      await res.body?.cancel();
      return;
    }
    const document: unknown = JSON.parse(await boundedReply(res));
    const paths = schemaField(document, "paths");
    const components = schemaField(document, "components");
    const git = githubContract(paths, components);
    const accountBindings = tokenArray(components, "expectedAccounts");
    const route = "/v1/download/{service}/{connection}/{path}";
    const parameters = [route, "get", "parameters"].reduce<unknown>(schemaField, paths);
    const downloads =
      advertisesBinary(paths, route, "get", binary) &&
      Array.isArray(parameters) &&
      parameters.some(
        (p: unknown) =>
          isRecord(p) && p.in === "header" && p.name === "X-OO-Connector-Expected-Account",
      );
    const readSchema = responseSchema(
      paths,
      "/v1/read/{service}/{connection}/{path}",
      "get",
      "application/json",
    );
    return {
      git,
      downloads,
      accountBindings,
      reads: schemaField(readSchema, "type") === "object",
    };
  } catch {
    return;
  }
}
function tokenArray(components: unknown, field: string) {
  return ["RuntimeTokenCreateRequest", "RuntimeTokenSummary"].every(
    (token) =>
      ["schemas", token, "properties", field, "type"].reduce<unknown>(schemaField, components) ===
      "array",
  );
}
function githubContract(paths: unknown, components: unknown) {
  if (advertisesGithubGit(paths, "{service}/{connectionId}/{repository}")) {
    return tokenArray(components, "allowedGit") ? "repository" : undefined;
  }
  if (advertisesGithubGit(paths, "{service}/{connection}/{owner}/{repo}")) return "provider";
  if (advertisesGithubGit(paths, "github/{connection}/{owner}/{repo}")) return "legacy";
  return undefined;
}
function gitReplyType(service: string, discovery: boolean) {
  return `application/x-${service}-${discovery ? "advertisement" : "result"}`;
}
function advertisesGithubGit(paths: unknown, prefix: string) {
  return ["git-upload-pack", "git-receive-pack"].every((service) =>
    [true, false].every((discovery) => {
      const path = `/v1/git/${prefix}/${discovery ? "info/refs" : service}`;
      const type = gitReplyType(service, discovery);
      return advertisesBinary(paths, path, discovery ? "get" : "post", type);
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
  signal?: AbortSignal,
  limit = MAX_REPLY_BYTES,
): Promise<unknown> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`OpenConnector ${operation} failed (HTTP ${response.status})`);
  }
  try {
    const text = (await boundedBytes(response, limit, signal)).toString();
    const sse = mediaType(response.headers.get("content-type"))?.essence === "text/event-stream";
    return JSON.parse(sse ? singleEvent(text) : text);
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
    return await json(await endpoint.admin("GET", path, undefined, signal), operation, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}
async function tokenInventory(endpoint: Endpoint) {
  const tokens = await readInventory(endpoint, "/api/runtime-tokens", "token inventory");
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
    return { id: token.id, name: token.name };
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

type CloudGrantKind = "download" | "read";
interface CloudGetOptions {
  method?: GarDownload["method"];
  kind: CloudGrantKind;
  signal: AbortSignal;
  principal: string;
}
interface PinnedAccount {
  connectionId: string;
  accountId: string;
  alias: string;
}
export type OwnerConnection =
  | string
  | { connectionId: string; githubAlias: string }
  | PinnedAccount;
function pinned(connection: OwnerConnection): connection is PinnedAccount {
  return typeof connection !== "string" && !("githubAlias" in connection);
}
function connectionId(connection: OwnerConnection) {
  return typeof connection === "string" ? connection : connection.connectionId;
}
type MintAction =
  | { kind: "git"; connection: string; repository: string; access: "read" | "write" }
  | { kind: CloudGrantKind; connection: string }
  | { kind: "team"; connection: string; action: string }
  | { kind: "github"; connection: string; access: "api" | "git" | "git-push" }
  | { kind: "discover" }
  | { kind: "owner"; connections: readonly OwnerConnection[] };
function mintPolicy(action: MintAction, scope: string, name: string) {
  const owner = action.kind === "owner";
  const team = action.kind === "team";
  let allowedConnections: readonly string[];
  if (owner || action.kind === "discover") {
    if (!/^p2:[a-f0-9]{64}$/.test(scope) || (owner && !action.connections.length))
      throw Error("Invalid owner MCP scope");
    allowedConnections = owner ? action.connections.map(connectionId) : [];
  } else allowedConnections = [action.connection];
  const expectedAccounts = owner
    ? action.connections
        .filter(pinned)
        .map((pin) => ({ connectionId: pin.connectionId, accountId: pin.accountId }))
    : [];
  if (
    expectedAccounts.length &&
    (allowedConnections.length > 128 ||
      expectedAccounts.some(
        ({ accountId }) =>
          !accountId || accountId !== accountId.trim() || Buffer.byteLength(accountId) > 256,
      ))
  )
    throw new AccountPinRefused("limits");
  const allowedProxies: string[] = [];
  if (action.kind === "download" || action.kind === "read")
    allowedProxies.push(`${action.kind}:${googleCloudService}`);
  if (action.kind === "github") {
    allowedProxies.push("github");
    if (action.access !== "api") allowedProxies.push("github-git");
    if (action.access === "git-push") allowedProxies.push("github-git-push");
  }
  return {
    name,
    scope,
    allowConnect: false,
    allowedConnections,
    expectedAccounts: expectedAccounts.length ? expectedAccounts : undefined,
    allowedActions: team ? [action.action] : [],
    blockedActions: team ? [] : [owner ? `${googleCloudService}.*` : "*"],
    allowedProxies,
    allowedGit:
      action.kind === "git"
        ? [
            {
              connectionId: action.connection,
              repository: action.repository,
              access: action.access,
            },
          ]
        : undefined,
    allowedTriggers: [],
  };
}
interface BufferedMcpReply {
  bytes: Buffer;
  status: number;
  sse: boolean;
}
function mcpResponse({ bytes, status, sse }: BufferedMcpReply) {
  return new Response(bytes.byteLength ? new Uint8Array(bytes) : null, {
    status,
    headers: { "content-type": sse ? "text/event-stream" : "application/json" },
  });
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
    return { bytes, status: response.status, sse };
  };
}
async function discoverApps(endpoint: Endpoint, token: string, ownerScope: string) {
  const stop = AbortSignal.timeout(10000);
  const apps = await json(
    await endpoint.runtime("/v1/apps", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: stop,
    }),
    "owner app discovery",
    stop,
  );
  if (!isRecord(apps) || apps.success !== true || !Array.isArray(apps.data))
    throw Error("Invalid owner app discovery");
  const byId = new Map<string, OwnerApp | undefined>();
  for (const app of apps.data) {
    if (
      !isRecord(app) ||
      app.status !== "active" ||
      (app.scope !== ownerScope && !(app.scope === undefined && app.authType === "no_auth")) ||
      typeof app.id !== "string" ||
      !app.id ||
      typeof app.service !== "string"
    )
      continue;
    const alias =
      app.scope === ownerScope &&
      app.authType === "oauth2" &&
      typeof app.alias === "string" &&
      app.alias.trim() === app.alias
        ? app.alias
        : undefined;
    byId.set(app.id, byId.has(app.id) ? undefined : { id: app.id, service: app.service, alias });
  }
  return [...byId.values()].filter((app) => app !== undefined);
}
async function mintScopedToken(
  endpoint: Endpoint,
  journal: Journal,
  action: MintAction,
  ownerScope: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const name = `mikan-${action.kind === "team" ? "public" : "dm"}:${randomUUID()}`;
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
      !isDeepStrictEqual(
        record.allowedGit === undefined ? [] : record.allowedGit,
        policy.allowedGit ?? [],
      ) ||
      !sameStrings(record.allowedTriggers, [])
    ) {
      throw new Error("OpenConnector did not issue the requested scoped token");
    }
    if (
      !isDeepStrictEqual(
        record.expectedAccounts === undefined ? [] : record.expectedAccounts,
        policy.expectedAccounts ?? [],
      )
    ) {
      if (!policy.expectedAccounts) throw Error("Unexpected account restrictions on issuer grant");
      throw new AccountPinRefused("issuer");
    }
    const probeSignal = deadline(signal);
    const probe = await json(
      await endpoint.mcp(token, authProbe, probeSignal),
      "scoped authentication probe",
      probeSignal,
    );
    const listed = rpcResult(probe);
    if ((listed.isError !== undefined && listed.isError !== false) || !Array.isArray(listed.tools))
      throw Error("OpenConnector did not accept the scoped runtime token");
    await endpoint.checkAuthentication(signal);
    signal?.throwIfAborted();
    return {
      ownerPost: ownerPost(endpoint, token),
      discover: () => discoverApps(endpoint, token, ownerScope),
      revoke: () => revoke(id, token),
      cloudGet(path: string, request: CloudGetOptions) {
        const { kind, principal, method = "GET" } = request;
        const headers = new Headers({
          Authorization: `Bearer ${token}`,
          "Accept-Encoding": "identity",
          "X-OO-Connector-Expected-Account": principal,
        });
        return endpoint.runtime(
          path,
          { method, signal: request.signal, headers },
          kind === "read" ? "Cloud read" : "Cloud download",
        );
      },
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
interface TeamPlan extends ReturnType<typeof teamPlan> {
  refusal?(result: unknown): string;
}
function teamActions(endpoint: Endpoint, journal: Journal | undefined) {
  return async function run(
    request: TeamAccess,
    service: string,
    timeoutMs: number,
    plan: (app: unknown) => TeamPlan,
  ) {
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
      if (schemaField(detail, "success") !== true)
        throw Error(`${service} connection lookup failed`);
      return plan(schemaField(detail, "data"));
    };
    const planned = await lookup();
    if (!request.current()) throw Error("Channel access retired");
    const token = await mintScopedToken(
      endpoint,
      journal,
      { kind: "team", connection: request.connection, action: planned.action },
      planned.scope,
      signal,
    );
    try {
      if (!request.current()) throw Error("Channel access retired");
      const reply = mcpResponse(await token.ownerPost(planned.body, signal));
      const result = rpcResult(await json(reply, `team ${service}`, signal));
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
  };
}
function publicDeployment(
  options: PrepareOpenConnectorOptions,
  endpoint: Endpoint,
  journal: Journal | undefined,
  contracts: Awaited<ReturnType<typeof detectContracts>>,
) {
  const runTeamAction = teamActions(endpoint, journal);
  async function localConfigs(signal: AbortSignal, service?: string) {
    let query = "";
    if (service !== undefined) {
      if (!validConnectorId(service)) throw Error("Invalid provider name");
      query = `?service=${service}`;
      if (service !== googleCloudService) query += "&view=status";
    }
    const reply = await endpoint.admin("GET", `/api/oauth/configs${query}`, undefined, signal);
    const configs = await json(reply, "OAuth services", signal);
    if (!Array.isArray(configs)) throw Error("Invalid OAuth services");
    return configs.flatMap((config: unknown) =>
      isRecord(config) &&
      (service === undefined || config.service === service) &&
      config.configured === true &&
      isRecord(config.oauthSource) &&
      config.oauthSource.mode === "local" &&
      Array.isArray(config.missingFields) &&
      !config.missingFields.length &&
      typeof config.service === "string" &&
      !config.service.includes(options.adminToken) &&
      validConnectorId(config.service)
        ? [{ service: config.service, extra: config.extra }]
        : [],
    );
  }
  return Object.freeze({
    [deploymentBrand]: true as const,
    async localOAuthServices(signal = AbortSignal.timeout(10000), service?: string) {
      return (await localConfigs(signal, service)).map((config) => config.service).toSorted();
    },
    async garRoots(signal: AbortSignal) {
      const configs = await localConfigs(deadline(signal), googleCloudService);
      const value = schemaField(configs[0]?.extra, "garRepositories");
      if (configs.length !== 1 || typeof value !== "string" || value.includes(options.adminToken))
        return [];
      const roots = new Set<string>();
      for (const line of value.split(/\r?\n/)) {
        const root = line.trim();
        if (!root) continue;
        const match = /^https:\/\/([^/]+)-(?:python|npm)\.pkg\.dev\/([^/]+)\/([^/]+)$/.exec(root);
        if (
          !match ||
          !isGarRepositoryName(
            `projects/${match[2]}/locations/${match[1]}/repositories/${match[3]}`,
          )
        )
          return [];
        roots.add(root);
      }
      return Object.freeze([...roots]);
    },
    async enrollment(service: string): Promise<unknown[]> {
      if (!validConnectorId(service)) throw Error("Invalid provider name");
      const signal = AbortSignal.timeout(10000);
      const path = `/v1/providers/${service}/setup`;
      const reply = await endpoint.admin("GET", path, undefined, signal);
      if (reply.status === 404) {
        await reply.body?.cancel();
        return [];
      }
      const data = connectorData(await json(reply, "provider setup", signal));
      if (!data || data.service !== service || !Array.isArray(data.auth))
        throw Error("Invalid provider setup");
      return data.auth.map((a: unknown) => schemaField(a, "type"));
    },
    githubSmartHttp: contracts?.git !== undefined,
    cloudDownloads: contracts?.downloads === true,
    cloudReads: contracts?.reads === true,
    accountBindings: contracts?.accountBindings === true,
    readTeamGitHub(request: TeamGitHubRead) {
      return runTeamAction(request, "GitHub", 30000, (app) => teamAction(request, app));
    },
    async callTeamMetabase(request: TeamMetabaseCall) {
      return runTeamAction(request, "Metabase", 90000, teamMetabasePlan(request));
    },
  });
}
async function startDeployment(options: PrepareOpenConnectorOptions) {
  const endpoint = connectorEndpoint(options);
  const { journal, publicJournal } = await prepareJournals(options, endpoint);
  const contracts = await detectContracts(endpoint);
  const mint = mintScopedToken.bind(null, endpoint, journal);
  return {
    deployment: publicDeployment(options, endpoint, publicJournal, contracts),
    async ownerApps(scope: string) {
      const reader = await mint({ kind: "discover" }, scope);
      try {
        return await reader.discover();
      } finally {
        await reader.revoke();
      }
    },
    mintGithub(forward: GithubSnapshot) {
      const { connection, operation } = forward;
      if (contracts?.git === "repository" && operation) {
        return mint(
          {
            kind: "git",
            connection: connection.id,
            repository: operation.repository,
            access: operation.service === "git-receive-pack" ? "write" : "read",
          },
          connection.scope,
        );
      }
      const push = contracts?.git === "provider" && operation?.service === "git-receive-pack";
      const access = operation ? (push ? "git-push" : "git") : "api";
      return mint({ kind: "github", connection: connection.id, access }, connection.scope);
    },
    mintCloudGrant: (kind: CloudGrantKind, id: string, scope: string) =>
      mint({ kind, connection: id }, scope),
    mintOwner: (connections: readonly OwnerConnection[], scope: string) =>
      mint({ kind: "owner", connections }, scope),
  };
}

function actionService(actionId: unknown) {
  return typeof actionId === "string"
    ? /^([a-zA-Z0-9_-]{1,256})\..+$/.exec(actionId)?.[1]
    : undefined;
}
function bindOwnerApps(apps: OwnerApp[], connections: readonly OwnerConnection[]) {
  const selected = new Map(connections.map((entry) => [connectionId(entry), entry]));
  return apps
    .filter((app) => selected.has(app.id))
    .map(({ id, service, alias: listed }) => {
      const grant = selected.get(id);
      if (typeof grant !== "object")
        return { id, service, alias: listed, verifiedAlias: undefined };
      const github = "githubAlias" in grant;
      const alias = github ? grant.githubAlias : grant.alias;
      if ((github && service !== "github") || !alias || (listed !== undefined && listed !== alias))
        throw Error("Unverified owner MCP alias");
      return { id, service, alias, verifiedAlias: alias };
    });
}
function selectOwnerConnection(body: string, bound: ReturnType<typeof bindOwnerApps>) {
  const rpc: unknown = JSON.parse(body);
  if (!isRecord(rpc) || rpc.method !== "tools/call" || !isRecord(rpc.params)) return body;
  const { name, arguments: args } = rpc.params;
  if ((name !== "get_action_guide" && name !== "execute_action") || !isRecord(args)) return body;
  const explicit = Object.hasOwn(args, "connectionName");
  if (explicit && typeof args.connectionName === "string" && args.connectionName.trim())
    return body;
  const service = actionService(args.actionId);
  const apps = bound.filter((app) => app.service === service);
  if (!apps.length && !explicit) return body;
  const alias = apps.length === 1 && !explicit ? apps[0]?.verifiedAlias : undefined;
  if (!alias)
    return ownerErrorResponse(
      rpc.id,
      "connection_required",
      "Use list_connections and pass an explicit connectionName.",
    );
  args.connectionName = alias;
  return JSON.stringify(rpc);
}

interface OwnerApp {
  id: string;
  service: string;
  alias?: string;
}
type OwnerReplyCheck = (
  family: string,
  binding: readonly [string, string, string, string],
) => "active" | "reauth" | "mismatch";
function inspectOwnerReply(body: string, reply: BufferedMcpReply, bound: OwnerApp[]) {
  const rpc: unknown = JSON.parse(body);
  if (!isRecord(rpc) || rpc.method !== "tools/call" || !isRecord(rpc.params)) return;
  let payload: unknown;
  try {
    const text = reply.bytes.toString();
    payload = JSON.parse(reply.sse ? singleEvent(text) : text);
  } catch {
    throw Error("Invalid owner MCP reply. Check the outcome before retrying.");
  }
  if (
    (typeof rpc.id !== "number" && typeof rpc.id !== "string") ||
    schemaField(payload, "id") !== rpc.id ||
    schemaField(payload, "jsonrpc") !== "2.0"
  )
    throw Error("Unexpected owner MCP reply. Check the outcome before retrying.");
  const result = schemaField(payload, "result");
  const data = schemaField(result, "structuredContent");
  const code = schemaField(schemaField(data, "error"), "code");
  const oauth = code === "oauth_reauth_required" || code === "oauth_token_refresh_failed";
  if (oauth && (schemaField(result, "isError") !== true || schemaField(data, "ok") !== false))
    throw Error("Invalid owner OAuth error");
  const args = rpc.params.arguments;
  const service =
    rpc.params.name === "execute_action" && isRecord(args)
      ? actionService(args.actionId)
      : undefined;
  const alias = schemaField(args, "connectionName");
  const reported = schemaField(data, "connection");
  const apps = bound.filter((app) => app.service === service);
  if (
    rpc.params.name === "execute_action" &&
    reported !== undefined &&
    (!isRecord(reported) ||
      reported.service !== service ||
      !apps.some((app) => app.id === reported.id))
  )
    throw Error("Unverified owner MCP connection. Check the outcome before retrying.");
  const check: OwnerReplyCheck = (family, [id, name, , principal]) => {
    if (family !== service) return "active";
    if (
      reported !== undefined &&
      (!isRecord(reported) ||
        reported.id !== id ||
        reported.connectionName !== name ||
        reported.authType !== "oauth2" ||
        schemaField(reported.profile, "accountId") !== principal)
    )
      return "mismatch";
    if (code !== "oauth_reauth_required" || (alias !== undefined && alias !== name))
      return "active";
    return apps.length === 1 && apps[0]?.id === id && apps[0].alias === name ? "reauth" : "active";
  };
  return { check, failure: oauth ? { id: rpc.id, code } : undefined };
}
function oauthErrorResponse({ id, code }: { id: number | string; code: string }) {
  const text =
    code === "oauth_reauth_required" ? "Account reconnection required." : "Account refresh failed.";
  return ownerErrorResponse(id, code, text);
}
function ownerErrorResponse(id: unknown, code: string, text: string) {
  return Response.json({
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [{ type: "text", text }],
      structuredContent: { ok: false, error: { code, message: text } },
    },
  });
}

export async function bindOwnerMcp(
  deployment: ConnectorDeployment,
  scope: string,
  current: () => boolean,
  stop: AbortSignal,
  eligible: (
    apps: readonly OwnerApp[],
    signal: AbortSignal,
    check?: OwnerReplyCheck,
  ) => readonly OwnerConnection[] | undefined | Promise<readonly OwnerConnection[] | undefined>,
) {
  const runtime = deployments.get(deployment);
  if (!runtime || !current()) return;
  const apps = await runtime.ownerApps(scope);
  const ownerConnections = current() && (await eligible(apps, stop));
  if (!ownerConnections || !ownerConnections.length || !current()) return;
  const bound = bindOwnerApps(apps, ownerConnections);
  if (!deployment.accountBindings && ownerConnections.some(pinned))
    throw new AccountPinRefused("issuer");
  const token = await runtime.mintOwner(ownerConnections, scope);
  if (!current()) {
    await token.revoke();
    return;
  }
  return {
    revoke: token.revoke,
    async post(body: string, caller?: AbortSignal) {
      const signal = AbortSignal.any([stop, ...(caller ? [caller] : [])]);
      const authorized = async (check?: OwnerReplyCheck) => {
        signal.throwIfAborted();
        const allowed = current() && (await eligible(bound, signal, check));
        return isDeepStrictEqual(allowed, ownerConnections);
      };
      if (!(await authorized()) || !current()) throw Error("Owner MCP work retired");
      const request = selectOwnerConnection(body, bound);
      if (request instanceof Response) return request;
      const reply = await token.ownerPost(request, signal);
      const inspected = inspectOwnerReply(request, reply, bound);
      if (!(await authorized(inspected?.check)) || !current() || signal.aborted)
        throw Error("Owner MCP reply no longer verified. Check the outcome before retrying.");
      return inspected?.failure ? oauthErrorResponse(inspected.failure) : mcpResponse(reply);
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
  const { connection, request, operation } = forward;
  const { path, method, body, signal } = request;
  if (!operation) throw Error("Unsupported Git request");
  const { service, discovery } = operation;
  if (!discovery) headers.set("content-type", `application/x-${service}-request`);
  if (request.protocol) headers.set("git-protocol", request.protocol);
  request.submitted?.();
  const prefix = `/v1/git/github/${connection.id}`;
  const res = await endpoint.runtime(prefix + path, {
    method,
    headers,
    body: !discovery ? new Uint8Array(body) : undefined,
    signal,
  });
  if (res.status !== 200) {
    await res.body?.cancel();
    const location = gitRename(res.headers.get("location") ?? "", prefix, operation);
    return {
      status: res.status,
      body: Buffer.alloc(0),
      headers: location ? { location } : undefined,
    };
  }
  const type = gitReplyType(service, discovery);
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
    signal,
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
  const result = connectorData(await json(response, "GitHub response", undefined, maxGithubReply));
  if (typeof result?.status !== "number") throw Error("Invalid GitHub reply");
  const { data, status, bodyEncoding } = result;
  const kept = replyHeaders(result.headers);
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
  deployments.set(runtime.deployment, runtime);
  return runtime.deployment;
}

interface CloudRequest {
  deployment: ConnectorDeployment;
  connection: { service: typeof googleCloudService; id: string; scope: string; principal: string };
  verify(scope: string, id: string): Promise<boolean>;
  current(): boolean;
  signal: AbortSignal;
  trackRevoke(revoke: () => Promise<void>): () => void;
}
interface CloudDownload
  extends CloudRequest, Pick<GarDownload, "segments" | "method" | "start" | "write"> {}
interface CloudRead extends CloudRequest {
  name: string;
}
interface CloudLifetime {
  signal: AbortSignal;
  check(): void;
  progress(): void;
}
interface CloudOperation<T> {
  method?: GarDownload["method"];
  kind: CloudGrantKind;
  path: string;
  deliver(reply: Response, lifetime: CloudLifetime): Promise<T>;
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
async function withCloudGrant<T>(options: CloudRequest, operation: CloudOperation<T>): Promise<T> {
  const { kind } = operation;
  const runtime = deployments.get(options.deployment);
  const { id, scope, service, principal } = options.connection;
  if (typeof principal !== "string" || !/^[!-~]{1,255}$/.test(principal))
    throw Error("Invalid expected Cloud account");
  if (
    !runtime ||
    !(kind === "read" ? runtime.deployment.cloudReads : runtime.deployment.cloudDownloads) ||
    service !== googleCloudService ||
    !/^p2:[a-f0-9]{64}$/.test(scope) ||
    !isTokenId(id)
  )
    throw Error(`Unavailable ${kind}`);
  const path = `/v1/${kind}/${googleCloudService}/${id}/${operation.path}`;
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  const idle = setTimeout(() => stop.abort(), 120_000);
  const retired = kind === "read" ? "Cloud read retired" : "Download retired";
  function check() {
    signal.throwIfAborted();
    if (!options.current()) throw Error(retired);
  }
  async function verify() {
    check();
    if (!(await waitForInspection(options.verify(scope, id), signal)))
      throw Error(`Unverified ${kind}`);
    check();
  }
  let untrack: (() => void) | undefined;
  try {
    await verify();
    const mint = Promise.resolve().then(() => {
      if (signal.aborted || !options.current()) return undefined;
      return runtime.mintCloudGrant(kind, id, scope);
    });
    let retiring: Promise<void> | undefined;
    const release = () => (retiring ??= mint.then((grant) => grant?.revoke()));
    const retire = () => {
      stop.abort();
      return release();
    };
    let result: T;
    try {
      untrack = options.trackRevoke(retire);
      const grant = await mint;
      if (!grant) throw Error(retired);
      await verify();
      check();
      const reply = await grant.cloudGet(path, {
        kind,
        signal,
        principal,
        method: operation.method,
      });
      result = await operation.deliver(reply, { signal, check, progress: () => idle.refresh() });
    } finally {
      if (kind === "download") {
        clearTimeout(idle);
        await retire();
      } else {
        await release();
      }
    }
    if (kind === "read") {
      await verify();
      check();
    }
    return result;
  } finally {
    clearTimeout(idle);
    untrack?.();
  }
}
export async function forwardGarDownload(options: CloudDownload): Promise<void | number> {
  const { method } = options;
  const parts = [...options.segments];
  if (
    (method !== "GET" && method !== "HEAD") ||
    parts.length < 4 ||
    !parts.every(validDownloadPart)
  )
    throw Error("Unavailable download");
  return withCloudGrant(options, {
    kind: "download",
    path: parts.join("/"),
    method,
    async deliver(reply, { signal, check, progress }) {
      if (reply.status >= 400) {
        void reply.body?.cancel().catch(() => undefined);
        check();
        return reply.status;
      }
      const { reader, expected, limit, type } = openDownload(reply, parts, method);
      let bytes = 0;
      try {
        check();
        options.start(type, expected);
        if (!reader) return;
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
          progress();
          await waitForInspection(options.write(chunk.value, signal), signal);
          check();
          progress();
        }
      } finally {
        void reader?.cancel().catch(() => undefined);
        reader?.releaseLock();
      }
    },
  });
}
export async function forwardCloudRead(
  options: CloudRead,
): Promise<{ name: string; format: "NPM" | "PYTHON" }> {
  const { name } = options;
  if (!isGarRepositoryName(name)) throw Error("Invalid GAR repository name");
  return withCloudGrant(options, {
    kind: "read",
    path: name,
    async deliver(reply, { signal }) {
      if (
        reply.status !== 200 ||
        mediaType(reply.headers.get("content-type"))?.essence !== "application/json"
      ) {
        void reply.body?.cancel().catch(() => undefined);
        throw Error("OpenConnector Cloud read failed");
      }
      const data = await json(reply, "Cloud read", signal, 4096);
      if (
        !isRecord(data) ||
        Object.keys(data).length !== 2 ||
        data.name !== name ||
        (data.format !== "NPM" && data.format !== "PYTHON")
      )
        throw Error("Invalid OpenConnector Cloud read reply");
      return { name, format: data.format };
    },
  });
}
const binary = "application/octet-stream";
const simpleTypes = [
  "text/html",
  "application/vnd.pypi.simple.v1+html",
  "application/vnd.pypi.simple.v1+json",
];
const npmTypes = ["application/json", "application/vnd.npm.install-v1+json"];
const wheelTypes = [binary, "application/zip"];
const tarballTypes = [binary, "application/gzip", "application/x-gzip"];
function openDownload(reply: Response, parts: string[], method: GarDownload["method"]) {
  const python = parts[0]?.endsWith("-python.pkg.dev");
  const metadata = python ? parts[3] === "simple" && parts.at(-1) === "" : parts.length === 4;
  const types = python ? (metadata ? simpleTypes : wheelTypes) : metadata ? npmTypes : tarballTypes;
  const maxBytes = (metadata ? 8 : 64) * 1024 * 1024;
  const header = reply.headers.get("content-length");
  const expected = header === null ? undefined : Number(header);
  const limit = expected ?? maxBytes;
  const type = reply.headers.get("x-oo-connector-content-type") ?? binary;
  if (
    reply.status !== 200 ||
    (method === "HEAD" ? !!reply.body : !reply.body) ||
    reply.headers.get("content-type") !== binary ||
    !types.includes(type) ||
    reply.headers.has("content-range") ||
    reply.headers.has("content-encoding") ||
    (header !== null &&
      (!/^\d+$/.test(header) || !Number.isSafeInteger(expected) || limit > maxBytes))
  ) {
    void reply.body?.cancel().catch(() => undefined);
    throw Error("Download rejected");
  }
  return { reader: reply.body?.getReader(), expected, limit, type };
}
