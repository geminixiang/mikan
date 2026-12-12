import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { catalogFamilies as families } from "../../../vault/catalog-families.ts";
const mail = families.gmail.candidate,
  cal = families.googlecalendar.candidate,
  drive = families.googledrive.candidate;

// Validate every compiled request with the tag's own validator. Responses here are
// projection fixtures, not substitutes for the executor/actor witnesses in catalog-resources.
export async function witnessCodecs(load) {
  const { validateActionInput } = await load("core/validation.ts");
  const { createCatalogStore } = await load("catalog-store.ts");
  const { serializeRuntimeAction } = await load("server/api/runtime-api.ts");
  const providers = new Map();
  async function metadata(id) {
    const family = id.split(".")[0];
    if (!providers.has(family))
      providers.set(
        family,
        createCatalogStore([(await load(`providers/${family}/definition.ts`)).provider]),
      );
    return {
      success: true,
      data: serializeRuntimeAction(await providers.get(family).getAction(id)),
    };
  }
  const repo = families.github.candidate("acme", "demo", "a".repeat(40)),
    sentry = families.sentry.candidate("acme", "17", "701"),
    bq = families.google_bigquery.candidate("project-example", "approved", "events"),
    stamp = "2026-01-01T00:00:00Z",
    cards = families.metabase.candidate(1, 2, 3, stamp);
  const message = {
    messageId: "101",
    threadId: "201",
    subject: "subject",
    sender: "sender",
    to: "to",
    messageTimestamp: stamp,
    messageText: "body",
    attachmentList: [{ filename: "CANARY" }],
  };
  const event = {
    id: "101",
    summary: "Bearer synthetic-value",
    start: { date: "2026-01-01" },
    end: { date: "2026-01-02" },
    organizer: { name: "CANARY" },
  };
  const file = {
    id: "101",
    mimeType: "application/vnd.google-apps.document",
    name: "title",
    driveId: null,
    webViewLink: "https://example.com/CANARY",
  };
  const issue = {
      number: 1,
      title: "title",
      state: "open",
      html_url: "https://github.com/acme/demo/issues/1",
      body: "CANARY",
    },
    pull = { ...issue, html_url: "https://github.com/acme/demo/pull/1" };
  const sIssue = {
    id: "701",
    project: { id: "17" },
    count: "5",
    status: "resolved",
    title: "summary",
    lastSeen: stamp,
    tags: ["CANARY"],
  };
  const eId = "a".repeat(32),
    sEvent = {
      eventId: eId,
      issueId: "701",
      dateCreated: stamp,
      title: "failure",
      message: "CANARY",
      user: { name: "CANARY" },
    };
  const card = {
    id: 1,
    collection_id: 2,
    database_id: 3,
    name: "question",
    updated_at: stamp,
    dataset_query: { native: { query: "CANARY" } },
  };
  const bytes = Buffer.from("plain"),
    sha = createHash("sha1").update("blob 5\0plain").digest("hex");
  const content = {
    type: "file",
    path: "src/a.ts",
    encoding: "base64",
    size: 5,
    sha,
    content_base64: bytes.toString("base64"),
    download_url: "CANARY",
  };
  const cases = [
    [
      "gmail.fetch_emails",
      mail.search,
      { query: "report" },
      { messages: [message] },
      { messages: Array.from({ length: 51 }, () => ({ ...message })) },
    ],
    [
      "gmail.get_message",
      mail.get,
      { messageId: "101" },
      { ...message, date: stamp, from: "sender", body: '<img src="CANARY">' },
      { messageId: "other" },
    ],
    [
      "gmail.fetch_message_by_thread_id",
      mail.thread,
      { threadId: "201" },
      { threadId: "201", messages: [message] },
      { threadId: "201", messages: [{ ...message, threadId: "other" }] },
    ],
    [
      "googlecalendar.list_events",
      cal.list,
      {},
      { items: [event] },
      { items: [{ ...event, start: { date: "2026-01-01", dateTime: stamp } }] },
    ],
    ["googlecalendar.get_event", cal.get, { eventId: "101" }, event, { ...event, id: "other" }],
    [
      "googledrive.files.list",
      drive.search,
      { name: "report" },
      { files: [file] },
      { files: [{ ...file, driveId: "shared" }] },
    ],
    [
      "googledrive.files.get",
      drive.get,
      { fileId: "101" },
      file,
      { ...file, mimeType: "application/octet-stream" },
    ],
    [
      "github.get_issue",
      repo.issue,
      { number: 1 },
      issue,
      { ...issue, html_url: "https://github.com/other/demo/issues/1" },
    ],
    ["github.get_pull_request", repo.pull, { number: 1 }, pull, { ...pull, number: 2 }],
    [
      "github.list_pull_request_files",
      repo.changes,
      { number: 1 },
      { files: [{ filename: "src/a.ts", status: "added", patch: "CANARY" }] },
      { files: [{ filename: "../other", status: "added" }] },
    ],
    [
      "github.get_file_contents",
      repo.file,
      { path: "src/a.ts" },
      content,
      { ...content, sha: "0".repeat(40) },
    ],
    [
      "github.search_issues_and_pull_requests",
      repo.issues,
      { term: "needle" },
      { items: [issue] },
      { items: [{ ...issue, html_url: "https://github.com/acme/elsewhere/issues/1" }] },
    ],
    [
      "github.search_code",
      repo.code,
      { term: "needle" },
      { items: [{ repository: { full_name: "acme/demo" }, path: "x", sha }] },
      { items: [{ repository: { full_name: "acme/other" }, path: "x", sha }] },
    ],
    [
      "sentry.list_organization_issues",
      sentry.issues,
      {},
      { issues: [sIssue] },
      { issues: [{ ...sIssue, project: { id: "18" } }] },
    ],
    ["sentry.get_issue", sentry.issue, {}, { issue: sIssue }, { issue: { ...sIssue, id: "702" } }],
    [
      "sentry.list_issue_events",
      sentry.events,
      {},
      { events: [sEvent] },
      { events: [{ ...sEvent, issueId: "702" }] },
    ],
    [
      "sentry.get_issue_event",
      sentry.event,
      { eventId: eId },
      { event: sEvent },
      { event: { ...sEvent, eventId: "b".repeat(32) } },
    ],
    [
      "google_bigquery.list_datasets",
      bq.datasets,
      {},
      { datasets: [{ projectId: "project-example", datasetId: "approved" }] },
      { datasets: [{ projectId: "other-project" }] },
    ],
    [
      "google_bigquery.list_tables",
      bq.tables,
      {},
      { tables: [{ projectId: "project-example", datasetId: "approved", tableId: "events" }] },
      { tables: [{ projectId: "project-example", datasetId: "other" }] },
    ],
    [
      "metabase.list_cards",
      cards.list,
      {},
      { cards: [card] },
      { cards: [{ ...card, database_id: 4 }] },
    ],
    [
      "metabase.get_card",
      cards.get,
      {},
      { card },
      { card: { ...card, updated_at: "2025-01-01T00:00:00Z" } },
    ],
  ];
  for (const [id, compile, args, ok, bad] of cases) {
    const meta = await metadata(id),
      read = compile(meta, args);
    assert.equal(read.id, id);
    assert.ok(
      validateActionInput(meta.data, read.input).valid,
      id + " host request invalid for tagged schema",
    );
    assert.doesNotMatch(JSON.stringify(read.project(ok)), /CANARY|Bearer synthetic/);
    assert.throws(() => read.project(bad));
    assert.throws(() => compile(meta, { ...args, context: { connectionName: "other" } }));
    for (const key of ["inputSchema", "outputSchema"])
      assert.throws(() => compile({ success: true, data: { ...meta.data, [key]: {} } }, args));
  }
  const code = await metadata("github.search_code");
  for (const term of ["OR", "x repo:other/private", "*", "x\nOR"])
    assert.throws(() => repo.code(code, { term }));
  const secretPath = "src/ghp_SYNTHETIC_CANARY.ts";
  assert.throws(() =>
    repo
      .code(code, { term: "demo" })
      .project({ items: [{ repository: { full_name: "acme/demo" }, path: secretPath, sha }] }),
  );
  const f = await metadata("github.get_file_contents");
  for (const p of ["../x", "a//b", "x%2fy", "/escape", ".git/config", secretPath])
    assert.throws(() => repo.file(f, { path: p }));
}
