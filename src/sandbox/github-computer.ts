export interface GithubEgressRequest {
  connect: string;
  sni: string;
  authority: string;
  path: string;
  method: string;
  body: Buffer;
}
interface UpstreamRequest {
  path: string;
  method: string;
  body: Buffer;
  signal: AbortSignal;
}
interface UpstreamReply {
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
const unsupported = () => failure(422, "Not supported through sandbox egress.");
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
  let grantSignal: AbortSignal | undefined;
  const close = () => {
    retired.abort();
  };
  const present = async () => {
    if (signal.aborted || (await observe()) !== instance || signal.aborted || !owner.current()) {
      close();
      return false;
    }
    return true;
  };
  const watch = (grant: GithubComputerGrant) => {
    if (grant.signal.aborted || (grantSignal && grant.signal !== grantSignal)) {
      close();
      return false;
    }
    if (!grantSignal) {
      grantSignal = grant.signal;
      grantSignal.addEventListener("abort", close, { once: true, signal });
    }
    return true;
  };
  return {
    signal,
    close,
    async dispatch(request: GithubEgressRequest): Promise<UpstreamReply> {
      try {
        const service = route(request);
        if (!service) return unsupported();
        if (!(await present())) return refused();
        const grant = await owner.grant();
        if (!(await present())) return refused();
        if (!grant) return failure(401, "Run /pi-login github in your DM, then retry.");
        if (signal.aborted || !owner.current()) {
          close();
          return refused();
        }
        if (!watch(grant) || !grant.current()) {
          close();
          return expired();
        }
        const forward = grant[service];
        if (!forward) return unsupported();
        const reply = await forward({
          method: request.method,
          path: request.path,
          body: request.body,
          signal,
        });
        if (!(await present()) || signal.aborted || !grant.current()) {
          close();
          return expired();
        }
        if (reply.status >= 300 && reply.status < 400)
          return failure(502, "Unsupported redirect through sandbox egress.");
        if (reply.status === 401) {
          close();
          return expired();
        }
        if (reply.status < 200 || reply.status >= 300)
          return failure(502, "GitHub request failed.");
        return { status: reply.status, body: reply.body };
      } catch {
        const wasRetired = signal.aborted;
        close();
        return wasRetired
          ? refused()
          : failure(
              503,
              "GitHub access unavailable. Use /pi-login github in your own DM or contact the operator.",
            );
      }
    },
  };
}
