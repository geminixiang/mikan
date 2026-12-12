import { test, expect } from "vitest";
import { canonicalActionInput } from "../runtime/personal-action-input.js";
test("validate pinned action inputs before selecting credentials; never coerce or accept selectors", () => {
  expect(canonicalActionInput("github.get_repository", { repo: "r", owner: "o" })).toEqual({
    owner: "o",
    repo: "r",
  });
  for (const [action, args] of [
    ["gmail.get_profile", { userId: "other" }],
    ["googledrive.drives.list", { useDomainAdminAccess: true }],
    ["googledrive.drives.list", { pageToken: "foreign" }],
    ["googlecalendar.list_calendars", { minAccessRole: "owner" }],
    ["googlecalendar.list_calendars", { syncToken: "foreign" }],
    ["googlecalendar.list_calendars", { maxResults: 51 }],
    ["google_bigquery.list_projects", { maxResults: 51 }],
    ["google_bigquery.list_projects", { pageToken: "foreign" }],
    ["github.get_repository", { owner: "acme", repo: ".." }],
    ["sentry.list_organization_integrations", { organizationIdOrSlug: ".." }],
    [
      "sentry.list_organization_integrations",
      { organizationIdOrSlug: "acme", includeConfig: true },
    ],
    ["github.get_repository", { owner: "o" }],
    ["openai.list_models", { connectionName: "other" }],
    ["anthropic.list_models", { limit: "2" }],
    ["anthropic.list_models", { limit: 1001 }],
    ["vercel.get_project", { idOrName: "project", slug: "org", teamId: "other" }],
    ["openrouter.get_models_count", { httpReferer: "https://example.com" }],
  ] as const)
    expect(canonicalActionInput(action, args)).toBeUndefined();
  expect(
    canonicalActionInput("sentry.list_organization_integrations", {
      organizationIdOrSlug: "another-org",
      features: ["x"],
    }),
  ).toEqual({ organizationIdOrSlug: "another-org", features: ["x"] });
});
