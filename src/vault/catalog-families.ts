import { mailboxReads, calendarReads, driveReads } from "./google-reads.js";
import { repositoryReads } from "./repository-reads.js";
import { sentryReads } from "./sentry-reads.js";
import { datasetReads, savedCardMetadata } from "./data-reads.js";
import { boundedCount } from "./bigquery-count.js";

// Qualification record, not a dispatch map. None of these codecs can mint a token.
// Moving a candidate into live selection needs an independently proven binding, not a flag.
export const catalogFamilies = {
  gmail: { existing: "gmail.get_profile", needs: "Google subject", candidate: mailboxReads },
  googlecalendar: {
    existing: "googlecalendar.list_calendars",
    needs: "Google subject",
    candidate: calendarReads,
  },
  googledrive: {
    existing: "googledrive.drives.list",
    needs: "Google subject; inline text export",
    candidate: driveReads,
  },
  github: {
    existing: "github.get_repository",
    needs: "signed numeric actor and verified repo/ref",
    candidate: repositoryReads,
  },
  sentry: {
    existing: "sentry.list_organization_integrations",
    needs: "verified user ID and org/project/issue binding",
    candidate: sentryReads,
  },
  google_bigquery: {
    existing: "google_bigquery.list_projects",
    needs: "read-only principal, approved table and billing policy",
    candidate: datasetReads,
    count: boundedCount,
  },
  metabase: {
    existing: null,
    needs: "pinned instance/actor and bounded revision-checked card execution",
    candidate: savedCardMetadata,
  },
} as const;
