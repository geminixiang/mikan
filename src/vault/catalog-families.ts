// Only the legacy action path reads this map. Owner MCP discovers its own tools.
export const catalogFamilies = {
  gmail: "gmail.get_profile",
  googlecalendar: "googlecalendar.list_calendars",
  googledrive: "googledrive.drives.list",
  github: "github.get_repository",
  sentry: "sentry.list_organization_integrations",
  google_bigquery: "google_bigquery.list_projects",
  metabase: null,
} as const;
