import { randomUUID } from "node:crypto";
import { isRecord } from "../../unknown-values.js";

export interface ConnectorGrant {
  readonly version: string;
  readonly connectionIds: readonly string[];
  readonly actions: readonly { readonly id: string; readonly connectionName: string }[];
}

export interface ConnectorEndpoint {
  endpoint: string;
  adminToken: string;
  fetch?: typeof globalThis.fetch;
}

interface BindOpenConnectorOptions extends ConnectorEndpoint {
  currentGrant?: () => ConnectorGrant | undefined;
}

export interface BoundOpenConnector {
  readonly actionIds: readonly string[];
  execute(actionId: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  revoke(): Promise<void>;
}

export class OpenConnectorDenied extends Error {}

const EXACT_ACTION_ID = /^[^\s.*]+\.[^\s*]+$/;
const TOKEN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const LEGACY_TOKEN_NAME = /^(?:mikan:slack:[^:]+:|mikan:github:)\S/;
const SECRET_HEADERS =
  /^(?:headers|authorization|proxy-authorization|cookie|set-cookie|(?:x-)?api-key)$/i;
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
const MAX_MCP_REQUEST_BYTES = 256 * 1024;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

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

  const origin = url.origin;

  async function request(target: URL, init: RequestInit, operation: string): Promise<Response> {
    try {
      return await fetchFn(target, { ...init, redirect: "error" });
    } catch {
      throw new Error(`OpenConnector ${operation} failed`);
    }
  }

  function admin(method: string, path: string, body?: object) {
    return request(
      new URL(path, origin),
      {
        method,
        headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      },
      "token administration",
    );
  }

  return {
    admin,
    async revoke(id: string) {
      const response = await admin("DELETE", `/api/runtime-tokens/${id}`);
      if (!response.ok && response.status !== 404) {
        throw new Error(`OpenConnector token revocation failed (HTTP ${response.status})`);
      }
    },
    mcp(token: string, body: string, signal?: AbortSignal) {
      const timeout = AbortSignal.timeout(120_000);
      return request(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2025-03-26",
          },
          body,
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        },
        "MCP request",
      );
    },
  };
}

async function boundedReply(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  let size = 0;
  let text = "";
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_REPLY_BYTES) {
        await reader.cancel();
        throw new Error("OpenConnector response is too large");
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

async function json(response: Response, operation: string): Promise<unknown> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`OpenConnector ${operation} failed (HTTP ${response.status})`);
  }
  try {
    const text = await boundedReply(response);
    if (!response.headers.get("content-type")?.startsWith("text/event-stream"))
      return JSON.parse(text);
    const frames = text.split(/\r?\n\r?\n/);
    const data = frames.flatMap((frame) => {
      const lines = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"));
      return lines.length ? [lines.map((line) => line.slice(5).replace(/^ /, "")).join("\n")] : [];
    });
    if (data.length !== 1) throw new Error();
    return JSON.parse(data[0]!);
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

function modelValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return secrets.some((secret) => value.includes(secret)) ? "[redacted]" : value;
  }
  if (Array.isArray(value)) return value.map((item) => modelValue(item, secrets));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) =>
      SECRET_HEADERS.test(key) || secrets.some((secret) => key.includes(secret))
        ? []
        : [[key, modelValue(item, secrets)]],
    ),
  );
}

function safeMcpReply(reply: unknown, secrets: readonly string[]): unknown {
  if (
    !isRecord(reply) ||
    reply.jsonrpc !== "2.0" ||
    reply.id !== 1 ||
    !isRecord(reply.result) ||
    !isRecord(reply.result.structuredContent) ||
    typeof reply.result.structuredContent.ok !== "boolean"
  )
    throw new Error("OpenConnector MCP request failed");
  return modelValue(reply.result.structuredContent, secrets);
}

function currentSnapshot(read: () => ConnectorGrant | undefined): ConnectorGrant | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export async function bindOpenConnector(
  options: BindOpenConnectorOptions,
): Promise<BoundOpenConnector | undefined> {
  const readGrant = options.currentGrant ?? (() => undefined);
  const grant = currentSnapshot(readGrant);
  if (!grant?.version || !grant.connectionIds.length || !grant.actions.length) return undefined;
  const connectionIds = [...new Set(grant.connectionIds)];
  if (connectionIds.some((id) => !id || id !== id.trim())) return undefined;
  const version = grant.version;
  const actions = new Map(grant.actions.map(({ id, connectionName }) => [id, connectionName]));
  if (
    actions.size !== grant.actions.length ||
    [...actions].some(
      ([id, alias]) => !EXACT_ACTION_ID.test(id) || !alias || alias !== alias.trim(),
    )
  )
    return undefined;
  const actionIds = Object.freeze([...actions.keys()]);
  const endpoint = connectorEndpoint(options);
  const name = `mikan-dm:${randomUUID()}`;
  const policy = {
    name,
    allowedConnections: connectionIds,
    allowedActions: actionIds,
    blockedActions: [],
    allowedProxies: [],
    allowedTriggers: [],
  };
  const created = await json(
    await endpoint.admin("POST", "/api/runtime-tokens", policy),
    "token creation",
  );
  const record = isRecord(created) && isRecord(created.record) ? created.record : undefined;
  const id = typeof record?.id === "string" && TOKEN_ID.test(record.id) ? record.id : undefined;
  const token = isRecord(created) && typeof created.token === "string" ? created.token : "";
  let closed = false;
  let revoking: Promise<void> | undefined;
  function revoke(): Promise<void> {
    closed = true;
    if (!id) return Promise.resolve();
    revoking ??= endpoint.revoke(id).catch(() => {
      revoking = undefined;
      throw new Error("OpenConnector token revocation failed");
    });
    return revoking;
  }

  if (
    !id ||
    !/^oct_[A-Za-z0-9_-]+$/.test(token) ||
    record?.name !== name ||
    !sameStrings(record.allowedConnections, connectionIds) ||
    !sameStrings(record.allowedActions, actionIds) ||
    !sameStrings(record.allowedProxies, []) ||
    !sameStrings(record.allowedTriggers, [])
  ) {
    await revoke();
    throw new Error("OpenConnector did not issue the requested scoped token");
  }
  if (currentSnapshot(readGrant)?.version !== version) {
    await revoke();
    return undefined;
  }
  const secrets = [options.adminToken.trim(), token];

  function authorized(): boolean {
    return !closed && currentSnapshot(readGrant)?.version === version;
  }

  async function denyRevoked(): Promise<never> {
    await revoke();
    throw new OpenConnectorDenied("OpenConnector work is no longer authorized");
  }

  async function call(
    actionId: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const connectionName = actions.get(actionId);
    if (!connectionName) throw new OpenConnectorDenied("OpenConnector action is not approved");
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "execute_action", arguments: { actionId, connectionName, input } },
    });
    if (Buffer.byteLength(body) > MAX_MCP_REQUEST_BYTES) {
      throw new OpenConnectorDenied("OpenConnector effect is too large");
    }
    if (!authorized()) return denyRevoked();
    if (signal?.aborted) throw new OpenConnectorDenied("OpenConnector effect was cancelled");
    const reply = await json(await endpoint.mcp(token, body, signal), "MCP request");
    if (authorized()) return safeMcpReply(reply, secrets);
    await revoke();
    throw new Error("OpenConnector work ended after submission");
  }

  return Object.freeze({
    actionIds,
    execute: call,
    revoke,
  });
}

export async function retireLegacyOpenConnectorTokens(options: ConnectorEndpoint): Promise<number> {
  const endpoint = connectorEndpoint(options);
  const tokens = await json(await endpoint.admin("GET", "/api/runtime-tokens"), "token inventory");
  if (!Array.isArray(tokens)) throw new Error("OpenConnector returned an invalid token inventory");
  const ids: string[] = [];
  for (const token of tokens) {
    if (
      !isRecord(token) ||
      typeof token.id !== "string" ||
      !TOKEN_ID.test(token.id) ||
      typeof token.name !== "string" ||
      !Array.isArray(token.allowedConnections)
    ) {
      throw new Error("OpenConnector returned an invalid token inventory");
    }
    if (LEGACY_TOKEN_NAME.test(token.name) && !token.allowedConnections.length) ids.push(token.id);
  }
  for (const id of ids) await endpoint.revoke(id);
  return ids.length;
}
