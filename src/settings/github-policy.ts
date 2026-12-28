import type { GithubSettings } from "./index.js";
const GITHUB_TRIGGERS = ["mention", "assign", "review", "followup"] as const;

const GITHUB_CAPABILITIES = ["triage", "push"] as const;

const TRIGGER_PERMISSIONS = ["write", "maintain", "admin"] as const;

const REPO_PATTERN = /^[\w.-]+\/(?:\*|[\w.-]+)$/;

function normalizeList(values: readonly string[] | undefined): string[] {
  return (values ?? []).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
}

function allowedValue<T extends string>(allowed: readonly T[], value: string): value is T {
  return allowed.some((entry) => entry === value);
}

function pickAll<T extends string>(key: string, allowed: readonly T[], entries: string[]): Set<T> {
  const picked = new Set<T>();
  const unknown: string[] = [];
  for (const entry of entries) {
    if (allowedValue(allowed, entry)) picked.add(entry);
    else unknown.push(entry);
  }
  if (unknown.length > 0) {
    throw new Error(
      `github.${key} has unknown value(s) ${unknown.join(", ")}; use ${allowed.join(", ")}`,
    );
  }
  return picked;
}

export function parseGithubPolicy(settings: GithubSettings | undefined) {
  if (settings?.repos === undefined) {
    throw new Error(
      "GitHub is configured but has no repositories. Set github.repos in ~/.mikan/settings.json to owner/repo or owner/* entries.",
    );
  }
  const repos = normalizeList(settings.repos);
  if (repos.length === 0) {
    throw new Error("github.repos must list at least one owner/repo or owner/*");
  }
  const invalidRepos = repos.filter((entry) => !REPO_PATTERN.test(entry));
  if (invalidRepos.length > 0) {
    throw new Error(
      `github.repos has invalid entries ${invalidRepos.join(", ")}; use owner/repo or owner/*`,
    );
  }
  const minPermission = (settings.minPermission ?? "write").trim().toLowerCase();
  if (!allowedValue(TRIGGER_PERMISSIONS, minPermission)) {
    throw new Error(`github.minPermission must be one of ${TRIGGER_PERMISSIONS.join(", ")}`);
  }
  const users = normalizeList(settings.users);
  return {
    repos,
    publicRepos: settings.publicRepos ?? false,
    users: users.length > 0 ? users : null,
    minPermission,
    triggers:
      settings.triggers === undefined
        ? new Set(GITHUB_TRIGGERS)
        : pickAll("triggers", GITHUB_TRIGGERS, normalizeList(settings.triggers)),
    capabilities: pickAll(
      "capabilities",
      GITHUB_CAPABILITIES,
      normalizeList(settings.capabilities),
    ),
  };
}
