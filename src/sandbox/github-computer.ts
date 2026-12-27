import { githubGitRoute, gitRename } from "../github-smart-http.js";
export interface GithubEgressRequest {
  connect: string;
  sni: string;
  authority: string;
  path: string;
  method: string;
  protocol?: string;
  headers?: Record<string, string>;
  body: Buffer;
}
interface UpstreamRequest {
  submitted(): void;
  trackRevoke(revoke: () => Promise<void>): () => void;
  beforeSend(): Promise<boolean>;
  path: string;
  method: string;
  protocol?: string;
  headers?: Record<string, string>;
  body: Buffer;
  signal: AbortSignal;
}
interface UpstreamReply {
  stream?: AsyncIterable<Uint8Array>;
  cancel?(): void;
  headers?: Record<string, string>;
  contentType?: string;
  status: number;
  body: Buffer;
}
interface GithubComputerGrant {
  signal: AbortSignal;
  current(): boolean;
  api(request: UpstreamRequest): Promise<UpstreamReply>;
  git?(request: UpstreamRequest): Promise<UpstreamReply>;
}
export interface GithubComputerOwner {
  gitSupported?: boolean;
  linked(): boolean;
  generation?(): string | undefined;
  signal: AbortSignal;
  current(): boolean;
  grant(): Promise<GithubComputerGrant | undefined>;
}
interface GithubComputerOptions {
  instance: string;
  observe(): Promise<string | undefined>;
  owner: GithubComputerOwner;
}
const origins = new Set([
  "api.github.com",
  "github.com",
  "uploads.github.com",
  "raw.githubusercontent.com",
]);
const failure = (status: number, text: string) => ({ status, body: Buffer.from(text) });
const refused = () => failure(403, "Personal GitHub access is only available in your verified DM.");
const expired = () => failure(401, "Reconnect GitHub in your DM.");
const gitDisabled = () =>
  failure(
    422,
    "Git over HTTPS is not supported on this installation. Ask the operator to enable it.",
  );
const answers: Record<number, string> = {
  403: "GitHub refused this request (403). The linked account may lack permission for it, or the repository may be archived or restricted by its organization.",
  404: "GitHub could not find this (404): it does not exist, or the linked account cannot access it. Check the name and the account's access.",
};
const unavailable = () =>
  failure(
    401,
    "GitHub access unavailable. Use /pi-login github in your own DM or contact the operator.",
  );
export const githubRouteGuidance = "Use a canonical GitHub HTTPS remote in your verified DM.";
export const githubSizeGuidance =
  "Request too large. Check whether the write completed before retrying with a smaller request.";
export const githubRetryGuidance =
  "Check whether the write completed before retrying. If this persists, contact the operator.";
const unsupported = () =>
  failure(422, `Not supported through sandbox egress. ${githubRouteGuidance}`);
export function githubConnectHost(authority: string) {
  const host = authority.split(":")[0]!;
  return authority === `${host}:443` && origins.has(host);
}
function route(request: GithubEgressRequest) {
  const { sni, authority, connect, path, method } = request;
  if (!origins.has(sni) || connect !== `${sni}:443` || (authority !== sni && authority !== connect))
    return;
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    /[\\#\s]/u.test(path) ||
    [...path].some((char) => char.charCodeAt(0) < 32) ||
    !["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(method)
  )
    return;
  if (sni === "api.github.com") return { service: "api" as const, path };
  if (sni !== "github.com") return;
  const git = githubGitRoute(method, path);
  if (!git) return;
  return { service: "git" as const, path: git.path, git };
}
function unsuccessful(status: number, sent: boolean) {
  const answer = answers[status];
  if (answer) return failure(status, answer);
  if (!sent && (status === 429 || status >= 500))
    return failure(503, "GitHub is not answering right now. Try again later.");
  return failure(502, `GitHub request failed. ${githubRetryGuidance}`);
}
function computerLifetime({ instance, observe, owner }: GithubComputerOptions) {
  const retired = new AbortController();
  const signal = AbortSignal.any([retired.signal, owner.signal]);
  const upstreamFence = new AbortController();
  const upstreamSignal = AbortSignal.any([signal, upstreamFence.signal]);
  let denial: typeof unavailable | undefined;
  function fence(reason: typeof unavailable) {
    denial ??= reason;
    upstreamFence.abort();
    return denial();
  }
  let grantSignal: AbortSignal | undefined;
  const revocations = new Set<() => Promise<void>>();
  const drain = () => Promise.all([...revocations].map((revoke) => revoke()));
  signal.addEventListener(
    "abort",
    () => {
      void drain().catch(() => undefined);
    },
    { once: true },
  );
  const close = () => {
    retired.abort();
  };
  const present = async () => {
    if (
      signal.aborted ||
      (await observe().catch(() => undefined)) !== instance ||
      signal.aborted ||
      !owner.current()
    ) {
      close();
      return false;
    }
    return true;
  };
  const watch = (grant: GithubComputerGrant) => {
    if (grantSignal) return grantSignal === grant.signal && !grantSignal.aborted;
    grantSignal = grant.signal;
    if (grantSignal.aborted) return false;
    grantSignal.addEventListener("abort", () => fence(expired), { once: true, signal });
    return true;
  };
  return {
    signal,
    close,
    drain,
    upstreamSignal,
    revocations,
    present,
    watch,
    fence,
    get denial() {
      return denial;
    },
    grantRevoked: () => grantSignal?.aborted === true,
    get hadGrant() {
      return !!grantSignal;
    },
  };
}
function uncertain(request: GithubEgressRequest): UpstreamReply {
  const message = "Write outcome unknown. Check GitHub before retrying.";
  if (request.sni !== "github.com" || !request.path.endsWith("/git-receive-pack"))
    return failure(502, message);
  const first = request.body.subarray(
    0,
    parseInt(request.body.subarray(0, 4).toString("ascii"), 16),
  );
  const caps = first.toString("ascii").split("\0")[1]?.trim().split(" ") ?? [];
  const packet = caps.some((c) => c === "side-band-64k" || c === "side-band")
    ? `\x03${message}\n`
    : caps.some((c) => c === "report-status" || c === "report-status-v2")
      ? `unpack ${message}\n`
      : undefined;
  if (!packet) return failure(502, message);
  return {
    status: 200,
    contentType: "application/x-git-receive-pack-result",
    body: Buffer.from(
      (4 + Buffer.byteLength(packet)).toString(16).padStart(4, "0") + packet + "0000",
    ),
  };
}
export function openGithubComputer(options: GithubComputerOptions) {
  const { owner } = options;
  const lifetime = computerLifetime(options);
  const { signal, close, drain, upstreamSignal, revocations, present, watch, fence } = lifetime;
  return {
    signal,
    close,
    async retire() {
      close();
      await drain();
    },
    grantRevoked: lifetime.grantRevoked,
    get needsReattachment() {
      return upstreamSignal.aborted;
    },
    async dispatch(input: GithubEgressRequest): Promise<UpstreamReply> {
      const request = { ...input };
      let submittedWrite = false;
      let forwarded = false;
      let reply: UpstreamReply | undefined;
      let delivered = false;
      try {
        const target = route(request);
        if (!target) return unsupported();
        const { service, path } = target;
        if (!(await present())) return refused();
        if (lifetime.denial) return lifetime.denial();
        if (owner.gitSupported === false)
          return service === "git"
            ? gitDisabled()
            : failure(
                422,
                "GitHub API forwarding is not supported on this installation. Contact the operator.",
              );
        const grant = await owner.grant();
        if (!(await present())) return refused();
        if (upstreamSignal.aborted) return fence(expired);
        if (!grant) return lifetime.hadGrant ? fence(expired) : unavailable();
        if (!watch(grant) || !grant.current()) return fence(expired);
        const forward = grant[service];
        if (!forward) return gitDisabled();
        forwarded = true;
        reply = await forward({
          method: request.method,
          path,
          body: request.body,
          protocol: request.protocol,
          headers: request.headers,
          signal: upstreamSignal,
          trackRevoke(revoke) {
            revocations.add(revoke);
            return () => revocations.delete(revoke);
          },
          submitted() {
            submittedWrite =
              !["GET", "HEAD"].includes(request.method) &&
              (service !== "git" || request.path.endsWith("/git-receive-pack"));
          },
          beforeSend: async () => (await present()) && !upstreamSignal.aborted && grant.current(),
        });
        if (reply.status === 401) return fence(expired);
        if (!(await present()) || signal.aborted)
          return submittedWrite ? uncertain(request) : refused();
        if (upstreamSignal.aborted || !grant.current())
          return submittedWrite ? uncertain(request) : fence(expired);
        const location = reply.headers?.location;
        if (service === "git" && [301, 302, 307, 308].includes(reply.status) && location)
          if (gitRename(location, "https://github.com", target.git))
            return { status: reply.status, body: Buffer.alloc(0), headers: { location } };
        if (reply.status >= 300 && reply.status < 400)
          return failure(502, `Redirect refused. ${githubRouteGuidance} ${githubRetryGuidance}`);
        if (reply.status === 413) return failure(413, githubSizeGuidance);
        if (submittedWrite && reply.status >= 500) return uncertain(request);
        if (service === "api" && reply.status >= 400 && reply.status < 500 && reply.body.length)
          return { status: reply.status, body: reply.body, headers: reply.headers };
        if (reply.status < 200 || reply.status >= 300)
          return unsuccessful(reply.status, submittedWrite);
        const contentType =
          service === "git" &&
          /^application\/x-git-(?:receive|upload)-pack-(?:advertisement|result)$/.test(
            reply.contentType ?? "",
          )
            ? reply.contentType
            : undefined;
        delivered = true;
        return { ...reply, contentType };
      } catch {
        return submittedWrite
          ? uncertain(request)
          : signal.aborted
            ? refused()
            : forwarded && !upstreamSignal.aborted
              ? failure(502, `GitHub request failed. ${githubRetryGuidance}`)
              : fence(lifetime.denial ?? unavailable);
      } finally {
        if (!delivered) reply?.cancel?.();
      }
    },
  };
}
