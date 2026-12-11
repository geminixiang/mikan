import { pinnedProviderAuth } from "./pinned-provider-auth.js";
export function enrollmentAuth(service: string) {
  const types = Object.hasOwn(pinnedProviderAuth, service)
    ? pinnedProviderAuth[service]
    : undefined;
  return types?.includes("oauth2") ? "oauth2" : types?.includes("api_key") ? "api_key" : undefined;
}
export function personalCatalog() {
  return [
    {
      family: "openai",
      service: "openai",
      label: "OpenAI",
      actions: [{ id: "openai.list_models", output: {} as const }],
    },
    {
      family: "anthropic",
      service: "anthropic",
      label: "anthropic",
      actions: [{ id: "anthropic.list_models", output: { has_more: "boolean" } as const }],
    },
    {
      family: "openrouter",
      service: "openrouter",
      label: "openrouter",
      actions: [{ id: "openrouter.get_models_count", output: {} as const }],
    },
    {
      family: "gemini",
      service: "gemini",
      label: "gemini",
      actions: [{ id: "gemini.list_models", output: {} as const }],
    },
    {
      family: "vercel",
      service: "vercel",
      label: "vercel",
      actions: [{ id: "vercel.get_project", output: {} as const }],
    },
    {
      family: "sentry",
      service: "sentry",
      label: "sentry",
      actions: [{ id: "sentry.list_organization_integrations", output: {} as const }],
    },
    {
      family: "gmail",
      service: "gmail",
      label: "gmail",
      actions: [
        {
          id: "gmail.get_profile",
          output: { messagesTotal: "number", threadsTotal: "number" } as const,
        },
      ],
    },
    {
      family: "googlecalendar",
      service: "googlecalendar",
      label: "googlecalendar",
      actions: [{ id: "googlecalendar.list_calendars", output: {} as const }],
    },
    {
      family: "googledrive",
      service: "googledrive",
      label: "googledrive",
      actions: [{ id: "googledrive.drives.list", output: {} as const }],
    },
    {
      family: "google_bigquery",
      service: "google_bigquery",
      label: "google_bigquery",
      actions: [{ id: "google_bigquery.list_projects", output: {} as const }],
    },
    {
      family: "github",
      service: "github",
      label: "github",
      actions: [
        { id: "github.get_repository", output: { private: "boolean", fork: "boolean" } as const },
      ],
    },
    {
      family: "cloudflare_worker",
      service: "cloudflare_worker",
      label: "cloudflare_worker",
      actions: [{ id: "cloudflare_worker.list_workers", output: {} as const }],
    },
  ];
}
