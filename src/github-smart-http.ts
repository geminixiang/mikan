import { URLPattern } from "node:url";

const discovery = new URLPattern({
  pathname: "/:owner/:repo/info/refs",
  search: "service=:service",
});
const rpc = new URLPattern({ pathname: "/:owner/:repo/:service" });

export function githubGitRoute(method: string, path: string) {
  const pattern = method === "GET" ? discovery : method === "POST" ? rpc : undefined;
  const match = pattern?.exec(path, "https://github.com");
  if (!match) return;
  const { owner, repo } = match.pathname.groups;
  const service = method === "GET" ? match.search.groups.service : match.pathname.groups.service;
  if (service !== "git-upload-pack" && service !== "git-receive-pack") return;
  const suffix = method === "GET" ? `info/refs?service=${service}` : service;
  if (!owner || !repo || path !== `/${owner}/${repo}/${suffix}`) return;
  const name = repo.length > 4 && repo.toLowerCase().endsWith(".git") ? repo.slice(0, -4) : repo;
  if (
    !/^[a-zA-Z0-9][\w-]{0,38}$/.test(owner) ||
    !/^[\w.-]{1,100}$/.test(name) ||
    name === "." ||
    name === ".."
  )
    return;
  return {
    repository: `${owner}/${name}`,
    path: `/${owner}/${name}.git/${suffix}`,
    service,
    discovery: method === "GET",
  };
}

export function gitRename(
  location: string,
  prefix: string,
  original: NonNullable<ReturnType<typeof githubGitRoute>>,
) {
  if (!original.discovery || !location.startsWith(prefix)) return;
  const path = location.slice(prefix.length);
  const target = githubGitRoute("GET", path);
  if (target?.path !== path || target.service !== original.service) return;
  return `https://github.com${path}`;
}
