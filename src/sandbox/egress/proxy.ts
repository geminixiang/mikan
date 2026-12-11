import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readdir, readFile, readlink, rm } from "node:fs/promises";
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
export type ResponseProfile =
  | "git-upload-advertisement"
  | "git-receive-advertisement"
  | "git-upload-result"
  | "git-receive-result"
  | "json";

export interface ClassifiedRequest {
  kind: RequestKind;
  effectClass: EffectClass;
  origin: ApprovedOrigin;
  method: string;
  target: string;
  resource: string;
  profile: ResponseProfile;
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

export interface PeerSocket {
  uid: number;
  inode: string;
}

export interface Attribution {
  peer: (socket: net.Socket) => Promise<PeerSocket | undefined>;
  holders: (inode: string) => Promise<number[] | undefined>;
}

export interface ControlOptions {
  input: Readable;
  output: Writable;
  attribution: Attribution;
  spool: SpoolLimits;
  dial?: (origin: ApprovedOrigin) => UpstreamAddress;
  diagnostics?: (code: string) => void;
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
  | { type: "result"; result: DispatchResult }
  | { type: "diagnostic"; code: string };

export const PUSH_SPOOL_BYTES = 256 * 1024 * 1024;
const APPROVED_ORIGINS: readonly ApprovedOrigin[] = ["github.com", "api.github.com"];

function approvedOrigin(host: string): ApprovedOrigin | undefined {
  return APPROVED_ORIGINS.find((origin) => origin === host);
}

const UPSTREAM_PORT = 443;
const READ_BODY_BYTES = 32 * 1024 * 1024;
const API_BODY_BYTES = 1024 * 1024;
const BUFFERED_RESPONSE_BYTES = 16 * 1024 * 1024;
const NAME = "[A-Za-z0-9_][A-Za-z0-9_.-]*";
const GIT_PATH = new RegExp(`^/(${NAME})/(${NAME})/(info/refs|git-upload-pack|git-receive-pack)$`);
const GIT_SERVICES = new Set(["git-upload-pack", "git-receive-pack"]);
const WITHHELD = "[withheld by mikan egress]";
const CREDENTIAL_PATTERN =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|v1\.[0-9a-f]{40})\b/;
const SIGNED_QUERY_KEY =
  /^(?:token|access_token|jwt|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|se|sp|sv|skoid|sktid)$/i;
const SECRET_FIELD =
  /^(?:token|access_token|refresh_token|client_secret|secret|password|private_key)$/i;
const FORWARDED_REQUEST_HEADERS = new Set([
  "accept",
  "accept-language",
  "content-type",
  "user-agent",
  "x-github-api-version",
  "if-none-match",
  "if-modified-since",
  "git-protocol",
]);
const PROJECTED_RESPONSE_HEADERS = new Set([
  "content-type",
  "etag",
  "last-modified",
  "link",
  "location",
  "cache-control",
  "date",
  "vary",
  "retry-after",
  "x-github-request-id",
  "x-github-media-type",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-ratelimit-used",
  "x-ratelimit-resource",
]);
const SAFE_QUERY_KEYS = new Set([
  "affiliation",
  "all",
  "assignee",
  "base",
  "before",
  "branch",
  "created",
  "creator",
  "direction",
  "event",
  "filter",
  "head",
  "labels",
  "mentioned",
  "order",
  "page",
  "participating",
  "path",
  "per_page",
  "q",
  "ref",
  "sha",
  "since",
  "sort",
  "state",
  "status",
  "type",
  "visibility",
]);

interface RouteTemplate {
  method: string;
  template: string;
  effectClass: EffectClass;
}

const REPO = "/repos/{owner}/{repo}";
const REST_ROUTES: readonly RouteTemplate[] = [
  ...[
    "/user",
    "/user/repos",
    "/user/orgs",
    "/users/{user}",
    "/users/{user}/repos",
    "/orgs/{org}",
    "/orgs/{org}/repos",
    "/notifications",
    "/rate_limit",
    "/search/issues",
    "/search/repositories",
    "/search/code",
    "/search/commits",
    "/gists",
    "/gists/{id}",
    REPO,
    `${REPO}/issues`,
    `${REPO}/issues/{number}`,
    `${REPO}/issues/{number}/comments`,
    `${REPO}/issues/{number}/timeline`,
    `${REPO}/issues/comments/{id}`,
    `${REPO}/pulls`,
    `${REPO}/pulls/{number}`,
    `${REPO}/pulls/{number}/files`,
    `${REPO}/pulls/{number}/commits`,
    `${REPO}/pulls/{number}/reviews`,
    `${REPO}/pulls/{number}/comments`,
    `${REPO}/commits`,
    `${REPO}/commits/{ref}`,
    `${REPO}/commits/{ref}/status`,
    `${REPO}/commits/{ref}/check-runs`,
    `${REPO}/branches`,
    `${REPO}/branches/{name}`,
    `${REPO}/tags`,
    `${REPO}/releases`,
    `${REPO}/releases/latest`,
    `${REPO}/releases/tags/{name}`,
    `${REPO}/releases/{id}`,
    `${REPO}/labels`,
    `${REPO}/contents/{path+}`,
    `${REPO}/readme`,
    `${REPO}/compare/{name}`,
    `${REPO}/actions/runs`,
    `${REPO}/actions/runs/{id}`,
    `${REPO}/actions/runs/{id}/jobs`,
    `${REPO}/actions/workflows`,
    `${REPO}/actions/workflows/{name}`,
  ].map((template): RouteTemplate => ({ method: "GET", template, effectClass: "read" })),
  ...[
    ["POST", `${REPO}/issues`],
    ["POST", `${REPO}/issues/{number}/comments`],
    ["POST", `${REPO}/issues/{number}/labels`],
    ["DELETE", `${REPO}/issues/{number}/labels/{name}`],
    ["PATCH", `${REPO}/issues/{number}`],
    ["PATCH", `${REPO}/issues/comments/{id}`],
    ["DELETE", `${REPO}/issues/comments/{id}`],
    ["POST", `${REPO}/pulls`],
    ["PATCH", `${REPO}/pulls/{number}`],
    ["PUT", `${REPO}/pulls/{number}/merge`],
    ["POST", `${REPO}/pulls/{number}/reviews`],
    ["POST", `${REPO}/pulls/{number}/comments`],
    ["POST", `${REPO}/releases`],
    ["PATCH", `${REPO}/releases/{id}`],
    ["POST", `${REPO}/actions/workflows/{name}/dispatches`],
    ["POST", `${REPO}/actions/runs/{id}/rerun`],
    ["POST", `${REPO}/actions/runs/{id}/cancel`],
    ["POST", "/user/repos"],
    ["POST", "/orgs/{org}/repos"],
    ["POST", "/gists"],
    ["PATCH", "/gists/{id}"],
  ].map(
    ([method = "", template = ""]): RouteTemplate => ({
      method,
      template,
      effectClass: "mutation",
    }),
  ),
];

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

function segmentMatches(placeholder: string, value: string): boolean {
  if (placeholder === "{number}" || placeholder === "{id}") return /^\d{1,20}$/.test(value);
  return new RegExp(`^${NAME}$`).test(value) && !value.startsWith(".");
}

function matchTemplate(template: string, path: string): Map<string, string> | undefined {
  const expected = template.split("/").slice(1);
  const actual = path.split("/").slice(1);
  const values = new Map<string, string>();
  for (const [index, part] of expected.entries()) {
    if (part === "{path+}") {
      const rest = actual.slice(index);
      if (rest.length === 0 || !rest.every((value) => segmentMatches("{name}", value))) {
        return undefined;
      }
      values.set(part, rest.join("/"));
      return values;
    }
    const value = actual[index];
    if (value === undefined) return undefined;
    if (part.startsWith("{")) {
      if (!segmentMatches(part, value)) return undefined;
      values.set(part, value);
    } else if (part !== value) {
      return undefined;
    }
  }
  return expected.length === actual.length ? values : undefined;
}

function restResource(template: string, values: Map<string, string>): string {
  const owner = values.get("{owner}");
  const repo = values.get("{repo}");
  if (owner && repo) return `repo:${owner.toLowerCase()}/${repo.toLowerCase()}`;
  const org = values.get("{org}");
  if (org) return `org:${org.toLowerCase()}`;
  const user = values.get("{user}");
  if (user) return `user:${user.toLowerCase()}`;
  const gist = template.startsWith("/gists") ? values.get("{id}") : undefined;
  if (gist) return `gist:${gist}`;
  return template.startsWith("/gists") ? "gists" : "viewer";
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
  const resource = `repo:${owner.toLowerCase()}/${repository.toLowerCase().replace(/\.git$/, "")}`;
  const target = query.size > 0 ? `${path}?${query.toString()}` : path;
  const classified = (effectClass: EffectClass, profile: ResponseProfile): ClassifiedRequest => ({
    kind: "git",
    effectClass,
    origin: "github.com",
    method,
    target,
    resource,
    profile,
  });
  if (action === "info/refs") {
    const service = query.get("service") ?? "";
    if (method !== "GET" || !GIT_SERVICES.has(service) || query.size !== 1) {
      return { deny: "unsupported Git discovery request" };
    }
    return classified(
      "read",
      service === "git-receive-pack" ? "git-receive-advertisement" : "git-upload-advertisement",
    );
  }
  if (method !== "POST" || query.size > 0) return { deny: "unsupported Git request" };
  return action === "git-receive-pack"
    ? classified("mutation", "git-receive-result")
    : classified("read", "git-upload-result");
}

function classifyGraphql(method: string, target: string, body: Buffer): ClassifiedRequest | Denial {
  if (method !== "POST" || target !== "/graphql") {
    return { deny: "GraphQL is brokered only as POST /graphql" };
  }
  let document: unknown;
  try {
    document = JSON.parse(body.toString("utf8"));
  } catch {
    return { deny: "GraphQL request body must be JSON" };
  }
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return { deny: "batched GraphQL requests are not brokered" };
  }
  if (typeof Reflect.get(document, "query") !== "string") {
    return { deny: "persisted or empty GraphQL documents are not brokered" };
  }
  return {
    kind: "graphql",
    effectClass: "mutation",
    origin: "api.github.com",
    method,
    target,
    resource: "graphql",
    profile: "json",
  };
}

function classifyRest(
  method: string,
  target: string,
  path: string,
  query: URLSearchParams,
  body: Buffer,
): ClassifiedRequest | Denial {
  const lookup = method === "HEAD" ? "GET" : method;
  for (const route of REST_ROUTES) {
    if (route.method !== lookup) continue;
    const values = matchTemplate(route.template, path);
    if (!values) continue;
    if (route.effectClass === "read") {
      if (body.length > 0) return { deny: "a read request carries no body" };
      if ([...query.keys()].some((key) => !SAFE_QUERY_KEYS.has(key))) {
        return { deny: "unsupported query parameter" };
      }
    } else if (query.size > 0) {
      return { deny: "a change carries no query string" };
    }
    return {
      kind: "rest",
      effectClass: route.effectClass,
      origin: "api.github.com",
      method,
      target,
      resource: restResource(route.template, values),
      profile: "json",
    };
  }
  return { deny: "this GitHub API route is not brokered" };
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
  if (parts.path === "/graphql") return classifyGraphql(method, target, body);
  return classifyRest(method, target, parts.path, parts.query, body);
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
    !url.password &&
    ![...url.searchParams.keys()].some((key) => SIGNED_QUERY_KEY.test(key))
  );
}

export function credentialNeedles(authorization: string): string[] {
  const [scheme = "", value = ""] = authorization.split(" ");
  const secret =
    scheme === "Basic"
      ? Buffer.from(value, "base64").toString().split(":").slice(1).join(":")
      : value;
  return [
    value,
    secret,
    Buffer.from(secret).toString("base64"),
    Buffer.from(secret).toString("base64url"),
    Buffer.from(secret).toString("hex"),
    encodeURIComponent(secret),
  ].filter((needle, index, all) => needle.length >= 8 && all.indexOf(needle) === index);
}

function carriesCredential(text: string, needles: readonly string[]): boolean {
  return CREDENTIAL_PATTERN.test(text) || needles.some((needle) => text.includes(needle));
}

function signedUrl(text: string): boolean {
  if (!/^https?:\/\//i.test(text)) return false;
  try {
    const url = new URL(text);
    return (
      Boolean(url.username || url.password) ||
      [...url.searchParams.keys()].some((key) => SIGNED_QUERY_KEY.test(key))
    );
  } catch {
    return false;
  }
}

export interface Projection {
  value: unknown;
  credential: boolean;
}

export function projectJson(value: unknown, needles: readonly string[], key = ""): Projection {
  if (typeof value === "string") {
    if (carriesCredential(value, needles)) return { value: WITHHELD, credential: true };
    if (SECRET_FIELD.test(key) || signedUrl(value)) return { value: WITHHELD, credential: false };
    return { value, credential: false };
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => projectJson(item, needles));
    return {
      value: items.map((item) => item.value),
      credential: items.some((item) => item.credential),
    };
  }
  if (typeof value === "object" && value !== null) {
    let credential = false;
    const projected: Record<string, unknown> = {};
    for (const [name, item] of Object.entries(value)) {
      if (carriesCredential(name, needles)) return { value: null, credential: true };
      const inner = projectJson(item, needles, name);
      credential ||= inner.credential;
      projected[name] = inner.value;
    }
    return { value: projected, credential };
  }
  return { value, credential: false };
}

function pktLines(data: Buffer): Buffer[] | undefined {
  const lines: Buffer[] = [];
  let offset = 0;
  while (offset < data.length) {
    const length = Number.parseInt(data.subarray(offset, offset + 4).toString(), 16);
    if (Number.isNaN(length)) return undefined;
    if (length === 0) {
      offset += 4;
      continue;
    }
    if (length < 4 || offset + length > data.length) return undefined;
    lines.push(data.subarray(offset + 4, offset + length));
    offset += length;
  }
  return lines;
}

export function receivePackOutcome(body: Buffer): EgressOutcome {
  let lines = pktLines(body);
  if (!lines) return "unknown";
  const banded = lines.length > 0 && lines.every((line) => [1, 2, 3].includes(line[0] ?? 0));
  if (banded) {
    if (lines.some((line) => line[0] === 3)) return "refused";
    const data = Buffer.concat(
      lines.filter((line) => line[0] === 1).map((line) => line.subarray(1)),
    );
    lines = pktLines(data);
    if (!lines) return "unknown";
  }
  const report = lines.map((line) => line.toString().replace(/\n$/, ""));
  const unpack = report.find((line) => line.startsWith("unpack "));
  if (!unpack) return "unknown";
  if (unpack !== "unpack ok") return "refused";
  const refs = report.filter((line) => line.startsWith("ok ") || line.startsWith("ng "));
  if (refs.length === 0) return "unknown";
  if (refs.every((line) => line.startsWith("ok "))) return "acknowledged";
  return refs.every((line) => line.startsWith("ng ")) ? "refused" : "unknown";
}

export function graphqlOutcome(status: number, body: unknown): EgressOutcome {
  if (status >= 400 && status < 500) return "refused";
  if (status !== 200 || typeof body !== "object" || body === null) return "unknown";
  const errors: unknown = Reflect.get(body, "errors");
  const data: unknown = Reflect.get(body, "data");
  if (!Array.isArray(errors) || errors.length === 0)
    return data == null ? "unknown" : "acknowledged";
  return data == null ? "refused" : "unknown";
}

function statusOutcome(status: number): EgressOutcome {
  if (status >= 200 && status < 300) return "acknowledged";
  return status >= 400 && status < 500 ? "refused" : "unknown";
}

const EXPECTED_CONTENT_TYPE: Record<Exclude<ResponseProfile, "json">, string> = {
  "git-upload-advertisement": "application/x-git-upload-pack-advertisement",
  "git-receive-advertisement": "application/x-git-receive-pack-advertisement",
  "git-upload-result": "application/x-git-upload-pack-result",
  "git-receive-result": "application/x-git-receive-pack-result",
};

export function contentTypeFits(profile: ResponseProfile, contentType: string): boolean {
  const media = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (profile === "json")
    return media === "application/json" || /^application\/vnd\.github[\w.+-]*\+json$/.test(media);
  return media === EXPECTED_CONTENT_TYPE[profile];
}

class EchoGuard extends Transform {
  private tail = Buffer.alloc(0);
  private readonly keep: number;
  private readonly needles: Buffer[];

  constructor(needles: readonly string[]) {
    super();
    this.needles = needles.map((needle) => Buffer.from(needle));
    this.keep = Math.max(0, ...this.needles.map((needle) => needle.length - 1));
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    const window = Buffer.concat([this.tail, chunk]);
    if (this.needles.some((needle) => window.includes(needle))) {
      done(new Error("credential"));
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
  inode: string;
}

interface CapturedBody {
  digest: string;
  size: number;
  memory: Buffer | undefined;
  spoolFile: string | undefined;
}

function upstreamHeaders(
  request: http.IncomingMessage,
  facts: MatchedFacts,
  authorization: string,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || !FORWARDED_REQUEST_HEADERS.has(name)) continue;
    if (name === "git-protocol" && facts.kind !== "git") continue;
    headers[name] = value;
  }
  if (facts.kind === "git" && headerText(request.headers["content-encoding"]) === "gzip") {
    headers["content-encoding"] = "gzip";
  }
  headers.host = facts.origin;
  headers["accept-encoding"] = "identity";
  headers["content-length"] = String(facts.bodySize);
  headers.authorization = authorization;
  return headers;
}

function projectedHeaders(
  headers: http.IncomingHttpHeaders,
  needles: readonly string[],
): http.OutgoingHttpHeaders | undefined {
  const projected: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || !PROJECTED_RESPONSE_HEADERS.has(name)) continue;
    if (carriesCredential(headerText(value), needles)) return undefined;
    projected[name] = value;
  }
  return projected;
}

export interface EgressProxyOptions {
  decide: (request: Omit<SubmittedRequest, "id">) => Promise<{ id: number; decision: Decision }>;
  report: (result: DispatchResult) => void;
  attribution: Attribution;
  upstreamCa: string | undefined;
  spool: SpoolLimits;
  dial?: (origin: ApprovedOrigin) => UpstreamAddress;
  diagnostics?: (code: string) => void;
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
  diagnostics: (code: string) => void;
  dial: (origin: ApprovedOrigin) => UpstreamAddress;
  activePushes: number;
}

interface Forward {
  id: number;
  tunnel: TunnelContext;
  request: http.IncomingMessage;
  response: http.ServerResponse;
  facts: MatchedFacts;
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
      if (!sink) {
        chunks.push(chunk);
        return;
      }
      if (!sink.write(chunk)) {
        request.pause();
        sink.once("drain", () => request.resume());
      }
    });
    request.on("error", fail);
    request.on("aborted", () => fail(new Error("aborted")));
    request.on("end", () => {
      const captured: CapturedBody = {
        digest: hash.digest("hex"),
        size,
        memory: sink ? undefined : Buffer.concat(chunks),
        spoolFile,
      };
      if (!sink) resolve(captured);
      else sink.end(() => resolve(captured));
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

async function heldByRoute(state: ProxyState, tunnel: TunnelContext): Promise<boolean> {
  if (!state.routes.has(tunnel.route.routeId)) return false;
  const holders = await state.options.attribution.holders(tunnel.inode).catch(() => undefined);
  return (
    holders !== undefined &&
    holders.length > 0 &&
    holders.every((uid) => uid === tunnel.route.uid) &&
    state.routes.has(tunnel.route.routeId)
  );
}

function sever(state: ProxyState, request: http.IncomingMessage, code: string): void {
  state.diagnostics(code);
  request.socket.destroy();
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
  if (!(await heldByRoute(state, tunnel))) {
    sever(state, request, "holder-mismatch");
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
    if ("deny" in precheck && !precheck.deny.includes("carries no")) {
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
  if (!(await heldByRoute(state, tunnel))) {
    sever(state, request, "holder-mismatch");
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
  if (!(await heldByRoute(state, tunnel))) {
    state.options.report({ id, status: 0, outcome: "refused" });
    sever(state, request, "holder-mismatch");
    return;
  }
  await forward(state, {
    id,
    tunnel,
    request,
    response,
    facts,
    authorization: decision.authorization,
    body,
  });
}

function readLimited(incoming: http.IncomingMessage, limit: number): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    incoming.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        incoming.destroy();
        resolve(undefined);
        return;
      }
      chunks.push(chunk);
    });
    incoming.on("end", () => resolve(Buffer.concat(chunks)));
    incoming.on("error", () => resolve(undefined));
    incoming.on("aborted", () => resolve(undefined));
  });
}

interface Release {
  status: number;
  headers: http.OutgoingHttpHeaders;
  body: Buffer | undefined;
  outcome: EgressOutcome;
}

function blocked(status: number, outcome: EgressOutcome): Release {
  return { status, headers: {}, body: undefined, outcome };
}

async function bufferedRelease(
  forwarded: Forward,
  incoming: http.IncomingMessage,
  headers: http.OutgoingHttpHeaders,
  needles: readonly string[],
): Promise<Release> {
  const status = incoming.statusCode ?? 502;
  const { facts } = forwarded;
  const raw = await readLimited(incoming, BUFFERED_RESPONSE_BYTES);
  if (!raw) return blocked(502, facts.effectClass === "mutation" ? "unknown" : "refused");
  if (facts.profile === "git-receive-result") {
    if (needles.some((needle) => raw.includes(needle))) return blocked(502, "unknown");
    const outcome = status === 200 ? receivePackOutcome(raw) : statusOutcome(status);
    return { status, headers, body: raw, outcome };
  }
  let parsed: unknown;
  try {
    parsed = raw.length === 0 ? null : JSON.parse(raw.toString("utf8"));
  } catch {
    return blocked(502, facts.effectClass === "mutation" ? statusOutcome(status) : "refused");
  }
  const projected = projectJson(parsed, needles);
  const outcome = facts.kind === "graphql" ? graphqlOutcome(status, parsed) : statusOutcome(status);
  if (projected.credential) return blocked(502, outcome === "acknowledged" ? "unknown" : outcome);
  const body = raw.length === 0 ? raw : Buffer.from(JSON.stringify(projected.value));
  return { status, headers, body, outcome };
}

function writeRelease(forwarded: Forward, release: Release): void {
  const { response, facts } = forwarded;
  if (!release.body) {
    deny(response, facts.origin, release.status, "the upstream response was withheld");
    return;
  }
  response.writeHead(release.status, {
    ...release.headers,
    "content-length": release.body.length,
  });
  response.end(release.body);
}

async function relayResponse(
  state: ProxyState,
  forwarded: Forward,
  incoming: http.IncomingMessage,
  report: (outcome: EgressOutcome) => void,
): Promise<void> {
  const { facts, response, authorization, tunnel } = forwarded;
  const status = incoming.statusCode ?? 502;
  const needles = credentialNeedles(authorization);
  const headers = projectedHeaders(incoming.headers, needles);
  const encoding = headerText(incoming.headers["content-encoding"]).toLowerCase();
  const location = incoming.headers.location;
  const mutationFallback = facts.effectClass === "mutation" ? "unknown" : "refused";
  let release: Release | undefined;
  if (!headers || (encoding !== "" && encoding !== "identity")) {
    release = blocked(502, mutationFallback);
  } else if (location !== undefined || (status >= 300 && status < 400)) {
    const safe = location !== undefined && approvedRedirect(facts.origin, headerText(location));
    release = safe
      ? {
          status,
          headers,
          body: Buffer.alloc(0),
          outcome: facts.effectClass === "mutation" ? "unknown" : "acknowledged",
        }
      : blocked(502, mutationFallback);
  } else if (status === 204 || status === 304 || facts.method === "HEAD") {
    release = { status, headers, body: Buffer.alloc(0), outcome: statusOutcome(status) };
  } else if (!contentTypeFits(facts.profile, headerText(incoming.headers["content-type"]))) {
    release = blocked(
      status >= 400 ? status : 502,
      facts.effectClass === "mutation" ? statusOutcome(status) : "refused",
    );
  } else if (facts.profile === "json" || facts.profile === "git-receive-result") {
    release = await bufferedRelease(forwarded, incoming, headers, needles);
  }
  if (release) {
    incoming.resume();
    report(release.outcome);
    if (!(await heldByRoute(state, tunnel))) {
      state.diagnostics("holder-mismatch");
      response.socket?.destroy();
      return;
    }
    writeRelease(forwarded, release);
    return;
  }
  report(statusOutcome(status));
  if (!(await heldByRoute(state, tunnel))) {
    state.diagnostics("holder-mismatch");
    incoming.destroy();
    response.socket?.destroy();
    return;
  }
  response.writeHead(status, headers);
  const guard = new EchoGuard(needles);
  guard.on("error", () => {
    state.diagnostics("credential-echo");
    incoming.destroy();
    response.destroy();
  });
  incoming.pipe(guard).pipe(response);
}

function forward(state: ProxyState, forwarded: Forward): Promise<void> {
  const { id, request, response, facts, authorization, body } = forwarded;
  const address = state.dial(facts.origin);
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
      servername: facts.origin,
      ca: state.options.upstreamCa,
      method: facts.method,
      path: facts.target,
      headers: upstreamHeaders(request, facts, authorization),
      agent: false,
    });
    upstream.on("socket", (socket) => socket.once("secureConnect", () => (connected = true)));
    upstream.on("response", (incoming) => {
      const status = incoming.statusCode ?? 0;
      void relayResponse(state, forwarded, incoming, (outcome) => report(status, outcome)).then(
        resolve,
      );
    });
    upstream.on("error", () => {
      report(0, connected ? "unknown" : "refused");
      state.diagnostics("upstream-error");
      deny(response, facts.origin, 502, "upstream request failed");
      resolve();
    });
    if (body.spoolFile) createReadStream(body.spoolFile).pipe(upstream);
    else upstream.end(body.memory);
  });
}

function refuse(socket: net.Socket, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
}

interface AdmittedSocket {
  route: RouteState;
  inode: string;
}

function connectTunnel(
  state: ProxyState,
  admitted: AdmittedSocket,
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
  const { route, inode } = admitted;
  route.sockets.add(secure);
  secure.on("close", () => route.sockets.delete(secure));
  secure.on("error", () => secure.destroy());
  state.tunnels.set(secure, { route, origin, inode });
  state.inner.emit("connection", secure);
}

function routeServer(state: ProxyState, admitted: AdmittedSocket): http.Server {
  const front = http.createServer((_request, response) => {
    deny(response, undefined, 403, "only CONNECT tunnels to brokered destinations are accepted");
  });
  front.on("connect", (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    connectTunnel(state, admitted, request, socket, head);
  });
  return front;
}

async function admit(state: ProxyState, route: RouteState, socket: net.Socket): Promise<void> {
  route.sockets.add(socket);
  socket.on("close", () => route.sockets.delete(socket));
  socket.on("error", () => socket.destroy());
  const peer = await state.options.attribution.peer(socket).catch(() => undefined);
  if (!peer || peer.uid !== route.uid) {
    state.diagnostics("peer-mismatch");
    socket.destroy();
    return;
  }
  const tunnel: TunnelContext = { route, origin: "github.com", inode: peer.inode };
  if (!(await heldByRoute(state, tunnel))) {
    state.diagnostics("holder-mismatch");
    socket.destroy();
    return;
  }
  routeServer(state, { route, inode: peer.inode }).emit("connection", socket);
  socket.resume();
}

function openRoute(state: ProxyState, routeId: string, uid: number): Promise<number> {
  const server = net.createServer({ pauseOnConnect: true });
  const route: RouteState = { routeId, uid, server, sockets: new Set() };
  server.on("connection", (socket) => void admit(state, route, socket));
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

export function socketOwner(table: string, socket: SocketEnds): PeerSocket | undefined {
  const client = hexAddress(socket.remoteAddress, socket.remotePort);
  const server = hexAddress(socket.localAddress, socket.localPort);
  const rows = table
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields[1] === client && fields[2] === server && fields[3] === "01");
  const [row] = rows;
  if (rows.length !== 1 || !row) return undefined;
  const uid = Number(row[7]);
  const inode = row[9] ?? "";
  return Number.isInteger(uid) && /^[1-9]\d*$/.test(inode) ? { uid, inode } : undefined;
}

export async function procNetPeer(socket: net.Socket): Promise<PeerSocket | undefined> {
  const { remoteAddress, remotePort, localAddress, localPort } = socket;
  if (remoteAddress !== "127.0.0.1" || !remotePort || localAddress !== "127.0.0.1" || !localPort) {
    return undefined;
  }
  const table = await readFile("/proc/net/tcp", "utf8");
  return socketOwner(table, { remoteAddress, remotePort, localAddress, localPort });
}

export function statusUids(status: string): number[] | undefined {
  const line = status.split("\n").find((entry) => entry.startsWith("Uid:"));
  const uids = line?.split(/\s+/).slice(1).filter(Boolean).map(Number);
  return uids && uids.length === 4 && uids.every(Number.isInteger) ? uids : undefined;
}

export async function procSocketHolders(
  inode: string,
  proc = "/proc",
): Promise<number[] | undefined> {
  const link = `socket:[${inode}]`;
  const holders: number[] = [];
  const pids = (await readdir(proc)).filter((entry) => /^\d+$/.test(entry));
  for (const pid of pids) {
    if (pid === String(process.pid)) continue;
    let descriptors: string[];
    try {
      descriptors = await readdir(join(proc, pid, "fd"));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      return undefined;
    }
    let holds = false;
    for (const descriptor of descriptors) {
      const target = await readlink(join(proc, pid, "fd", descriptor)).catch(() => "");
      if (target === link) holds = true;
    }
    if (!holds) continue;
    const uids = statusUids(await readFile(join(proc, pid, "status"), "utf8").catch(() => ""));
    if (!uids) return undefined;
    holders.push(...uids);
  }
  return holders;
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
      void handle(state, request, response).catch(() => {
        diagnostics("request-error");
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
        attribution: options.attribution,
        spool: options.spool,
        dial: options.dial,
        diagnostics: (code) => {
          options.diagnostics?.(code);
          send({ type: "diagnostic", code });
        },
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
    attribution: { peer: procNetPeer, holders: (inode) => procSocketHolders(inode) },
    spool: { directory: "/spool", pushBytes: PUSH_SPOOL_BYTES, concurrentPushes: 1 },
  });
  process.exit(0);
}
