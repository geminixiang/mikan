import { test, expect } from "vitest";
import { canonicalActionInput } from "../runtime/personal-action-input.js";
test("validate pinned action inputs before selecting credentials; never coerce or accept selectors", () => {
  expect(canonicalActionInput("github.get_repository", { repo: "r", owner: "o" })).toEqual({
    owner: "o",
    repo: "r",
  });
  for (const [action, args] of [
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
