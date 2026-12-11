import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { Transform, type TransformCallback } from "node:stream";
import tls from "node:tls";
import type { MatchedFacts } from "./types.js";

export type ApprovedOrigin = "github.com" | "api.github.com";
export type RequestKind = "git" | "rest" | "graphql";
export type EffectClass = "read" | "mutation";
export type EgressOutcome = "acknowledged" | "refused" | "unknown";

export interface ClassifiedRequest {
  kind: RequestKind;
  effectClass: EffectClass;
  origin: ApprovedOrigin;
  method: string;
  target: string;
}

export interface Denial {
  deny: string;
}

export interface SubmittedRequest {
  id: number;
  routeId: string;
  uid: number;
  facts: MatchedFacts;
}

export type Decision =
  | { allow: true; authorization: string }
  | { allow: false; status: number; message: string };

export interface DispatchResult {
  id: number;
  status: number;
  outcome: EgressOutcome;
}

export interface Certificate {
  pem: string;
  der: Buffer;
  keyIdentifier: Buffer;
}

export interface CertificateAuthority {
  certificate: Certificate;
  name: string;
  key: KeyObject;
}

export interface ServerCertificate {
  cert: string;
  key: string;
}

export interface UpstreamAddress {
  host: string;
  port: number;
}

export interface SpoolLimits {
  directory: string;
  pushBytes: number;
  concurrentPushes: number;
}

export interface ControlOptions {
  input: Readable;
  output: Writable;
  peerUid: (socket: net.Socket) => Promise<number | undefined>;
  spool: SpoolLimits;
  dial?: (origin: ApprovedOrigin) => UpstreamAddress;
  diagnostics?: (message: string) => void;
}

export type HostMessage =
  | { type: "start"; upstreamCa: string | undefined }
  | { type: "open"; id: number; routeId: string; uid: number }
  | { type: "close"; routeId: string }
  | { type: "decide"; id: number; decision: Decision };

export type SidecarMessage =
  | { type: "ready"; ca: string }
  | { type: "opened"; id: number; port: number }
  | { type: "request"; request: SubmittedRequest }
  | { type: "result"; result: DispatchResult };

export const PUSH_SPOOL_BYTES = 256 * 1024 * 1024;
const APPROVED_ORIGINS: readonly ApprovedOrigin[] = ["github.com", "api.github.com"];

function approvedOrigin(host: string): ApprovedOrigin | undefined {
  return APPROVED_ORIGINS.find((origin) => origin === host);
}

const UPSTREAM_PORT = 443;
const READ_BODY_BYTES = 32 * 1024 * 1024;
const API_BODY_BYTES = 1024 * 1024;
const GIT_PATH =
  /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const GIT_SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);
const GRAPHQL_MUTATIONS = new Set([
  "addAssigneesToAssignable",
  "addComment",
  "addLabelsToLabelable",
  "addPullRequestReview",
  "addPullRequestReviewComment",
  "addReaction",
  "closeIssue",
  "closePullRequest",
  "convertPullRequestToDraft",
  "createIssue",
  "createPullRequest",
  "deleteIssueComment",
  "disablePullRequestAutoMerge",
  "enablePullRequestAutoMerge",
  "markPullRequestReadyForReview",
  "mergePullRequest",
  "removeAssigneesFromAssignable",
  "removeLabelsFromLabelable",
  "removeReaction",
  "reopenIssue",
  "reopenPullRequest",
  "requestReviews",
  "submitPullRequestReview",
  "updateIssue",
  "updateIssueComment",
  "updatePullRequest",
]);

const API_READ_ROOTS = new Set([
  "user",
  "users",
  "orgs",
  "repos",
  "repositories",
  "search",
  "notifications",
  "gists",
  "issues",
  "rate_limit",
  "meta",
  "licenses",
  "emojis",
  "gitignore",
  "codes_of_conduct",
  "events",
  "networks",
  "octocat",
  "zen",
]);
const API_SENSITIVE_SEGMENTS = new Set([
  "access_tokens",
  "app",
  "applications",
  "authorizations",
  "codespaces",
  "collaborators",
  "credential-authorizations",
  "credentials",
  "generate-jitconfig",
  "gpg_keys",
  "hooks",
  "installation",
  "installations",
  "invitations",
  "keys",
  "personal-access-token-requests",
  "personal-access-tokens",
  "public_emails",
  "registration-token",
  "remove-token",
  "runners",
  "secrets",
  "ssh_signing_keys",
  "token",
  "tokens",
]);
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const READ_METHODS = new Set(["GET", "HEAD"]);
const STRIPPED_REQUEST_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "proxy-connection",
  "expect",
  "content-length",
  "cookie",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "accept-encoding",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
]);
const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "set-cookie",
]);

function lengthOctets(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), lengthOctets(body.length), body]);
}

function sequence(...parts: Buffer[]): Buffer {
  return der(0x30, ...parts);
}

function objectId(dotted: string): Buffer {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const value of rest) {
    const encoded = [value % 128];
    for (let high = Math.floor(value / 128); high > 0; high = Math.floor(high / 128)) {
      encoded.unshift((high % 128) | 0x80);
    }
    bytes.push(...encoded);
  }
  return der(0x06, Buffer.from(bytes));
}

function positiveInteger(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  const trimmed = bytes.subarray(start);
  const padded = (trimmed[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed;
  return der(0x02, padded);
}

function bitString(unusedBits: number, bytes: Buffer): Buffer {
  return der(0x03, Buffer.from([unusedBits]), bytes);
}

function commonName(name: string): Buffer {
  return sequence(der(0x31, sequence(objectId("2.5.4.3"), der(0x0c, Buffer.from(name)))));
}

function validityTime(date: Date): Buffer {
  const iso = date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return date.getUTCFullYear() < 2050
    ? der(0x17, Buffer.from(`${iso.slice(2)}Z`))
    : der(0x18, Buffer.from(`${iso}Z`));
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  const flag = critical ? [der(0x01, Buffer.from([0xff]))] : [];
  return sequence(objectId(id), ...flag, der(0x04, value));
}

function pem(label: string, bytes: Buffer): string {
  const lines = bytes.toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

interface CertificateRequest {
  subject: string;
  publicKey: KeyObject;
  issuer: { name: string; key: KeyObject; keyIdentifier: Buffer };
  extensions: Buffer[];
  days: number;
}

function issueCertificate(request: CertificateRequest): Certificate {
  const signatureAlgorithm = sequence(objectId("1.2.840.10045.4.3.2"));
  const spki = request.publicKey.export({ type: "spki", format: "der" });
  const keyIdentifier = createHash("sha256").update(spki).digest().subarray(0, 20);
  const serial = randomBytes(16);
  serial[0] = (serial[0] ?? 0) & 0x7f;
  const now = Date.now();
  const issuer = request.issuer;
  const authority = sequence(der(0x80, issuer.keyIdentifier));
  const tbs = sequence(
    der(0xa0, positiveInteger(Buffer.from([2]))),
    positiveInteger(serial),
    signatureAlgorithm,
    commonName(issuer.name),
    sequence(
      validityTime(new Date(now - 3_600_000)),
      validityTime(new Date(now + request.days * 86_400_000)),
    ),
    commonName(request.subject),
    spki,
    der(
      0xa3,
      sequence(
        ...request.extensions,
        extension("2.5.29.14", false, der(0x04, keyIdentifier)),
        extension("2.5.29.35", false, authority),
      ),
    ),
  );
  const signature = sign("sha256", tbs, issuer.key);
  const certificate = sequence(tbs, signatureAlgorithm, bitString(0, signature));
  return { pem: pem("CERTIFICATE", certificate), der: certificate, keyIdentifier };
}

export function createCertificateAuthority(name: string): CertificateAuthority {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const keyIdentifier = createHash("sha256").update(spki).digest().subarray(0, 20);
  const certificate = issueCertificate({
    subject: name,
    publicKey,
    issuer: { name, key: privateKey, keyIdentifier },
    days: 730,
    extensions: [
      extension(
        "2.5.29.19",
        true,
        sequence(der(0x01, Buffer.from([0xff])), positiveInteger(Buffer.from([0]))),
      ),
      extension("2.5.29.15", true, bitString(1, Buffer.from([0x06]))),
    ],
  });
  return { certificate, name, key: privateKey };
}

export function issueServerCertificate(
  authority: CertificateAuthority,
  hostname: string,
): ServerCertificate {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const certificate = issueCertificate({
    subject: hostname,
    publicKey,
    issuer: {
      name: authority.name,
      key: authority.key,
      keyIdentifier: authority.certificate.keyIdentifier,
    },
    days: 397,
    extensions: [
      extension("2.5.29.19", true, sequence()),
      extension("2.5.29.15", true, bitString(7, Buffer.from([0x80]))),
      extension("2.5.29.37", false, sequence(objectId("1.3.6.1.5.5.7.3.1"))),
      extension("2.5.29.17", false, sequence(der(0x82, Buffer.from(hostname)))),
    ],
  });
  return {
    cert: certificate.pem + authority.certificate.pem,
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function unsafePath(path: string): boolean {
  return (
    !path.startsWith("/") ||
    path.includes("//") ||
    path.includes("\\") ||
    path.includes("%") ||
    path.split("/").some((segment) => segment === "." || segment === "..")
  );
}

function splitTarget(target: string): { path: string; query: URLSearchParams } | undefined {
  const index = target.indexOf("?");
  const path = index < 0 ? target : target.slice(0, index);
  if (unsafePath(path)) return undefined;
  return { path, query: new URLSearchParams(index < 0 ? "" : target.slice(index + 1)) };
}

function classifyGit(
  method: string,
  path: string,
  query: URLSearchParams,
): ClassifiedRequest | Denial {
  const match = GIT_PATH.exec(path);
  if (!match)
    return { deny: "only Git smart-HTTP clone, fetch and push are brokered on github.com" };
  const [, owner = "", repository = "", action = ""] = match;
  if (owner.startsWith(".") || repository.startsWith(".")) {
    return { deny: "unsupported repository path" };
  }
  const target = query.size > 0 ? `${path}?${query.toString()}` : path;
  const classified = (effectClass: EffectClass): ClassifiedRequest => ({
    kind: "git",
    effectClass,
    origin: "github.com",
    method,
    target,
  });
  if (action === "info/refs") {
    const service = query.get("service") ?? "";
    if (method !== "GET" || !GIT_SERVICES.has(service) || query.size !== 1) {
      return { deny: "unsupported Git discovery request" };
    }
    return classified("read");
  }
  if (method !== "POST" || query.size > 0) return { deny: "unsupported Git request" };
  return classified(action === "git-receive-pack" ? "mutation" : "read");
}

const GRAPHQL_TOKEN = /\.\.\.|[_A-Za-z][_0-9A-Za-z]*|-?\d[\d.eE+-]*|[{}()[\]:$!=@|&]/g;

interface GraphqlOperation {
  type: string;
  fields: string[];
}

class GraphqlReader {
  private index = 0;
  private readonly tokens: string[];

  constructor(code: string) {
    this.tokens = code.match(GRAPHQL_TOKEN) ?? [];
  }

  private peek(): string | undefined {
    return this.tokens[this.index];
  }

  private skipGroup(open: string, close: string): boolean {
    let depth = 0;
    do {
      const token = this.peek();
      if (token === undefined) return false;
      if (token === open) depth += 1;
      else if (token === close) depth -= 1;
      this.index += 1;
    } while (depth > 0);
    return true;
  }

  private skipUntilSelection(): boolean {
    while (this.peek() !== undefined && this.peek() !== "{") {
      if (this.peek() === "(") {
        if (!this.skipGroup("(", ")")) return false;
      } else {
        this.index += 1;
      }
    }
    return this.peek() === "{";
  }

  private skipFieldTail(): boolean {
    if (this.peek() === "(" && !this.skipGroup("(", ")")) return false;
    while (this.peek() === "@") {
      this.index += 2;
      if (this.peek() === "(" && !this.skipGroup("(", ")")) return false;
    }
    return this.peek() !== "{" || this.skipGroup("{", "}");
  }

  private selection(): string[] | undefined {
    this.index += 1;
    const fields: string[] = [];
    while (this.peek() !== "}") {
      const token = this.peek();
      if (token === undefined) return undefined;
      this.index += 1;
      if (token === "...") {
        fields.push("...");
        if (this.peek() === "on") this.index += 2;
        else if (this.peek() !== "{" && this.peek() !== "@") this.index += 1;
      } else {
        if (!/^[_A-Za-z]/.test(token)) return undefined;
        let name = token;
        if (this.peek() === ":") {
          name = this.tokens[this.index + 1] ?? "";
          this.index += 2;
        }
        fields.push(name);
      }
      if (!this.skipFieldTail()) return undefined;
    }
    this.index += 1;
    return fields;
  }

  operations(): GraphqlOperation[] | undefined {
    const operations: GraphqlOperation[] = [];
    while (this.peek() !== undefined) {
      const token = this.peek();
      if (token === "fragment") {
        if (!this.skipUntilSelection() || !this.skipGroup("{", "}")) return undefined;
        continue;
      }
      let type = "query";
      if (token === "query" || token === "mutation" || token === "subscription") {
        type = token;
        this.index += 1;
        if (!this.skipUntilSelection()) return undefined;
      } else if (token !== "{") {
        return undefined;
      }
      const fields = this.selection();
      if (!fields) return undefined;
      operations.push({ type, fields });
    }
    return operations;
  }
}

function graphqlEffect(body: Buffer): EffectClass | Denial {
  let document: unknown;
  try {
    document = JSON.parse(body.toString("utf8"));
  } catch {
    return { deny: "GraphQL request body must be JSON" };
  }
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return { deny: "batched GraphQL requests are not brokered" };
  }
  const query: unknown = Reflect.get(document, "query");
  if (typeof query !== "string") return { deny: "GraphQL request needs a query" };
  const code = query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*/g, " ");
  const operations = new GraphqlReader(code).operations();
  if (!operations || operations.length !== 1) {
    return { deny: "only a single classified GraphQL operation is brokered" };
  }
  const [operation] = operations;
  if (!operation || operation.type === "subscription") {
    return { deny: "GraphQL subscriptions are not brokered" };
  }
  if (operation.type === "query") return "read";
  const supported = operation.fields.every((name) => GRAPHQL_MUTATIONS.has(name));
  return supported && operation.fields.length > 0
    ? "mutation"
    : { deny: "this GraphQL mutation is not brokered" };
}

function apiWriteAllowed(segments: string[]): boolean {
  const [root, second, third] = segments;
  if (root === "repos" || root === "gists" || root === "notifications") return true;
  if (root === "user") return second === "repos" && segments.length === 2;
  if (root === "orgs") return third === "repos" && segments.length === 3;
  return false;
}

function classifyApi(
  method: string,
  target: string,
  path: string,
  body: Buffer,
): ClassifiedRequest | Denial {
  if (path === "/graphql") {
    if (method !== "POST" || target !== path) {
      return { deny: "GraphQL is brokered only as POST /graphql" };
    }
    const effectClass = graphqlEffect(body);
    if (typeof effectClass !== "string") return effectClass;
    return { kind: "graphql", effectClass, origin: "api.github.com", method, target };
  }
  const segments = path.split("/").slice(1);
  const root = segments[0] ?? "";
  if (!API_READ_ROOTS.has(root)) return { deny: "this GitHub API route is not brokered" };
  if (segments.some((segment) => API_SENSITIVE_SEGMENTS.has(segment.toLowerCase()))) {
    return { deny: "credential and access-management routes are not brokered" };
  }
  const classified = (effectClass: EffectClass): ClassifiedRequest => ({
    kind: "rest",
    effectClass,
    origin: "api.github.com",
    method,
    target,
  });
  if (READ_METHODS.has(method)) {
    return body.length === 0 ? classified("read") : { deny: "a read request carries no body" };
  }
  if (MUTATING_METHODS.has(method) && apiWriteAllowed(segments)) return classified("mutation");
  return { deny: "this GitHub API method is not brokered for this route" };
}

export function classifyRequest(
  origin: string,
  method: string,
  target: string,
  body: Buffer,
): ClassifiedRequest | Denial {
  const approved = approvedOrigin(origin);
  if (!approved) return { deny: "destination is not brokered" };
  const parts = splitTarget(target);
  if (!parts) return { deny: "unsupported request path" };
  if (approved === "github.com") {
    if (method === "GET" && body.length > 0) return { deny: "a read request carries no body" };
    return classifyGit(method, parts.path, parts.query);
  }
  return classifyApi(method, target, parts.path, body);
}

export interface BodyPolicy {
  limit: number;
  spool: boolean;
}

export function bodyPolicy(
  origin: ApprovedOrigin,
  method: string,
  target: string,
  pushLimit: number,
): BodyPolicy {
  const path = target.split("?")[0] ?? "";
  if (origin === "github.com" && method === "POST" && path.endsWith("/git-receive-pack")) {
    return { limit: pushLimit, spool: true };
  }
  return { limit: origin === "github.com" ? READ_BODY_BYTES : API_BODY_BYTES, spool: false };
}

export function approvedRedirect(origin: string, location: string): boolean {
  let url: URL;
  try {
    url = new URL(location, `https://${origin}/`);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    approvedOrigin(url.hostname) !== undefined &&
    !url.username &&
    !url.password
  );
}

export function credentialNeedles(authorization: string): Buffer[] {
  const [scheme = "", value = ""] = authorization.split(" ");
  if (scheme === "Basic") {
    const decoded = Buffer.from(value, "base64").toString();
    const secret = decoded.slice(decoded.indexOf(":") + 1);
    return [Buffer.from(value), Buffer.from(secret)].filter((needle) => needle.length >= 8);
  }
  return [Buffer.from(value)].filter((needle) => needle.length >= 8);
}

class EchoGuard extends Transform {
  private tail = Buffer.alloc(0);
  private readonly keep: number;
  private readonly needles: Buffer[];

  constructor(needles: Buffer[]) {
    super();
    this.needles = needles;
    this.keep = Math.max(...needles.map((needle) => needle.length)) - 1;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    const window = Buffer.concat([this.tail, chunk]);
    if (this.needles.some((needle) => window.includes(needle))) {
      done(new Error("upstream response repeated the credential"));
      return;
    }
    const cut = Math.max(0, window.length - this.keep);
    this.tail = window.subarray(cut);
    done(null, window.subarray(0, cut));
  }

  override _flush(done: TransformCallback): void {
    done(null, this.tail);
  }
}

function headerText(value: string | string[] | number | undefined): string {
  return Array.isArray(value) ? value.join(", ") : String(value ?? "");
}

function deny(
  response: http.ServerResponse,
  origin: ApprovedOrigin | undefined,
  status: number,
  message: string,
): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const text = `mikan egress: ${message}`;
  const body = origin === "api.github.com" ? JSON.stringify({ message: text }) : `${text}\n`;
  response.writeHead(status, {
    "content-type": origin === "api.github.com" ? "application/json" : "text/plain",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

interface RouteState {
  routeId: string;
  uid: number;
  server: net.Server;
  sockets: Set<net.Socket>;
}

interface TunnelContext {
  route: RouteState;
  origin: ApprovedOrigin;
}

interface CapturedBody {
  digest: string;
  size: number;
  memory: Buffer | undefined;
  spoolFile: string | undefined;
}

function upstreamHeaders(
  request: http.IncomingMessage,
  origin: ApprovedOrigin,
  authorization: string,
  size: number,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || STRIPPED_REQUEST_HEADERS.has(name)) continue;
    headers[name] = value;
  }
  headers.host = origin;
  headers["accept-encoding"] = "identity";
  headers["content-length"] = String(size);
  headers.authorization = authorization;
  return headers;
}

function responseHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const filtered: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || STRIPPED_RESPONSE_HEADERS.has(name)) continue;
    filtered[name] = value;
  }
  return filtered;
}

function outcomeOf(status: number): EgressOutcome {
  if (status < 400) return "acknowledged";
  return status < 500 ? "refused" : "unknown";
}

export interface EgressProxyOptions {
  decide: (request: Omit<SubmittedRequest, "id">) => Promise<{ id: number; decision: Decision }>;
  report: (result: DispatchResult) => void;
  peerUid: (socket: net.Socket) => Promise<number | undefined>;
  upstreamCa: string | undefined;
  spool: SpoolLimits;
  dial?: (origin: ApprovedOrigin) => UpstreamAddress;
  diagnostics?: (message: string) => void;
}

export interface EgressProxy {
  ca: string;
  openRoute(routeId: string, uid: number): Promise<number>;
  closeRoute(routeId: string): void;
  close(): void;
}

interface ProxyState {
  options: EgressProxyOptions;
  contexts: Map<ApprovedOrigin, tls.SecureContext>;
  routes: Map<string, RouteState>;
  tunnels: WeakMap<net.Socket, TunnelContext>;
  inner: http.Server;
  diagnostics: (message: string) => void;
  dial: (origin: ApprovedOrigin) => UpstreamAddress;
  activePushes: number;
}

interface Forward {
  id: number;
  request: http.IncomingMessage;
  response: http.ServerResponse;
  origin: ApprovedOrigin;
  authorization: string;
  body: CapturedBody;
}

class BodyTooLarge extends Error {}

function captureBody(
  request: http.IncomingMessage,
  limit: number,
  spoolFile: string | undefined,
): Promise<CapturedBody> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers["content-length"] ?? 0);
    if (declared > limit) {
      reject(new BodyTooLarge());
      return;
    }
    const hash = createHash("sha256");
    const chunks: Buffer[] = [];
    const sink = spoolFile ? createWriteStream(spoolFile, { mode: 0o600, flags: "wx" }) : undefined;
    let size = 0;
    const fail = (error: Error) => {
      request.unpipe();
      sink?.destroy();
      reject(error);
    };
    sink?.on("error", fail);
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        request.pause();
        fail(new BodyTooLarge());
        return;
      }
      hash.update(chunk);
      if (sink) {
        if (!sink.write(chunk)) {
          request.pause();
          sink.once("drain", () => request.resume());
        }
      } else {
        chunks.push(chunk);
      }
    });
    request.on("error", fail);
    request.on("aborted", () => fail(new Error("request aborted")));
    request.on("end", () => {
      const captured: CapturedBody = {
        digest: hash.digest("hex"),
        size,
        memory: sink ? undefined : Buffer.concat(chunks),
        spoolFile,
      };
      if (!sink) {
        resolve(captured);
        return;
      }
      sink.end(() => resolve(captured));
    });
  });
}

function admittedTunnel(state: ProxyState, request: http.IncomingMessage): TunnelContext | string {
  const socket = request.socket;
  if (!(socket instanceof tls.TLSSocket)) return "route is closed";
  const tunnel = state.tunnels.get(socket);
  if (!tunnel || !state.routes.has(tunnel.route.routeId)) return "route is closed";
  const host = headerText(request.headers.host).toLowerCase();
  if (socket.servername !== tunnel.origin) return "request host does not match the tunnel";
  if (host !== tunnel.origin && host !== `${tunnel.origin}:443`) {
    return "request host does not match the tunnel";
  }
  return tunnel;
}

async function withPushSlot(
  state: ProxyState,
  work: (spoolFile: string) => Promise<void>,
): Promise<boolean> {
  if (state.activePushes >= state.options.spool.concurrentPushes) return false;
  state.activePushes += 1;
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(state.options.spool.directory, "push-"));
    await work(join(directory, "body"));
  } finally {
    state.activePushes -= 1;
    if (directory) await rm(directory, { recursive: true, force: true });
  }
  return true;
}

async function handle(
  state: ProxyState,
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const tunnel = admittedTunnel(state, request);
  if (typeof tunnel === "string") {
    deny(response, undefined, tunnel === "route is closed" ? 403 : 421, tunnel);
    return;
  }
  const method = request.method ?? "";
  const target = request.url ?? "";
  const policy = bodyPolicy(tunnel.origin, method, target, state.options.spool.pushBytes);
  if (!policy.spool) {
    await exchange(state, { tunnel, request, response, limit: policy.limit, spoolFile: undefined });
    return;
  }
  const admitted = await withPushSlot(state, (spoolFile) =>
    exchange(state, { tunnel, request, response, limit: policy.limit, spoolFile }),
  );
  if (!admitted)
    deny(response, tunnel.origin, 503, "another push is in progress for this computer");
}

interface Exchange {
  tunnel: TunnelContext;
  request: http.IncomingMessage;
  response: http.ServerResponse;
  limit: number;
  spoolFile: string | undefined;
}

async function exchange(state: ProxyState, current: Exchange): Promise<void> {
  const { tunnel, request, response, limit, spoolFile } = current;
  const { route, origin } = tunnel;
  const method = request.method ?? "";
  const target = request.url ?? "";
  if (origin !== "api.github.com" || target.split("?")[0] !== "/graphql") {
    const precheck = classifyRequest(origin, method, target, Buffer.alloc(0));
    if ("deny" in precheck) {
      deny(response, origin, 403, precheck.deny);
      return;
    }
  }
  let body: CapturedBody;
  try {
    body = await captureBody(request, limit, spoolFile);
  } catch (error) {
    if (error instanceof BodyTooLarge) deny(response, origin, 413, "request body too large");
    else response.destroy();
    return;
  }
  const classified = classifyRequest(origin, method, target, body.memory ?? Buffer.alloc(0));
  if ("deny" in classified) {
    deny(response, origin, 403, classified.deny);
    return;
  }
  const facts: MatchedFacts = { ...classified, bodyDigest: body.digest, bodySize: body.size };
  const unavailable: Decision = { allow: false, status: 503, message: "authorization unavailable" };
  const { id, decision } = await state.options
    .decide({ routeId: route.routeId, uid: route.uid, facts })
    .catch(() => ({ id: 0, decision: unavailable }));
  if (!decision.allow) {
    deny(response, origin, decision.status, decision.message);
    return;
  }
  if (!state.routes.has(route.routeId)) {
    state.options.report({ id, status: 0, outcome: "refused" });
    deny(response, origin, 403, "route is closed");
    return;
  }
  await forward(state, {
    id,
    request,
    response,
    origin,
    authorization: decision.authorization,
    body,
  });
}

function relayResponse(forwarded: Forward, incoming: http.IncomingMessage): void {
  const { response, origin, authorization } = forwarded;
  const needles = credentialNeedles(authorization);
  const echoed = Object.values(incoming.headers).some((value) =>
    needles.some((needle) => headerText(value).includes(needle.toString())),
  );
  if (echoed) {
    incoming.destroy();
    deny(response, origin, 502, "upstream response repeated the credential");
    return;
  }
  const location = incoming.headers.location;
  if (location !== undefined && !approvedRedirect(origin, headerText(location))) {
    incoming.destroy();
    deny(response, origin, 502, "redirect to an unapproved destination was blocked");
    return;
  }
  response.writeHead(incoming.statusCode ?? 502, responseHeaders(incoming.headers));
  const guard = new EchoGuard(needles);
  guard.on("error", () => {
    incoming.destroy();
    response.destroy();
  });
  incoming.pipe(guard).pipe(response);
}

function forward(state: ProxyState, forwarded: Forward): Promise<void> {
  const { id, request, response, origin, authorization, body } = forwarded;
  const address = state.dial(origin);
  let reported = false;
  let connected = false;
  const report = (status: number, outcome: EgressOutcome) => {
    if (reported) return;
    reported = true;
    state.options.report({ id, status, outcome });
  };
  return new Promise((resolve) => {
    const upstream = https.request({
      host: address.host,
      port: address.port,
      servername: origin,
      ca: state.options.upstreamCa,
      method: request.method,
      path: request.url,
      headers: upstreamHeaders(request, origin, authorization, body.size),
      agent: false,
    });
    upstream.on("socket", (socket) => socket.once("secureConnect", () => (connected = true)));
    upstream.on("response", (incoming) => {
      report(incoming.statusCode ?? 502, outcomeOf(incoming.statusCode ?? 502));
      resolve();
      relayResponse(forwarded, incoming);
    });
    upstream.on("error", (error) => {
      report(0, connected ? "unknown" : "refused");
      state.diagnostics(`upstream ${origin} failed: ${error.message}`);
      deny(response, origin, 502, "upstream request failed");
      resolve();
    });
    if (body.spoolFile) createReadStream(body.spoolFile).pipe(upstream);
    else upstream.end(body.memory);
  });
}

function refuse(socket: net.Socket, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
}

function connectTunnel(
  state: ProxyState,
  route: RouteState,
  request: http.IncomingMessage,
  socket: net.Socket,
  head: Buffer,
): void {
  const target = request.url ?? "";
  const separator = target.lastIndexOf(":");
  const origin =
    separator < 0 ? undefined : approvedOrigin(target.slice(0, separator).toLowerCase());
  if (!origin || target.slice(separator + 1) !== "443") {
    refuse(socket, "403 Forbidden");
    return;
  }
  socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length > 0) socket.unshift(head);
  const secure = new tls.TLSSocket(socket, {
    isServer: true,
    secureContext: state.contexts.get(origin),
    ALPNProtocols: ["http/1.1"],
  });
  route.sockets.add(secure);
  secure.on("close", () => route.sockets.delete(secure));
  secure.on("error", () => secure.destroy());
  state.tunnels.set(secure, { route, origin });
  state.inner.emit("connection", secure);
}

function routeServer(state: ProxyState, route: RouteState): http.Server {
  const front = http.createServer((_request, response) => {
    deny(response, undefined, 403, "only CONNECT tunnels to brokered destinations are accepted");
  });
  front.on("connect", (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    connectTunnel(state, route, request, socket, head);
  });
  return front;
}

async function admit(
  state: ProxyState,
  route: RouteState,
  front: http.Server,
  socket: net.Socket,
): Promise<void> {
  route.sockets.add(socket);
  socket.on("close", () => route.sockets.delete(socket));
  socket.on("error", () => socket.destroy());
  const uid = await state.options.peerUid(socket).catch(() => undefined);
  if (uid !== route.uid || !state.routes.has(route.routeId)) {
    socket.destroy();
    return;
  }
  front.emit("connection", socket);
  socket.resume();
}

function openRoute(state: ProxyState, routeId: string, uid: number): Promise<number> {
  const server = net.createServer({ pauseOnConnect: true });
  const route: RouteState = { routeId, uid, server, sockets: new Set() };
  const front = routeServer(state, route);
  server.on("connection", (socket) => void admit(state, route, front, socket));
  state.routes.set(routeId, route);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("route listener has no port"));
    });
  });
}

function closeRoute(state: ProxyState, routeId: string): void {
  const route = state.routes.get(routeId);
  if (!route) return;
  state.routes.delete(routeId);
  route.server.close();
  for (const socket of route.sockets) socket.destroy();
}

function hexAddress(address: string, port: number): string {
  const octets = address
    .replace(/^::ffff:/, "")
    .split(".")
    .map(Number);
  const value = octets.reduceRight((hex, octet) => hex + octet.toString(16).padStart(2, "0"), "");
  return `${value.toUpperCase()}:${port.toString(16).toUpperCase().padStart(4, "0")}`;
}

export interface SocketEnds {
  remoteAddress: string;
  remotePort: number;
  localAddress: string;
  localPort: number;
}

export function socketOwner(table: string, socket: SocketEnds): number | undefined {
  const client = hexAddress(socket.remoteAddress, socket.remotePort);
  const server = hexAddress(socket.localAddress, socket.localPort);
  const owners = table
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields[1] === client && fields[2] === server && fields[3] === "01")
    .map((fields) => Number(fields[7]));
  const [owner] = owners;
  return owners.length === 1 && owner !== undefined && Number.isInteger(owner) ? owner : undefined;
}

export async function procNetPeerUid(socket: net.Socket): Promise<number | undefined> {
  const { remoteAddress, remotePort, localAddress, localPort } = socket;
  if (remoteAddress !== "127.0.0.1" || !remotePort || localAddress !== "127.0.0.1" || !localPort) {
    return undefined;
  }
  const table = await readFile("/proc/net/tcp", "utf8");
  return socketOwner(table, { remoteAddress, remotePort, localAddress, localPort });
}

function field(value: object, name: string): unknown {
  return Reflect.get(value, name);
}

const AUTHORIZATION = /^(Bearer [A-Za-z0-9_.-]{8,}|Basic [A-Za-z0-9+/=]{12,})$/;

function decisionOf(value: unknown): Decision | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const allow = field(value, "allow");
  const authorization = field(value, "authorization");
  if (allow === true && typeof authorization === "string" && AUTHORIZATION.test(authorization)) {
    return { allow, authorization };
  }
  const status = field(value, "status");
  const message = field(value, "message");
  if (allow === false && typeof status === "number" && typeof message === "string") {
    return { allow, status, message };
  }
  return undefined;
}

function hostMessage(line: string): HostMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const type = field(value, "type");
  const id = field(value, "id");
  const routeId = field(value, "routeId");
  const uid = field(value, "uid");
  if (type === "start") {
    const upstreamCa = field(value, "upstreamCa");
    return { type, upstreamCa: typeof upstreamCa === "string" ? upstreamCa : undefined };
  }
  if (
    type === "open" &&
    typeof id === "number" &&
    typeof routeId === "string" &&
    typeof uid === "number"
  ) {
    return { type, id, routeId, uid };
  }
  if (type === "close" && typeof routeId === "string") return { type, routeId };
  const decision = decisionOf(field(value, "decision"));
  if (type === "decide" && typeof id === "number" && decision) return { type, id, decision };
  return undefined;
}

export function createEgressProxy(options: EgressProxyOptions): EgressProxy {
  const authority = createCertificateAuthority(`mikan egress ${randomBytes(4).toString("hex")}`);
  const contexts = new Map<ApprovedOrigin, tls.SecureContext>();
  for (const origin of APPROVED_ORIGINS) {
    contexts.set(origin, tls.createSecureContext(issueServerCertificate(authority, origin)));
  }
  const diagnostics = options.diagnostics ?? (() => undefined);
  const state: ProxyState = {
    options,
    contexts,
    routes: new Map(),
    tunnels: new WeakMap(),
    diagnostics,
    activePushes: 0,
    dial: options.dial ?? ((origin) => ({ host: origin, port: UPSTREAM_PORT })),
    inner: http.createServer((request, response) => {
      void handle(state, request, response).catch((error: unknown) => {
        diagnostics(`request failed: ${String(error)}`);
        deny(response, undefined, 502, "request failed");
      });
    }),
  };
  return {
    ca: authority.certificate.pem,
    openRoute: (routeId, uid) => openRoute(state, routeId, uid),
    closeRoute: (routeId) => closeRoute(state, routeId),
    close: () => {
      for (const routeId of state.routes.keys()) closeRoute(state, routeId);
      state.inner.close();
    },
  };
}

export async function serveControl(options: ControlOptions): Promise<void> {
  const send = (message: SidecarMessage) => options.output.write(`${JSON.stringify(message)}\n`);
  const waiting = new Map<number, (decision: Decision) => void>();
  let nextId = 1;
  let proxy: EgressProxy | undefined;
  const lines = createInterface({ input: options.input, crlfDelay: Infinity });
  for await (const line of lines) {
    const message = hostMessage(line);
    if (!message) continue;
    if (message.type === "start" && !proxy) {
      proxy = createEgressProxy({
        upstreamCa: message.upstreamCa,
        peerUid: options.peerUid,
        spool: options.spool,
        dial: options.dial,
        diagnostics: options.diagnostics,
        report: (result) => send({ type: "result", result }),
        decide: (submitted) =>
          new Promise((resolve) => {
            const id = nextId++;
            waiting.set(id, (decision) => resolve({ id, decision }));
            send({ type: "request", request: { ...submitted, id } });
          }),
      });
      send({ type: "ready", ca: proxy.ca });
    } else if (message.type === "open" && proxy) {
      const port = await proxy.openRoute(message.routeId, message.uid);
      send({ type: "opened", id: message.id, port });
    } else if (message.type === "close") {
      proxy?.closeRoute(message.routeId);
    } else if (message.type === "decide") {
      waiting.get(message.id)?.(message.decision);
      waiting.delete(message.id);
    }
  }
  for (const resolve of waiting.values()) {
    resolve({ allow: false, status: 503, message: "authorization channel closed" });
  }
  proxy?.close();
}

export async function runSidecar(): Promise<void> {
  await serveControl({
    input: process.stdin,
    output: process.stdout,
    peerUid: procNetPeerUid,
    spool: { directory: "/spool", pushBytes: PUSH_SPOOL_BYTES, concurrentPushes: 1 },
    diagnostics: (message) => process.stderr.write(`${message}\n`),
  });
  process.exit(0);
}
