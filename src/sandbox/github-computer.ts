export interface GithubEgressRequest {
  connect: string;
  sni: string;
  authority: string;
  path: string;
  method: string;
  body: Buffer;
}
interface UpstreamRequest {
  beforeSend(): Promise<boolean>;
  path: string;
  method: string;
  body: Buffer;
  signal: AbortSignal;
}
interface UpstreamReply {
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
  signal: AbortSignal;
  current(): boolean;
  grant(): Promise<GithubComputerGrant | undefined>;
}
interface GithubComputerOptions {
  instance: string;
  generation: AbortSignal;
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
  if (sni === "api.github.com") return "api";
  if (sni !== "github.com") return;
  const git =
    /^\/[a-z0-9_.-]+\/[a-z0-9_.-]+\.git\/(?:info\/refs\?service=git-(upload|receive)-pack|git-(upload|receive)-pack)$/i.exec(
      path,
    );
  return git && ((git[1] && method === "GET") || (git[2] && method === "POST")) ? "git" : undefined;
}
export function openGithubComputer({
  instance,
  generation,
  observe,
  owner,
}: GithubComputerOptions) {
  const retired = new AbortController();
  const signal = AbortSignal.any([retired.signal, generation, owner.signal]);
  const upstreamFence = new AbortController();
  const upstreamSignal = AbortSignal.any([signal, upstreamFence.signal]);
  let denial: typeof unavailable | undefined;
  function fence(reason: typeof unavailable) {
    denial ??= reason;
    upstreamFence.abort();
    return denial();
  }
  let grantSignal: AbortSignal | undefined;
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
    if (grant.signal.aborted || (grantSignal && grant.signal !== grantSignal)) {
      return false;
    }
    if (!grantSignal) {
      grantSignal = grant.signal;
      grantSignal.addEventListener("abort", () => fence(expired), { once: true, signal });
    }
    return true;
  };
  return {
    signal,
    close,
    get needsReattachment() {
      return upstreamSignal.aborted;
    },
    async dispatch(request: GithubEgressRequest): Promise<UpstreamReply> {
      try {
        const service = route(request);
        if (!service) return unsupported();
        if (!(await present())) return refused();
        if (denial) return denial();
        if (service === "git" && owner.gitSupported === false)
          return failure(422, "Git push is not supported on this installation.");
        const grant = await owner.grant();
        if (!(await present())) return refused();
        if (upstreamFence.signal.aborted) return fence(expired);
        if (!grant) return grantSignal ? fence(expired) : unavailable();
        if (signal.aborted || !owner.current()) {
          close();
          return refused();
        }
        if (!watch(grant) || !grant.current()) return fence(expired);
        const forward = grant[service];
        if (!forward) return failure(422, "Git push is not supported on this installation.");
        const reply = await forward({
          method: request.method,
          path: request.path,
          body: request.body,
          signal: upstreamSignal,
          beforeSend: async () => (await present()) && !upstreamSignal.aborted && grant.current(),
        });
        if (reply.status === 401) return fence(expired);
        if (!(await present()) || signal.aborted) return refused();
        if (upstreamFence.signal.aborted || !grant.current()) return fence(expired);
        if (reply.status >= 300 && reply.status < 400)
          return failure(502, `Redirect refused. ${githubRouteGuidance} ${githubRetryGuidance}`);
        if (reply.status === 413) return failure(413, githubSizeGuidance);
        if (reply.status < 200 || reply.status >= 300)
          return failure(502, `GitHub request failed. ${githubRetryGuidance}`);
        const contentType =
          service === "git" &&
          /^application\/x-git-(?:receive|upload)-pack-(?:advertisement|result)$/.test(
            reply.contentType ?? "",
          )
            ? reply.contentType
            : undefined;
        return { status: reply.status, body: reply.body, contentType };
      } catch {
        return signal.aborted ? refused() : fence(denial ?? unavailable);
      }
    },
  };
}
