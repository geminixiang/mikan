import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { isRecord } from "../../unknown-values.js";
import { catalogAllows, validReadInput } from "../catalog-admission.js";
import { matchesReadMetadata, pinnedAction, pilotLimits } from "../read-metadata.js";
import { publicStorySchemas } from "../public-story-schemas.js";
import { publicReadPolicy, topStories, verifyPublicReadPolicy } from "../public-read-policy.js";
import type { PublicWorkAdmission } from "../types.js";
import { publicStoryRequest, storyIds } from "../public-work.js";
import { isTokenId, mintJournal } from "./journal.js";

type OutputField = "boolean" | "number" | readonly string[];
type OutputShape = Readonly<Record<string, OutputField>>;

interface GrantAction {
  readonly id: string;
  readonly connectionId: string;
  readonly connectionName: string;
  readonly output?: OutputShape;
}

export interface ConnectorGrant {
  readonly ownerScope: string;
  readonly version: string;
  readonly connectionIds: readonly string[];
  readonly actions: readonly GrantAction[];
}

interface ConnectorEndpoint {
  endpoint: string;
  adminToken: string;
  fetch?: typeof globalThis.fetch;
}

interface PrepareOpenConnectorOptions extends ConnectorEndpoint {
  issuerIdentity: string;
  ownsStoredConnection?: (record: {
    scope: string;
    id: string;
    alias: string;
    service: string;
    principal: string;
  }) => boolean | Promise<boolean>;
  journalFiles: Parameters<typeof mintJournal>[0];
  publicJournalFiles?: Parameters<typeof mintJournal>[0];
}

interface BindOpenConnectorOptions {
  signal?: AbortSignal;
  deployment: ConnectorDeployment;
  currentGrant?: () => ConnectorGrant | undefined;
}

type EffectClaim = () => { input: Record<string, unknown>; signal?: AbortSignal } | undefined;
interface BoundOpenConnector {
  readonly actionIds: readonly string[];
  available(actionId: string): Promise<boolean>;
  execute(actionId: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  executeClaimed(actionId: string, claim: EffectClaim, signal?: AbortSignal): Promise<unknown>;
  revoke(): Promise<void>;
}

export class OpenConnectorDenied extends Error {
  constructor(
    message: string,
    readonly reason: "blocked" | "policy" | "provider_miss" | "stale" | "invalid",
  ) {
    super(message);
  }
}

const EXACT_ACTION_ID = /^[^\s.*]+\.[^\s*]+$/;
const LEGACY_TOKEN_NAME = /^(?:mikan:slack:[^:]+:|mikan:github:)\S/;
const deploymentBrand = Symbol("OpenConnector deployment");
type StoredConnection = Parameters<
  NonNullable<PrepareOpenConnectorOptions["ownsStoredConnection"]>
>[0];
export type ConnectorDeployment = Readonly<{
  [deploymentBrand]: true;
  githubSmartHttp: boolean;
  assertPublicRetired(): void;
  fence: AbortSignal;
  retire(connection: StoredConnection): Promise<void>;
}>;
const deployments = new WeakMap<ConnectorDeployment, Awaited<ReturnType<typeof startDeployment>>>();
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
const authProbe = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const protectedReads = [
  "/v1/actions",
  "/v1/git/github/readiness/acme/demo.git/info/refs?service=git-upload-pack",
];
const MAX_MCP_REQUEST_BYTES = 256 * 1024;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

const requireDenied = (response: Response) => {
  void response.body?.cancel().catch(() => undefined);
  if (response.status !== 401) throw Error("OpenConnector runtime authentication is not enforced");
};

function safeOwnerReply(admin: string, bytes: Buffer, bearer: string) {
  // Inspect the JSON/SSE wire before Pi can parse, spill, or persist it.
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
    (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname)))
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
    metadata(actionId: string, token: string, signal: AbortSignal) {
      return request(
        new URL(`/v1/actions/${encodeURIComponent(actionId)}`, origin),
        { method: "GET", headers: { Authorization: `Bearer ${token}` }, signal },
        "read metadata",
      );
    },
    runtime(path: string, init: RequestInit) {
      return request(new URL(path, origin), init, "GitHub forwarding", "manual");
    },
    async checkAuthentication(signal?: AbortSignal) {
      const timeout = AbortSignal.timeout(10000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      for (const token of [undefined, `oct_invalid-${randomUUID()}`]) {
        requireDenied(await mcpRequest(authProbe, stop, "runtime authentication probe", token));
        for (const path of protectedReads)
          requireDenied(
            await request(
              new URL(path, origin),
              {
                method: "GET",
                headers: token ? { Authorization: "Bearer " + token } : undefined,
                signal: stop,
              },
              "runtime authentication probe",
            ),
          );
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
async function detectGithubGit(endpoint: Endpoint) {
  try {
    const res = await endpoint.admin("GET", "/openapi.json");
    if (!res.ok) {
      await res.body?.cancel();
      return false;
    }
    return advertisesGithubGit(JSON.parse(await boundedReply(res)));
  } catch {
    return false;
  }
}
function advertisesGithubGit(document: unknown) {
  const paths = schemaField(document, "paths");
  return ["git-upload-pack", "git-receive-pack"].every((service) =>
    [true, false].every((discovery) => {
      const path = `/v1/git/github/{connection}/{owner}/{repo}/${discovery ? "info/refs" : service}`;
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
    if (!response.headers.get("content-type")?.startsWith("text/event-stream")) return parse(text);
    const frames = text.split(/\r?\n\r?\n/);
    const data = frames.flatMap((frame) => {
      const lines = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"));
      return lines.length ? [lines.map((line) => line.slice(5).replace(/^ /, "")).join("\n")] : [];
    });
    if (data.length !== 1) throw new Error();
    return parse(data[0]!);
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

function projectOutput(data: unknown, output: OutputShape | undefined): unknown {
  if (!output || !Object.keys(output).length) return undefined;
  if (!isRecord(data)) throw new Error("OpenConnector result does not match the approved output");
  return Object.fromEntries(
    Object.entries(output).map(([field, rule]) => {
      const value = data[field];
      const matches =
        rule === "boolean"
          ? typeof value === "boolean"
          : rule === "number"
            ? typeof value === "number" && Number.isFinite(value)
            : typeof value === "string" && rule.includes(value);
      if (!Object.hasOwn(data, field) || !matches) {
        throw new Error("OpenConnector result does not match the approved output");
      }
      return [field, value];
    }),
  );
}

const denialReasons = new Map<string, OpenConnectorDenied["reason"]>([
  ["action_blocked", "policy"],
  ["action_not_allowed", "policy"],
  ["connection_not_allowed", "policy"],
  ["connection_not_found", "provider_miss"],
  ["executor_unavailable", "blocked"],
  ["invalid_input", "invalid"],
  ["unknown_action", "blocked"],
]);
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
function validatedPayload(reply: unknown) {
  const { structuredContent: payload, isError, content } = rpcResult(reply);
  if (
    !isRecord(payload) ||
    typeof payload.ok !== "boolean" ||
    Object.hasOwn(payload, payload.ok ? "error" : "data")
  )
    throw new Error("OpenConnector MCP request failed");
  if (isError !== undefined && isError !== !payload.ok)
    throw new Error("OpenConnector MCP request failed");
  if (content !== undefined) {
    const block = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string")
      throw new Error("OpenConnector MCP request failed");
    const compact = payload.ok
      ? "The complete result is available in structuredContent."
      : isRecord(payload.error) &&
          typeof payload.error.code === "string" &&
          typeof payload.error.message === "string"
        ? `${payload.error.code}: ${payload.error.message}`
        : undefined;
    if (block.text !== compact) {
      try {
        if (!isDeepStrictEqual(JSON.parse(block.text), payload)) throw Error();
      } catch {
        throw new Error("OpenConnector MCP request failed");
      }
    }
  }
  return payload;
}
function safeMcpReply(reply: unknown, output: OutputShape | undefined): unknown {
  const payload = validatedPayload(reply);
  if (payload.ok) return { ok: true, data: projectOutput(payload.data, output) };
  const code = isRecord(payload.error) ? payload.error.code : undefined;
  const reason = typeof code === "string" ? denialReasons.get(code) : undefined;
  if (reason) throw new OpenConnectorDenied("OpenConnector refused the action", reason);
  throw new Error("OpenConnector MCP request failed");
}

function currentSnapshot(read: () => ConnectorGrant | undefined): ConnectorGrant | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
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
      broad: !token.allowedConnections.length,
    };
  });
}

async function revokeToken(endpoint: Endpoint, id: string): Promise<void> {
  const response = await endpoint.admin("DELETE", `/api/runtime-tokens/${id}`);
  if (response.status === 404) {
    if (response.body) void response.body.cancel().catch(() => undefined);
  } else {
    const receipt = await json(response, "token revocation");
    if (!isRecord(receipt) || receipt.id !== id || receipt.revoked !== true)
      throw Error("OpenConnector did not confirm token revocation");
  }
  const remaining = await tokenInventory(endpoint);
  if (remaining.some((token) => token.id === id))
    throw Error("OpenConnector retained a revoked token");
  if (!remaining.length) await endpoint.checkAuthentication();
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
  const tokens = await tokenInventory(endpoint);
  let unresolved = false;
  for (const [name, knownId] of journal.entries()) {
    if (!(await reconcileMint({ endpoint, journal, tokens }, name, knownId))) unresolved = true;
  }
  if (unresolved) throw new Error("OpenConnector has an unresolved mint intent");
}

function exactAvailableAction(reply: unknown, actionId: string) {
  const payload = validatedPayload(reply);
  return (
    payload.ok === true &&
    Array.isArray(payload.data) &&
    payload.data.length === 1 &&
    payload.data.some(
      (item: unknown) => isRecord(item) && item.id === actionId && item.available === true,
    )
  );
}
function searchExactAction(actionId: string) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "search_actions",
      arguments: { query: actionId, service: actionId.split(".")[0], limit: 1 },
    },
  });
}
type MintAction =
  | GrantAction
  | { githubConnection: string }
  | { publicIssuer: string }
  | { ownerConnections: readonly string[] };
function mintPolicy(action: MintAction, ownerScope: string, name: string) {
  if ("ownerConnections" in action) {
    if (!/^p2:[a-f0-9]{64}$/.test(ownerScope) || !action.ownerConnections.length)
      throw Error("Invalid owner MCP scope");
    return {
      name,
      scope: ownerScope,
      allowConnect: false,
      allowedConnections: action.ownerConnections,
      allowedActions: [],
      blockedActions: [],
      allowedProxies: [],
      allowedTriggers: [],
    };
  }
  return "publicIssuer" in action
    ? { name, ...publicReadPolicy(action.publicIssuer) }
    : {
        name,
        scope: ownerScope,
        allowConnect: false,
        allowedConnections: [
          "githubConnection" in action ? action.githubConnection : action.connectionId,
        ],
        allowedActions: "id" in action ? [action.id] : [],
        blockedActions: "id" in action ? [] : ["*"],
        allowedProxies: "id" in action ? [] : ["github", "github-git"],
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
    const sse = response.headers.get("content-type")?.startsWith("text/event-stream");
    return new Response(bytes.byteLength ? new Uint8Array(bytes) : null, {
      status: response.status,
      headers: { "content-type": sse ? "text/event-stream" : "application/json" },
    });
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
  const name = `mikan-${"publicIssuer" in action ? "public" : "dm"}:${randomUUID()}`;
  const policy = mintPolicy(action, ownerScope, name);
  journal.record(name, null);
  let knownId: string | undefined;
  const revoke = async (id: string) => {
    await revokeToken(endpoint, id);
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
      ("publicIssuer" in action && !verifyPublicReadPolicy(action.publicIssuer, record)) ||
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
    const names = new Set(listed.tools.map((tool: unknown) => schemaField(tool, "name")));
    await endpoint.checkAuthentication(signal);
    signal?.throwIfAborted();
    return {
      record,
      ownerPost: ownerPost(endpoint, token),
      revoke: () => revoke(id),
      async available(actionId: string) {
        if (!names.has("execute_action") || !names.has("search_actions")) return false;
        const body = searchExactAction(actionId);
        const result = await json(
          await endpoint.mcp(token, body, AbortSignal.timeout(10000)),
          "MCP action discovery",
        );
        return exactAvailableAction(result, actionId);
      },
      github: (options: ComputerGithubForward) => githubRequest(endpoint, token, options),
      metadata: async (actionId: string, stop: AbortSignal) =>
        json(await endpoint.metadata(actionId, token, stop), "read metadata", 128 * 1024, stop),
      call: (body: string, stop?: AbortSignal) => endpoint.mcp(token, body, stop),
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

async function checkConnectionInventory(
  endpoint: Endpoint,
  owns: PrepareOpenConnectorOptions["ownsStoredConnection"],
  signal?: AbortSignal,
) {
  const envelope = await readInventory(
    endpoint,
    "/v1/connections",
    "stored connection inventory",
    signal,
  );
  if (
    !isRecord(envelope) ||
    envelope.success !== true ||
    !Array.isArray(envelope.data) ||
    (envelope.meta !== undefined && (!isRecord(envelope.meta) || Object.keys(envelope.meta).length))
  )
    throw Error("Incomplete stored connections inventory");
  const rows: StoredConnection[] = [];
  const ids = new Set<string>();
  for (const r of envelope.data) {
    if (
      !isRecord(r) ||
      typeof r.scope !== "string" ||
      !/^p2:[a-f0-9]{64}$/.test(r.scope) ||
      typeof r.id !== "string" ||
      ids.has(r.id) ||
      typeof r.service !== "string" ||
      typeof r.alias !== "string" ||
      typeof r.providerAccountId !== "string"
    )
      throw Error("Invalid stored connections inventory");
    const record = {
      scope: r.scope,
      id: r.id,
      service: r.service,
      alias: r.alias,
      principal: r.providerAccountId,
    };
    if (!(await owns?.(record))) throw Error("OpenConnector has unknown stored connections");
    rows.push(record);
    ids.add(r.id);
  }
  return rows;
}
function waitForInspection<T>(result: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(cancelled());
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    result.finally(() => signal.removeEventListener("abort", abort)).then(resolve, reject);
  });
}
function cancelled() {
  return new OpenConnectorDenied("OpenConnector effect was cancelled", "stale");
}
function deploymentQueue(fence: AbortController) {
  let tail = Promise.resolve();
  return function serialize<T>(task: () => Promise<T>, readSignal?: AbortSignal) {
    const result = tail.then(task);
    tail = result.then(
      () => {},
      (error) => {
        if (!readSignal?.aborted || error !== readSignal.reason) fence.abort();
      },
    );
    return result;
  };
}
async function checkPublicProvider(endpoint: Endpoint) {
  const provider = await json(
    await endpoint.admin("GET", "/api/providers/hackernews"),
    "public provider",
  );
  if (
    !isRecord(provider) ||
    provider.service !== "hackernews" ||
    !sameStrings(provider.authTypes, ["no_auth"]) ||
    !Array.isArray(provider.actions) ||
    !provider.actions.some(
      (a: unknown) =>
        isRecord(a) &&
        a.id === topStories &&
        a.service === "hackernews" &&
        a.operationType === "read" &&
        isDeepStrictEqual(a.inputSchema, publicStorySchemas.inputSchema) &&
        isDeepStrictEqual(a.outputSchema, publicStorySchemas.outputSchema) &&
        sameStrings(a.requiredScopes, []) &&
        sameStrings(a.providerPermissions, []) &&
        (a.authTypes === undefined || sameStrings(a.authTypes, ["no_auth"])),
    )
  )
    throw Error("Public provider changed");
}
async function prepareJournals(options: PrepareOpenConnectorOptions, endpoint: Endpoint) {
  if (!options.issuerIdentity?.trim()) throw Error("Missing attested issuer identity");
  const journal = mintJournal(options.journalFiles, endpoint.url, options.issuerIdentity);
  const publicJournal =
    options.publicJournalFiles &&
    mintJournal(options.publicJournalFiles, endpoint.url, options.issuerIdentity, "public");
  await reconcileMints(endpoint, journal);
  if (publicJournal) await reconcileMints(endpoint, publicJournal);
  if ((await tokenInventory(endpoint)).length) {
    throw new Error(
      "OpenConnector startup requires zero stored runtime tokens to verify independent authentication",
    );
  }
  await checkConnectionInventory(endpoint, options.ownsStoredConnection);
  await endpoint.checkAuthentication();
  await checkConnectionInventory(endpoint, options.ownsStoredConnection);
  if ((await tokenInventory(endpoint)).length) {
    throw new Error(
      "OpenConnector token inventory changed during the startup authentication check",
    );
  }
  return { journal, publicJournal };
}
async function startDeployment(options: PrepareOpenConnectorOptions) {
  const endpoint = connectorEndpoint(options);
  const { journal, publicJournal } = await prepareJournals(options, endpoint);
  const githubSmartHttp = await detectGithubGit(endpoint);
  const fence = new AbortController();
  const active = new Map<string, Record<string, unknown>>();
  const serialize = deploymentQueue(fence);
  async function inspect(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (fence.signal.aborted)
      throw Error("OpenConnector mint recovery is required before binding more work");
    const tokens = await tokenInventory(endpoint, signal);
    signal?.throwIfAborted();
    if (
      tokens.length !== active.size ||
      tokens.some((t) => !isDeepStrictEqual(t.record, active.get(t.id)))
    )
      throw Error("OpenConnector runtime token inventory changed");
    return checkConnectionInventory(endpoint, options.ownsStoredConnection, signal);
  }

  return {
    githubSmartHttp,
    publicIssuer: options.issuerIdentity,
    assertPublicRetired: () => {
      if (publicJournal?.entries().length) throw Error("Public token retirement is unconfirmed");
    },
    checkPublicProvider: () => checkPublicProvider(endpoint),
    retire: (target: StoredConnection) =>
      serialize(async () => {
        const rows = await inspect();
        const match = rows.find((r) => r.id === target.id);
        if (!match) return;
        if (
          !isDeepStrictEqual(match, target) ||
          rows.filter((r) => r.service === target.service && r.alias === target.alias).length !== 1
        )
          throw Error("Ambiguous connection retirement");
        await json(
          await endpoint.admin("DELETE", "/api/connections/" + encodeURIComponent(target.service), {
            connectionName: target.alias,
            revoke: true,
          }),
          "connection retirement",
        );
        if (
          (await checkConnectionInventory(endpoint, options.ownsStoredConnection)).some(
            (r) => r.id === target.id,
          )
        )
          throw Error("Connection retirement unconfirmed");
      }),
    fence: fence.signal,
    checkAuthentication: (signal?: AbortSignal) =>
      serialize(async () => {
        await inspect(signal);
        await endpoint.checkAuthentication(signal);
      }, signal),
    beforeDispatch: (signal?: AbortSignal) => {
      const inspection = serialize(() => inspect(signal), signal);
      return signal ? waitForInspection(inspection, signal) : inspection;
    },
    async mint(action: MintAction, ownerScope: string, signal?: AbortSignal) {
      if (fence.signal.aborted)
        throw new Error("OpenConnector mint recovery is required before binding more work");
      return serialize(async () => {
        await inspect(signal);
        const target = "publicIssuer" in action ? publicJournal : journal;
        if (!target) throw Error("Public grant journal unavailable");
        const token = await mintScopedToken(endpoint, target, action, ownerScope, signal);
        const id = String(token.record.id);
        active.set(id, { ...token.record, lastUsedAt: undefined });
        return {
          ownerPost: token.ownerPost,
          available: token.available,
          metadata: token.metadata,
          call: token.call,
          github: token.github,
          revoke: () =>
            serialize(async () => {
              await token.revoke();
              active.delete(id);
            }),
        };
      }, signal);
    },
  };
}

export async function bindOwnerMcp(
  deployment: ConnectorDeployment,
  scope: string,
  current: () => boolean,
  stop: AbortSignal,
  confirmed: (storedIds: readonly string[]) => boolean,
) {
  const runtime = deployments.get(deployment);
  if (!runtime || !current()) return;
  const eligible = async (signal?: AbortSignal) => {
    const inventory = await runtime.beforeDispatch(signal);
    const ids = inventory.filter((r) => r.scope === scope).map((r) => r.id);
    return ids.length && current() && confirmed(ids) ? ids : undefined;
  };
  // Drain initial inspection on retirement rather than surfacing an aborted
  // pre-mint lookup as an unconfirmed revoke to /forget.
  const ownerConnections = await eligible();
  if (!ownerConnections || !current()) return;
  const token = await runtime.mint({ ownerConnections }, scope);
  if (!current()) {
    await token.revoke();
    return;
  }
  return {
    revoke: token.revoke,
    async post(body: string, caller?: AbortSignal) {
      const signal = AbortSignal.any([stop, deployment.fence, ...(caller ? [caller] : [])]);
      signal.throwIfAborted();
      if (!(await eligible(signal)) || !current()) throw Error("Owner MCP work retired");
      const response = await token.ownerPost(body, signal);
      if (!current()) throw Error("Owner MCP work retired");
      return response;
    },
  };
}

interface ComputerGithubForward {
  deployment: ConnectorDeployment;
  connection: StoredConnection;
  current(): boolean;
  verify?(): Promise<boolean>;
  route: "git" | "api";
  request: {
    method: string;
    path: string;
    body: Buffer;
    signal: AbortSignal;
    submitted?(): void;
    trackRevoke?(revoke: () => Promise<void>): () => void;
    beforeSend?(): Promise<boolean>;
  };
}
async function githubRequest(
  endpoint: Endpoint,
  token: string,
  { connection, route, request }: ComputerGithubForward,
) {
  const { path, method, body, signal } = request;
  const headers = new Headers({ authorization: `Bearer ${token}` });
  const abort = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  if (route === "git") {
    const m =
      /^\/[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[\w.-]{1,100}\.git\/(?:info\/refs\?service=(git-(?:upload|receive)-pack)|(git-(?:upload|receive)-pack))$/.exec(
        path,
      );
    if (
      !m ||
      method !== (m[1] ? "GET" : "POST") ||
      /^(?:\.|\.\.)$/.test(connection.id) ||
      !/^[\w-]+$/.test(connection.id)
    )
      throw Error("Unsupported Git request");
    if (m[2]) headers.set("content-type", `application/x-${m[2]}-request`);
    request.submitted?.();
    const res = await endpoint.runtime(`/v1/git/github/${connection.id}${path}`, {
      method,
      headers,
      body: m[2] ? new Uint8Array(body) : undefined,
      signal: abort,
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      return { status: res.status, body: Buffer.alloc(0) };
    }
    const type = `application/x-${m[1] ?? m[2]}-${m[1] ? "advertisement" : "result"}`;
    if (res.headers.get("content-type") !== type) {
      await res.body?.cancel();
      throw Error("Invalid Git response type");
    }
    return { status: 200, contentType: type, body: await boundedBytes(res, 256 * 1024 * 1024) };
  }
  if (!path.startsWith("/") || path.startsWith("//") || /[\\#\s]/.test(path))
    throw Error("Unsupported API path");
  headers.set("x-oo-connector-app-id", connection.id);
  headers.set("content-type", "application/json");
  const payload = JSON.stringify({
    method,
    endpoint: path,
    body: body.length ? JSON.parse(body.toString()) : undefined,
  });
  request.submitted?.();
  const response = await endpoint.runtime("/v1/proxy/github", {
    headers,
    method: "POST",
    body: payload,
    signal: abort,
  });
  if (!response.ok) {
    let status = response.status;
    if (status >= 400 && response.headers.get("content-type")?.includes("application/json")) {
      const envelope: unknown = JSON.parse(await boundedReply(response));
      if (
        isRecord(envelope) &&
        envelope.success === false &&
        isRecord(envelope.data) &&
        envelope.data.status === 401
      )
        status = 401;
    } else await response.body?.cancel();
    return { status, body: Buffer.alloc(0) };
  }
  const result = await json(response, "GitHub response");
  if (
    !isRecord(result) ||
    result.success !== true ||
    !isRecord(result.data) ||
    typeof result.data.status !== "number"
  )
    throw Error("Invalid GitHub reply");
  return { status: result.data.status, body: Buffer.from(JSON.stringify(result.data.data) ?? "") };
}
export async function forwardComputerGithub(options: ComputerGithubForward) {
  const { deployment, connection, current, request } = options;
  const runtime = deployments.get(deployment);
  const live = () => !deployment.fence.aborted && !request.signal.aborted && current();
  if (!runtime || !deployment.githubSmartHttp || connection.service !== "github" || !live())
    throw Error("No current GitHub computer");
  const check = async () => {
    const rows = await runtime.beforeDispatch();
    if (!live() || !rows.some((row) => isDeepStrictEqual(row, connection)))
      throw Error("GitHub computer grant changed");
  };
  await check();
  if (!live()) throw Error("GitHub computer retired");
  const mint = runtime.mint({ githubConnection: connection.id }, connection.scope);
  const lifetime = AbortSignal.any([
    request.signal,
    deployment.fence,
    AbortSignal.timeout(120_000),
  ]);
  let deleting: Promise<void> | undefined;
  const revoke = () => (deleting ??= mint.then((token) => token.revoke()));
  const untrack = request.trackRevoke?.(revoke);
  const retire = () => {
    void revoke().catch(() => undefined);
  };
  lifetime.addEventListener("abort", retire, { once: true });
  try {
    const token = await mint;
    lifetime.throwIfAborted();
    await check();
    if (
      (options.verify && !(await options.verify())) ||
      (request.beforeSend && !(await request.beforeSend())) ||
      !live()
    )
      throw Error("GitHub computer changed before dispatch");
    lifetime.throwIfAborted();
    const reply = await token.github({ ...options, request: { ...request, signal: lifetime } });
    if (!live()) throw Error("GitHub computer grant changed");
    return reply;
  } finally {
    lifetime.removeEventListener("abort", retire);
    await revoke();
    untrack?.();
  }
}
export async function bindPublicTopStories(
  deployment: ConnectorDeployment,
  work: PublicWorkAdmission,
) {
  const { current } = work;
  const stop = AbortSignal.any([
    deployment.fence,
    AbortSignal.timeout(pilotLimits.timeoutMs),
    ...(work.signal ? [work.signal] : []),
  ]);
  const runtime = deployments.get(deployment);
  if (!runtime || !current() || deployment.fence.aborted) throw Error("Public work unavailable");
  await runtime.checkPublicProvider();
  if (!(await work.verify()) || !current() || stop.aborted) throw Error("Public work unavailable");
  const token = await runtime.mint(
    { publicIssuer: runtime.publicIssuer },
    publicReadPolicy(runtime.publicIssuer).scope,
    stop,
  );
  let closed = false;
  return Object.freeze({
    revoke: () => {
      closed = true;
      return token.revoke();
    },
    async read() {
      if (arguments.length || closed || !current()) throw Error("Public work unavailable");
      await runtime.checkPublicProvider();
      await runtime.beforeDispatch(stop);
      if (!(await work.verify()) || closed || !current() || stop.aborted)
        throw Error("Public work unavailable");
      const reply = await json(
        await token.call(publicStoryRequest, stop),
        "public read",
        pilotLimits.bytes,
        stop,
      );
      validatedPayload(reply);
      if (closed || !current() || deployment.fence.aborted) throw Error("Public work unavailable");
      return storyIds(reply);
    },
  });
}
export async function prepareOpenConnector(
  options: PrepareOpenConnectorOptions,
): Promise<ConnectorDeployment> {
  const runtime = await startDeployment(options);
  const deployment: ConnectorDeployment = Object.freeze({
    [deploymentBrand]: true as const,
    retire: runtime.retire,
    assertPublicRetired: runtime.assertPublicRetired,
    githubSmartHttp: runtime.githubSmartHttp,
    fence: runtime.fence,
  });
  deployments.set(deployment, runtime);
  return deployment;
}

function verifiedActions(grant: ConnectorGrant): Map<string, GrantAction> | undefined {
  if (
    !grant.version ||
    !/^p2:[a-f0-9]{64}$/.test(grant.ownerScope) ||
    !grant.connectionIds.length ||
    !grant.actions.length
  )
    return undefined;
  const connectionIds = new Set(grant.connectionIds);
  if ([...connectionIds].some((id) => !id || id !== id.trim())) return undefined;
  const actions = new Map<string, GrantAction>();
  for (const action of grant.actions) {
    const { id, connectionId, connectionName, output } = action;
    if (
      actions.has(id) ||
      id.startsWith("hackernews.") ||
      !catalogAllows(id) ||
      !EXACT_ACTION_ID.test(id) ||
      !connectionIds.has(connectionId) ||
      !connectionName ||
      connectionName !== connectionName.trim()
    )
      return undefined;
    const fields = Object.entries(output ?? {});
    if (
      fields.some(
        ([, rule]) =>
          rule !== "boolean" &&
          rule !== "number" &&
          (!Array.isArray(rule) || !rule.every((choice: unknown) => typeof choice === "string")),
      )
    )
      return undefined;
    const shape = Object.fromEntries(
      fields.map(([field, rule]) => [field, typeof rule === "string" ? rule : [...rule]]),
    );
    actions.set(id, { id, connectionId, connectionName, output: shape });
  }
  return actions;
}

function parseEnrollmentReply(wire: string): unknown {
  const reply: unknown = JSON.parse(wire);
  if (JSON.stringify(reply) !== wire.trim()) throw Error("Ambiguous enrollment reply");
  return reply;
}

export async function readGithubEnrollmentActor(
  deployment: ConnectorDeployment,
  connection: { id: string; alias: string; principal: string; ownerScope: string },
  current: () => boolean,
  signal: AbortSignal,
) {
  const runtime = deployments.get(deployment);
  if (!runtime || !current()) return;
  const stop = AbortSignal.any([
    signal,
    deployment.fence,
    AbortSignal.timeout(pilotLimits.timeoutMs),
  ]);
  const id = "github.get_current_user";
  const action = { id, connectionId: connection.id, connectionName: connection.alias };
  await runtime.checkAuthentication(stop);
  if (!current() || stop.aborted) return;
  const token = await runtime.mint(action, connection.ownerScope, stop);
  try {
    if (!matchesReadMetadata(id, await token.metadata(id, stop))) return;
    const rows = await runtime.beforeDispatch(stop);
    if (
      !rows.some(
        (r) =>
          r.id === connection.id &&
          r.scope === connection.ownerScope &&
          r.service === "github" &&
          r.alias === connection.alias &&
          r.principal === connection.principal,
      ) ||
      stop.aborted ||
      !current()
    )
      return;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "execute_action",
        arguments: { actionId: id, connectionName: connection.alias, input: {} },
      },
    });
    const reply = await json(
      await token.call(body, stop),
      "enrollment identity",
      pilotLimits.bytes,
      stop,
      parseEnrollmentReply,
    );
    return current() && !stop.aborted ? githubEnrollmentActor(reply, connection) : undefined;
  } finally {
    await token.revoke();
  }
}
function githubEnrollmentActor(
  reply: unknown,
  connection: { id: string; alias: string; principal: string },
) {
  const p = validatedPayload(reply);
  const content = rpcResult(reply).content;
  if (
    !Array.isArray(content) ||
    (content[0]?.text !== "The complete result is available in structuredContent." &&
      content[0]?.text !== JSON.stringify(p))
  )
    return;
  if (
    !p.ok ||
    Object.keys(p).some(
      (k) => !["ok", "data", "connection", "executionId", "auditPersisted"].includes(k),
    ) ||
    typeof p.executionId !== "string" ||
    !p.executionId ||
    typeof p.auditPersisted !== "boolean"
  )
    return;
  const c = p.connection,
    d = p.data;
  if (
    !isRecord(c) ||
    c.id !== connection.id ||
    c.service !== "github" ||
    c.authType !== "oauth2" ||
    !isRecord(c.profile) ||
    c.profile.accountId !== connection.principal ||
    c.connectionName !== connection.alias
  )
    return;
  if (
    !isRecord(d) ||
    d.type !== "User" ||
    d.login !== connection.principal ||
    typeof d.login !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(d.login) ||
    typeof d.id !== "number" ||
    !Number.isSafeInteger(d.id) ||
    d.id <= 0
  )
    return;
  if (
    ["avatar_url", "html_url"].some((k) => k in d && typeof d[k] !== "string") ||
    ["name", "email", "bio", "company", "location"].some(
      (k) => k in d && d[k] !== null && typeof d[k] !== "string",
    )
  )
    return;
  return d.id;
}

function claimedMcpRequest(action: GrantAction, claim: EffectClaim) {
  const claimed = claim();
  if (!claimed) throw new OpenConnectorDenied("OpenConnector effect is not authorized", "stale");
  const { input, signal } = claimed;
  if (!validReadInput(action.id, input))
    throw new OpenConnectorDenied("OpenConnector effect is invalid", "invalid");
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "execute_action",
      arguments: { actionId: action.id, connectionName: action.connectionName, input },
    },
  });
  if (Buffer.byteLength(body) > MAX_MCP_REQUEST_BYTES)
    throw new OpenConnectorDenied("OpenConnector effect is too large", "invalid");
  return { body, signal };
}
async function verifyReadMetadata(
  actionId: string,
  token: { metadata(id: string, signal: AbortSignal): Promise<unknown> },
  signal: AbortSignal,
) {
  if (!pinnedAction(actionId)) return;
  const metadata = await token.metadata(actionId, signal).catch(() => undefined);
  if (!matchesReadMetadata(actionId, metadata))
    throw new OpenConnectorDenied("OpenConnector read metadata changed", "blocked");
}
function scopedTokenLease(signal?: AbortSignal) {
  type Runtime = Awaited<ReturnType<typeof startDeployment>>;
  const tokens = new Map<string, Awaited<ReturnType<Runtime["mint"]>>>();
  const lifetime = new AbortController();
  const abort = () => {
    void revoke().catch(() => undefined);
  };
  let revoking: Promise<void> | undefined;
  function revoke(): Promise<void> {
    lifetime.abort();
    signal?.removeEventListener("abort", abort);
    revoking ??= Promise.allSettled([...tokens.values()].map((token) => token.revoke())).then(
      (results) => {
        if (results.some((result) => result.status === "rejected")) {
          revoking = undefined;
          throw new Error("OpenConnector token revocation failed");
        }
      },
    );
    return revoking;
  }
  return {
    tokens,
    lifetime: lifetime.signal,
    revoke,
    track: () => signal?.addEventListener("abort", abort, { once: true }),
  };
}
export async function bindOpenConnector(
  options: BindOpenConnectorOptions,
): Promise<BoundOpenConnector | undefined> {
  const readGrant = options.currentGrant ?? (() => undefined);
  const grant = currentSnapshot(readGrant);
  if (!grant) return undefined;
  const actions = verifiedActions(grant);
  if (!actions) return undefined;
  const deployment = deployments.get(options.deployment);
  if (!deployment) throw new Error("OpenConnector deployment was not prepared");
  const pinned = structuredClone(grant);
  const selectionSignal = options.signal;
  const { tokens, lifetime, revoke, track } = scopedTokenLease(selectionSignal);
  await deployment.checkAuthentication(selectionSignal);
  try {
    for (const action of actions.values()) {
      if (!authorized()) break;
      const token = await deployment.mint(action, pinned.ownerScope, selectionSignal);
      tokens.set(action.id, token);
      selectionSignal?.throwIfAborted();
      await verifyReadMetadata(
        action.id,
        token,
        AbortSignal.any([
          AbortSignal.timeout(10_000),
          deployment.fence,
          ...(selectionSignal ? [selectionSignal] : []),
        ]),
      );
    }
  } catch (error) {
    await revoke();
    throw error;
  }
  if (!authorized()) {
    await revoke();
    return undefined;
  }

  track();
  function authorized(): boolean {
    return (
      !lifetime.aborted &&
      !selectionSignal?.aborted &&
      !deployment!.fence.aborted &&
      isDeepStrictEqual(currentSnapshot(readGrant), pinned)
    );
  }

  async function denyRevoked(): Promise<never> {
    await revoke();
    throw new OpenConnectorDenied("OpenConnector work is no longer authorized", "stale");
  }

  const call = async (
    actionId: string,
    claim: EffectClaim,
    caller?: AbortSignal,
  ): Promise<unknown> => {
    const action = actions.get(actionId);
    const token = tokens.get(actionId);
    if (!action || !token)
      throw new OpenConnectorDenied("OpenConnector action is not approved", "blocked");
    if (!authorized()) return denyRevoked();
    const deadline = AbortSignal.any([
      options.signal ?? AbortSignal.timeout(pilotLimits.timeoutMs),
      lifetime,
      options.deployment.fence,
      ...(caller ? [caller] : []),
    ]);
    await verifyReadMetadata(actionId, token, deadline);
    await deployment.beforeDispatch(deadline);
    if (deadline.aborted) throw cancelled();
    if (!authorized()) return denyRevoked();
    const { body, signal } = claimedMcpRequest(action, claim);
    if (!authorized()) return denyRevoked();
    if (signal?.aborted) throw cancelled();
    const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const reply = await json(await token.call(body, stop), "MCP request", pilotLimits.bytes, stop);
    if (authorized() && !stop.aborted) return safeMcpReply(reply, action.output);
    await revoke();
    throw new Error("OpenConnector work ended after submission");
  };

  return Object.freeze({
    actionIds: Object.freeze([...actions.keys()]),
    async available(actionId: string) {
      const token = tokens.get(actionId);
      if (!token || !authorized()) return false;
      await deployment.beforeDispatch();
      return authorized() && (await token.available(actionId)) && authorized();
    },
    execute: (actionId: string, input: Record<string, unknown>, signal?: AbortSignal) =>
      call(actionId, () => ({ input, signal }), signal),
    executeClaimed: call,
    revoke,
  });
}

export async function retireLegacyOpenConnectorTokens(options: ConnectorEndpoint): Promise<number> {
  const endpoint = connectorEndpoint(options);
  const tokens = (await tokenInventory(endpoint)).filter(
    (token) => LEGACY_TOKEN_NAME.test(token.name) && token.broad,
  );
  for (const token of tokens) await revokeToken(endpoint, token.id);
  return tokens.length;
}
