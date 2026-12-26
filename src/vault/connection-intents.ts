import { createHmac, randomUUID } from "node:crypto";
import { googleCloudService } from "./connector-binding/transport.js";
import { isRecord } from "../unknown-values.js";
import { equalHexDigest, isHttpsOrLoopbackUrl, privateDatabase } from "./private-database.js";

interface Intent {
  ownerScope: string;
  nonce: string;
  platform: string;
  installation: string;
  user: string;
  office: string;
  family: string;
  service: string;
  expiresAt: number;
}
interface Options {
  signingKey: Uint8Array;
  stateDir: string;
  endpoint: string;
  adminToken: string;
  fetch?: typeof globalThis.fetch;
  clock(): number;
}
const safeId = (s: unknown): s is string =>
  typeof s === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(s);
async function envelope(reply: Response) {
  if (!reply.ok) return;
  const json: unknown = await reply.json();
  return isRecord(json) && json.success === true && isRecord(json.data) ? json.data : undefined;
}

const email = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length <= 254 &&
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(v);
function verifiedConnection(
  data: unknown,
  service: string,
  ownerScope: string,
  expectedStatus: "active" | "reauth_required",
) {
  if (
    !isRecord(data) ||
    !safeId(data.id) ||
    data.service !== service ||
    data.scope !== ownerScope ||
    typeof data.providerAccountId !== "string" ||
    !data.providerAccountId.trim() ||
    data.status !== expectedStatus ||
    data.authType !== "oauth2" ||
    data.marketplace !== undefined ||
    typeof data.alias !== "string" ||
    !data.alias ||
    data.alias.trim() !== data.alias
  )
    return;
  const account = data.providerAccountId;
  const login =
    service === "github" &&
    typeof account === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(account) &&
    !/^\d+$/.test(account);
  const identity =
    service === googleCloudService
      ? email(data.verifiedEmail)
        ? data.verifiedEmail
        : undefined
      : email(account) || login
        ? String(account)
        : undefined;
  if (service === googleCloudService && (!identity || !/^[!-~]{1,255}$/.test(account))) return;
  return {
    id: data.id,
    alias: data.alias,
    identity,
    principal: data.providerAccountId,
    ownerScope,
  };
}
function issuer(options: Options, fence?: AbortSignal) {
  const url = new URL(options.endpoint);
  const { adminToken, fetch = globalThis.fetch } = options;
  if (
    !adminToken.trim() ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/mcp" ||
    !isHttpsOrLoopbackUrl(url)
  )
    throw new Error("Invalid OC issuer");
  function admin(
    path: string,
    method: "GET" | "POST",
    body?: { apiKey?: string; scope: string },
    signal?: AbortSignal,
  ) {
    fence?.throwIfAborted();
    return fetch(new URL(path, url.origin), {
      signal: signal && fence ? AbortSignal.any([signal, fence]) : (signal ?? fence),
      ...(method === "POST" ? { method, body: JSON.stringify(body ?? {}) } : { method }),
      redirect: "error",
      headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    });
  }
  return {
    origin: url.origin,
    admin,
    async connection(
      id: string,
      service: string,
      ownerScope: string,
      status: "active" | "reauth_required",
      signal?: AbortSignal,
    ) {
      if (!safeId(id)) return;
      try {
        const d = await envelope(
          await admin(`/v1/connections/by-id/${id}`, "GET", undefined, signal),
        );
        return d?.id === id ? verifiedConnection(d, service, ownerScope, status) : undefined;
      } catch {
        return;
      }
    },
  };
}
interface BoundRequest {
  ownerScope: string;
  db: ReturnType<typeof privateDatabase>["db"];
  current: () => boolean;
  clock: () => number;
  admin: ReturnType<typeof issuer>["admin"];
  nonce: string;
  service: string;
  expiresAt: number;
  binding: string;
  proof: (request: string, until: number) => string;
}
function bindStart({
  ownerScope,
  db,
  current,
  admin,
  clock,
  nonce,
  service,
  expiresAt,
  binding,
  proof,
}: BoundRequest) {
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
      const response = await admin(`/v1/connections/${service}/connect`, "POST", {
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
          .run(
            d.connectionRequestId,
            proof(d.connectionRequestId, until),
            until,
            clock() + 2000,
            nonce,
            binding,
          ).changes
      )
        return link.href;
      return undefined;
    } catch {
      return;
    }
  };
}
async function readCompletion(request: BoundRequest) {
  const { db, nonce, binding, service, admin, current } = request;
  if (!current()) return;
  const row = db
    .prepare("SELECT request,until,proof FROM requests WHERE nonce=? AND binding=?")
    .get(nonce, binding);
  if (
    !row ||
    !safeId(row.request) ||
    typeof row.until !== "number" ||
    !equalHexDigest(row.proof, request.proof(row.request, row.until))
  )
    return;
  const r = await envelope(await admin("/v1/connection-requests/" + row.request, "GET"));
  if (!current() || r?.connectionRequestId !== row.request || r.service !== service) return;
  if (r.status === "failed" || r.status === "expired") return { terminal: true as const };
  if (r.status === "connected" && safeId(r.appId)) return { id: r.appId, expiresAt: row.until };
  return undefined;
}
type PollStatus = "waiting" | "denied" | "expired" | "unavailable" | "unverified";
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
    const row = db
      .prepare(
        "UPDATE requests SET poll=?,next=? WHERE nonce=? AND binding=? AND phase='pending' AND next<=? AND until>? AND poll IS NULL RETURNING request,until,proof",
      )
      .get(ticket, clock() + 2000, nonce, binding, clock(), clock());
    if (
      !row ||
      !safeId(row.request) ||
      typeof row.until !== "number" ||
      !equalHexDigest(row.proof, proof(row.request, row.until))
    )
      return;
    let phase = "done";
    let status: PollStatus = "unverified";
    let delay = 2000;
    let app: string | undefined;
    try {
      const reply = await admin(`/v1/connection-requests/${row.request}`, "GET");
      const after = reply.headers.get("retry-after");
      if (after !== null) {
        const value = /^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - clock();
        delay = Number.isFinite(value) ? Math.max(delay, value) : Number.MAX_SAFE_INTEGER - clock();
      }
      if (reply.status === 429 || reply.status >= 500) {
        phase = "pending";
        status = "unavailable";
      } else {
        const d = await envelope(reply);
        if (d?.connectionRequestId === row.request && d.service === service) {
          if (d.status === "initiated") {
            phase = "pending";
            status = "waiting";
          } else if (d.status === "failed" || d.status === "cancelled" || d.status === "denied")
            status = "denied";
          else if (d.status === "expired") status = "expired";
          if (d.status === "connected" && safeId(d.appId)) app = d.appId;
        }
      }
    } catch {
      status = "unavailable";
      phase = "pending";
    }
    if (!current()) return;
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
  const key = Buffer.from(options.signingKey);
  if (key.length < 32) throw new Error("Missing enrollment signing key");
  const { db, current: databaseCurrent } = privateDatabase(
    options.stateDir,
    "connection-intents.sqlite",
  );
  const current = () => !fence?.aborted && databaseCurrent();
  db.exec(
    `CREATE TABLE IF NOT EXISTS requests(nonce TEXT PRIMARY KEY,binding TEXT NOT NULL,request TEXT UNIQUE,proof TEXT,until INTEGER NOT NULL,next INTEGER NOT NULL,phase TEXT NOT NULL,poll TEXT)`,
  );
  return {
    close() {
      db.close();
      key.fill(0);
    },
    connection: (id: string, service: string, ownerScope: string, signal?: AbortSignal) =>
      current() ? server.connection(id, service, ownerScope, "active", signal) : undefined,
    async needsReauth(
      service: string,
      binding: readonly [string, string, string, string],
      signal: AbortSignal,
    ) {
      const [id, alias, ownerScope, principal] = binding;
      if (!current() || !id || !ownerScope) return false;
      const detail = await server.connection(id, service, ownerScope, "reauth_required", signal);
      return !!detail && detail.alias === alias && detail.principal === principal;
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
}
