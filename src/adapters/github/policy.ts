import type { GithubPolicy, GithubRepoRef } from "./types.js";
const PERMISSION_RANK = {
  none: 0,
  read: 1,
  triage: 2,
  write: 3,
  maintain: 4,
  admin: 5,
};

export function repoIsAllowed(
  policy: GithubPolicy,
  repo: GithubRepoRef & { private: boolean },
): boolean {
  if (!repo.private && !policy.publicRepos) return false;
  const owner = repo.owner.toLowerCase();
  const name = repo.repo.toLowerCase();
  return policy.repos.some((entry) => {
    const [entryOwner, entryName] = entry.split("/");
    return entryOwner === owner && (entryName === "*" || entryName === name);
  });
}

export function userIsAllowed(policy: GithubPolicy, login: string): boolean {
  return policy.users === null || policy.users.includes(login.toLowerCase());
}

function rankOfPermission(name: string): number {
  return PERMISSION_RANK[name as keyof typeof PERMISSION_RANK] ?? 0;
}

export function permissionMeets(
  policy: GithubPolicy,
  role: { permission: string; role_name?: string },
): boolean {
  const rank = Math.max(rankOfPermission(role.role_name ?? ""), rankOfPermission(role.permission));
  return rank >= PERMISSION_RANK[policy.minPermission];
}
