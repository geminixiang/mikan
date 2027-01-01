import { cloudMcpService, cloudMcpConsent } from "../cloud-mcp-consent.js";
import type { DatabaseSync } from "node:sqlite";
import { Value } from "typebox/value";
import { Type } from "typebox";
import type { Intent } from "./types.js";
import { createHmac, randomUUID } from "node:crypto";
import {
  connectorData,
  googleCloudService,
  type ConnectorEndpoint,
  validConnectorId,
} from "./connector-binding/transport.js";
import { isRecord } from "../unknown-values.js";
import {
  equalHexDigest,
  validatedIssuer,
  signedDatabase,
  type SignedStore,
} from "./private-database.js";

const intentSchema = Type.Object(
  {
    nonce: Type.String(),
    ownerScope: Type.String({ pattern: "^p2:[a-f0-9]{64}$" }),
    platform: Type.String(),
    installation: Type.String(),
    user: Type.String(),
    office: Type.String(),
    family: Type.String(),
    service: Type.String(),
    cloudMcp: Type.Optional(Type.Literal(cloudMcpConsent)),
    expiresAt: Type.Number(),
  },
  { additionalProperties: false },
);
export function readIntent(body: string) {
  try {
    const intent: unknown = JSON.parse(body);
    return Value.Check(intentSchema, intent) ? intent : undefined;
  } catch {
    return undefined;
  }
}
interface Options extends ConnectorEndpoint, SignedStore {
  clock(): number;
}
const safeId = (s: unknown): s is string => typeof s === "string" && validConnectorId(s);
async function envelope(reply: Response) {
  if (!reply.ok) return;
  return connectorData(await reply.json());
}

const email = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 254 &&
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(v);
function verifiedConnection(data: unknown, service: string, ownerScope: string) {
  if (
    !isRecord(data) ||
    !safeId(data.id) ||
    data.service !== service ||
    data.scope !== ownerScope ||
    typeof data.providerAccountId !== "string" ||
    !data.providerAccountId.trim() ||
    (data.status !== "active" && data.status !== "reauth_required") ||
    data.authType !== "oauth2" ||
    data.marketplace !== undefined ||
    typeof data.alias !== "string" ||
    !data.alias ||
    data.alias.trim() !== data.alias
  )
    return;
  const { id, alias, providerAccountId: principal, status } = data;
  if (service === googleCloudService || service === cloudMcpService) {
    if (service === cloudMcpService && principal.includes("@")) return;
    if (!email(data.verifiedEmail) || !/^[!-~]{1,255}$/.test(principal)) return;
    return { id, alias, status, identity: data.verifiedEmail, principal, ownerScope };
  }
  const login =
    service === "github" &&
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(principal) &&
    !/^\d+$/.test(principal);
  const identity = email(principal) || login ? principal : undefined;
  return { id, alias, status, identity, principal, ownerScope };
}
function issuer(options: Options, fence?: AbortSignal) {
  const url = new URL(options.endpoint);
  const { adminToken, fetch = globalThis.fetch } = options;
  if (!validatedIssuer(url, adminToken) || url.pathname !== "/mcp")
    throw new Error("Invalid OC issuer");
  function admin(path: string, signal?: AbortSignal, body?: { scope: string }) {
    fence?.throwIfAborted();
    return fetch(new URL(path, url.origin), {
      signal: signal && fence ? AbortSignal.any([signal, fence]) : (signal ?? fence),
      ...(body ? { method: "POST", body: JSON.stringify(body) } : { method: "GET" }),
      redirect: "error",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    });
  }
  return {
    origin: url.origin,
    admin,
    async connection(id: string, service: string, ownerScope: string, signal?: AbortSignal) {
      if (!safeId(id)) return;
      try {
        const d = await envelope(await admin(`/v1/connections/by-id/${id}`, signal));
        return d?.id === id ? verifiedConnection(d, service, ownerScope) : undefined;
      } catch {
        return;
      }
    },
  };
}
interface BoundRequest extends Pick<Intent, "ownerScope" | "service" | "nonce" | "expiresAt"> {
  db: DatabaseSync;
  current: () => boolean;
  clock: () => number;
  admin: ReturnType<typeof issuer>["admin"];
  binding: string;
  proof: (request: string, until: number) => string;
}
function bindStart(request: BoundRequest) {
  const { ownerScope, nonce, service, expiresAt } = request;
  const { db, current, admin, clock, binding, proof } = request;
  return async function start() {
    if (
      arguments.length ||
      !safeId(service) ||
      !safeId(nonce) ||
      !current() ||
      expiresAt <= clock()
    )
      return;
    if (
      !db
        .prepare("INSERT OR IGNORE INTO requests VALUES(?,?,NULL,NULL,?,0,'creating',NULL)")
        .run(nonce, binding, expiresAt).changes
    )
      return;
    try {
      const response = await admin(`/v1/connections/${service}/connect`, undefined, {
        scope: ownerScope,
      });
      if (response.status === 400) {
        const failure: unknown = await response.json();
        if (
          current() &&
          isRecord(failure) &&
          failure.success === false &&
          failure.errorCode === "oauth_client_config_required"
        )
          return { missingOAuthClient: true as const };
        return;
      }
      const d = await envelope(response);
      if (
        !d ||
        d.status !== "initiated" ||
        !safeId(d.connectionRequestId) ||
        typeof d.expiresAt !== "string" ||
        typeof d.authorizationUrl !== "string" ||
        !current()
      )
        return;
      const id = d.connectionRequestId;
      const link = new URL(d.authorizationUrl);
      const until = Math.min(expiresAt, Date.parse(d.expiresAt));
      if (
        !Number.isFinite(until) ||
        until <= clock() ||
        link.protocol !== "https:" ||
        link.username ||
        link.password
      )
        return;
      if (
        db
          .prepare(
            "UPDATE requests SET request=?,proof=?,until=?,next=?,phase='pending' WHERE nonce=? AND binding=? AND phase='creating'",
          )
          .run(id, proof(id, until), until, clock() + 2000, nonce, binding).changes
      )
        return link.href;
      return undefined;
    } catch {
      return;
    }
  };
}
function verifiedRequest(row: Record<string, unknown> | undefined, proof: BoundRequest["proof"]) {
  if (
    !row ||
    !safeId(row.request) ||
    typeof row.until !== "number" ||
    !equalHexDigest(row.proof, proof(row.request, row.until))
  )
    return;
  return { request: row.request, until: row.until };
}
async function readCompletion(request: BoundRequest) {
  const { db, nonce, binding, service, admin, current } = request;
  if (!current()) return;
  const stored = db
    .prepare("SELECT request,until,proof FROM requests WHERE nonce=? AND binding=?")
    .get(nonce, binding);
  const row = verifiedRequest(stored, request.proof);
  if (!row) return;
  const r = await envelope(await admin("/v1/connection-requests/" + row.request));
  if (!current() || r?.connectionRequestId !== row.request || r.service !== service) return;
  if (r.status === "failed" || r.status === "expired") return { terminal: true as const };
  if (r.status === "connected" && safeId(r.appId)) return { id: r.appId, expiresAt: row.until };
  return undefined;
}
export type PollStatus = "waiting" | "denied" | "expired" | "unavailable" | "unverified";
function bindPoll({ db, current, admin, clock, nonce, service, binding, proof }: BoundRequest) {
  return async function poll() {
    if (arguments.length || !current()) return;
    const expired = db
      .prepare(
        "UPDATE requests SET phase='done' WHERE nonce=? AND binding=? AND phase='pending' AND until<=?",
      )
      .run(nonce, binding, clock());
    if (expired.changes) return { status: "expired" as const };
    const ticket = randomUUID();
    const stored = db
      .prepare(
        "UPDATE requests SET poll=?,next=? WHERE nonce=? AND binding=? AND phase='pending' AND next<=? AND until>? AND poll IS NULL RETURNING request,until,proof",
      )
      .get(ticket, clock() + 2000, nonce, binding, clock(), clock());
    const row = verifiedRequest(stored, proof);
    if (!row) return;
    let status: PollStatus = "unverified";
    let delay = 2000;
    let app: string | undefined;
    try {
      const reply = await admin(`/v1/connection-requests/${row.request}`);
      const after = reply.headers.get("retry-after");
      if (after !== null) {
        const value = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - clock();
        delay = Number.isFinite(value) ? Math.max(delay, value) : Number.MAX_SAFE_INTEGER - clock();
      }
      if (reply.status === 429 || reply.status >= 500) {
        status = "unavailable";
      } else {
        const d = await envelope(reply);
        if (d?.connectionRequestId === row.request && d.service === service) {
          if (d.status === "initiated") {
            status = "waiting";
          } else if (d.status === "failed" || d.status === "cancelled" || d.status === "denied")
            status = "denied";
          else if (d.status === "expired") status = "expired";
          if (d.status === "connected" && safeId(d.appId)) app = d.appId;
        }
      }
    } catch {
      status = "unavailable";
    }
    if (!current()) return;
    const phase = status === "unavailable" || status === "waiting" ? "pending" : "done";
    const used = db
      .prepare(
        "UPDATE requests SET phase=?,next=?,poll=NULL WHERE nonce=? AND binding=? AND poll=? AND until>?",
      )
      .run(phase, clock() + delay, nonce, binding, ticket, clock());
    if (!used.changes) return;
    return app ? { id: app, expiresAt: row.until } : { status };
  };
}
export function openConnectionIntents(options: Options, fence?: AbortSignal) {
  const server = issuer(options, fence);
  return signedDatabase(options, "enrollment", ({ db, key, current: databaseCurrent, close }) => {
    const current = () => !fence?.aborted && databaseCurrent();
    db.exec(
      `CREATE TABLE IF NOT EXISTS requests(nonce TEXT PRIMARY KEY,binding TEXT NOT NULL,request TEXT UNIQUE,proof TEXT,until INTEGER NOT NULL,next INTEGER NOT NULL,phase TEXT NOT NULL,poll TEXT)`,
    );
    async function boundConnection(
      service: string,
      binding: readonly [string, string, string, string],
      signal: AbortSignal,
    ) {
      const [id, alias, ownerScope, principal] = binding;
      if (!current() || !id || !ownerScope) return;
      const detail = await server.connection(id, service, ownerScope, signal);
      if (!detail || detail.alias !== alias || detail.principal !== principal) return;
      return detail;
    }
    return {
      close,
      async connection(id: string, service: string, ownerScope: string, signal?: AbortSignal) {
        if (!current()) return;
        const detail = await server.connection(id, service, ownerScope, signal);
        return detail?.status === "active" ? detail : undefined;
      },
      boundConnection,
      async needsReauth(...args: Parameters<typeof boundConnection>) {
        return (await boundConnection(...args))?.status === "reauth_required";
      },
      bind(input: Intent) {
        const { nonce, service, expiresAt, ownerScope } = input;
        if (!/^p2:[0-9a-f]{64}$/.test(ownerScope))
          throw Error("Enrollment requires a personal scope");
        const binding = JSON.stringify([
          server.origin,
          ownerScope,
          input.platform,
          input.installation,
          input.user,
          input.office,
          input.family,
          service,
          expiresAt,
        ]);
        const request = {
          ownerScope,
          db,
          current,
          clock: options.clock,
          admin: server.admin,
          nonce,
          service,
          expiresAt,
          binding,
          proof: (id: string, until: number) =>
            createHmac("sha256", key)
              .update(JSON.stringify(["oc-intent-v2", binding, nonce, id, until]))
              .digest("base64url"),
        };
        return Object.freeze({
          completion: () => readCompletion(request),
          start: bindStart(request),
          poll: bindPoll(request),
        });
      },
    };
  });
}
