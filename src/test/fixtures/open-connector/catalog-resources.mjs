import assert from "node:assert/strict";
import { repositoryReads } from "../../../vault/repository-reads.ts";
import { sentryReads } from "../../../vault/sentry-reads.ts";
import { savedCardMetadata, datasetReads } from "../../../vault/data-reads.ts";
import { mailboxReads, calendarReads, driveReads } from "../../../vault/google-reads.ts";
import { randomUUID } from "node:crypto";

// One disjoint object per actor. This exercises the tag's executors, not Mikan
// enrollment and not a real provider ACL. All DNS and HTTP are local functions.
const cases = [
  [
    "gmail",
    "get_message",
    (n) => ({ messageId: String(n) }),
    (n) => `gmail.googleapis.com/gmail/v1/users/me/messages/${n}`,
    (n) => ({
      id: String(n),
      threadId: `t${n}`,
      payload: {
        headers: [],
        mimeType: "text/html",
        body: {
          data: Buffer.from('<img src="https://example.com/private">').toString("base64url"),
        },
      },
    }),
    (d) => d.messageId,
  ],
  [
    "googlecalendar",
    "get_event",
    (n) => ({ calendarId: "primary", eventId: String(n) }),
    (n) => `www.googleapis.com/calendar/v3/calendars/primary/events/${n}`,
    (n) => ({
      id: String(n),
      summary: "event",
      start: { date: "2026-11-01" },
      end: { date: "2026-11-02" },
      attendees: [{ email: "private@example.com" }],
    }),
    (d) => d.id,
  ],
  [
    "googledrive",
    "files.get",
    (n) => ({ fileId: String(n), includeSharedDrives: false }),
    (n) => `www.googleapis.com/drive/v3/files/${n}`,
    (n) => ({ id: String(n), name: "doc", mimeType: "application/vnd.google-apps.document" }),
    (d) => d.id,
  ],
  [
    "github",
    "get_issue",
    (n) => ({ owner: "acme", repo: `repo-${n}`, issueNumber: 1 }),
    (n) => `api.github.com/repos/acme/repo-${n}/issues/1`,
    (n) => ({
      id: n,
      number: 1,
      title: "issue",
      state: "open",
      html_url: `https://github.com/acme/repo-${n}/issues/1`,
      body: "do not project",
    }),
    (d) => String(d.id),
  ],
  [
    "sentry",
    "get_issue",
    (n) => ({ organizationIdOrSlug: `org-${n}`, issueId: String(n) }),
    (n) => `sentry.io/api/0/organizations/org-${n}/issues/${n}/`,
    (n) => ({
      id: String(n),
      status: "resolved",
      count: "3",
      project: { id: String(n) },
      lastSeen: "2026-01-01T00:00:00Z",
      title: "issue",
      metadata: { secret: "do not project" },
    }),
    (d) => d.issue.id,
  ],
  [
    "google_bigquery",
    "list_datasets",
    (n) => ({ projectId: `project-${n}`, maxResults: 50 }),
    (n) => `bigquery.googleapis.com/bigquery/v2/projects/project-${n}/datasets`,
    (n) => ({
      datasets: [{ datasetReference: { projectId: `project-${n}`, datasetId: `dataset_${n}` } }],
    }),
    (d) => d.datasets[0].datasetId.slice(8),
  ],
  [
    "metabase",
    "get_card",
    (n) => ({ id: n }),
    (n) => `cards.example.com/api/card/${n}`,
    (n) => ({
      id: n,
      name: "Question",
      collection_id: n,
      database_id: n,
      updated_at: "2026-01-01T00:00:00Z",
      dataset_query: { native: { query: "do not project" } },
    }),
    (d) => String(d.card.id),
  ],
];
export async function witnessResources(load) {
  const { setDefaultGuardedFetchDnsLookup } = await load("core/guarded-fetch.ts");
  setDefaultGuardedFetchDnsLookup(null);
  const originalFetch = globalThis.fetch;
  try {
    for (const [family, name, args, path, resource, resultId] of cases) {
      const keys = new Map([101, 202].map((id) => [randomUUID(), id]));
      const { executors } = await load(`providers/${family}/executors.ts`);
      const invoke = executors[`${family}.${name}`];
      const seen = [];
      globalThis.fetch = async (target, init) => {
        const req = new Request(target, init),
          url = new URL(req.url);
        assert.equal(req.method, "GET");
        const key =
          req.headers.get("x-api-key") ??
          req.headers.get("authorization")?.replace(/^Bearer /i, "");
        const actor = keys.get(key);
        assert.ok(actor);
        seen.push(actor);
        if (url.hostname + url.pathname !== path(actor))
          return Response.json({ error: "not found" }, { status: 404 });
        return Response.json(resource(actor));
      };
      for (const [key, actor] of keys) {
        const ctx = {
          getCredential: async (s) => {
            assert.equal(s, family);
            return family === "metabase"
              ? {
                  authType: "api_key",
                  apiKey: key,
                  metadata: {},
                  values: { instanceUrl: "https://cards.example.com" },
                }
              : {
                  authType: "oauth2",
                  accessToken: key,
                  tokenType: "Bearer",
                  profile: { accountId: String(actor) },
                };
          },
        };
        const { provider } = await load(`providers/${family}/definition.ts`);
        const meta = {
          success: true,
          data: provider.actions.find((a) => a.id === `${family}.${name}`),
        };
        const reads = {
          gmail: () => mailboxReads.get(meta, { messageId: String(actor) }),
          googlecalendar: () => calendarReads.get(meta, { eventId: String(actor) }),
          googledrive: () => driveReads.get(meta, { fileId: String(actor) }),
          github: () =>
            repositoryReads("acme", `repo-${actor}`, "a".repeat(40)).issue(meta, { number: 1 }),
          sentry: () => sentryReads(`org-${actor}`, String(actor), String(actor)).issue(meta, {}),
          google_bigquery: () =>
            datasetReads(`project-${actor}`, `dataset_${actor}`, "events").datasets(meta, {}),
          metabase: () =>
            savedCardMetadata(actor, actor, actor, "2026-01-01T00:00:00Z").get(meta, {}),
        };
        const read = reads[family]();
        const own = await invoke(read.input, ctx);
        assert.equal(own.ok, true, `${family}: own object not returned`);
        assert.equal(resultId(own.output), String(actor));
        const projected = JSON.stringify(read.project(own.output));
        assert.ok(
          !projected.includes("<img") &&
            !projected.includes("private@example.com") &&
            !projected.includes("do not project"),
        );
        const other = await invoke(args(actor === 101 ? 202 : 101), ctx);
        assert.equal(other.ok, false, `${family}: foreign object returned`);
      }
      assert.deepEqual(seen, [101, 101, 202, 202], family);
    }
  } finally {
    globalThis.fetch = originalFetch;
    setDefaultGuardedFetchDnsLookup(undefined);
  }
}
