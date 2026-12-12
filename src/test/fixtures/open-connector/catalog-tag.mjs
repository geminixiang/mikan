// Run with Bun and a local OC clone. Read immutable git objects, never execute its working tree.
import assert from "node:assert/strict";
import { witnessCodecs } from "./catalog-codecs.mjs";
import { witnessQuery } from "./catalog-query.mjs";
import { witnessResources } from "./catalog-resources.mjs";
import { witnessPrincipals } from "./catalog-principals.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
const repo = resolve(process.argv[2]);
const rev = "3d673b103d5c14b4ade6b8fc4802fcbdafe62091";
const git = (...args) =>
  execFileSync("git", ["-C", repo, ...args], { maxBuffer: 64 * 1024 * 1024 });
assert.equal(git("rev-parse", "v1.11.0^{}").toString().trim(), rev);
const root = mkdtempSync(join(tmpdir(), "oc-read-catalog-"));
const reads = {
  gmail: ["get_profile", "fetch_emails", "get_message", "fetch_message_by_thread_id"],
  googlecalendar: ["list_calendars", "list_events", "get_event"],
  googledrive: ["drives.list", "files.list", "files.get", "files.export"],
  github: [
    "get_repository",
    "get_current_user",
    "get_issue",
    "get_pull_request",
    "list_pull_request_files",
    "get_file_contents",
    "search_issues_and_pull_requests",
    "search_code",
  ],
  sentry: [
    "list_organization_integrations",
    "list_organization_issues",
    "get_issue",
    "list_issue_events",
    "get_issue_event",
  ],
  google_bigquery: [
    "list_projects",
    "list_datasets",
    "list_tables",
    "query",
    "start_query_job",
    "get_query_results",
    "get_job",
    "cancel_job",
  ],
  metabase: ["list_cards", "get_card", "call_tool"],
};
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
try {
  const archive = join(root, "source.tar.gz");
  git("archive", "--format=tar.gz", "-o", archive, rev, "src", "package.json");
  execFileSync("tar", ["-xf", archive, "-C", root]);
  symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
  const load = (path) => import(pathToFileURL(join(root, "src", path)).href);
  globalThis.fetch = async () => {
    throw Error("Network disabled");
  };
  const evidence = {};
  for (const [service, names] of Object.entries(reads)) {
    const { provider } = await load(`providers/${service}/definition.ts`);
    const actions = provider.actions;
    for (const name of names) {
      const a = actions.find((x) => x.id === `${service}.${name}`);
      assert.ok(a, `${service}.${name} missing from tag`);
      if (process.argv[3] === "--fixture" && a.id === process.argv[4])
        console.log(
          JSON.stringify(
            {
              id: a.id,
              service: a.service,
              operationType: a.operationType,
              requiredScopes: a.requiredScopes,
              providerPermissions: a.providerPermissions,
              inputSchema: a.inputSchema,
              outputSchema: a.outputSchema,
            },
            null,
            2,
          ),
        );
      evidence[a.id] = {
        effect: a.operationType,
        scopes: a.requiredScopes,
        permissions: a.providerPermissions,
        input: digest(a.inputSchema),
        output: digest(a.outputSchema),
      };
    }
  }
  const drive = await load("providers/googledrive/executors.ts");
  const exported = await drive.executors["googledrive.files.export"](
    { fileId: "fixture", mimeType: "text/plain", includeSharedDrives: false },
    {
      getCredential: async () => ({
        authType: "oauth2",
        profile: { accountId: "101" },
        accessToken: "fixture",
        tokenType: "Bearer",
      }),
    },
  );
  assert.equal(exported.ok, false);
  assert.match(exported.error.message, /requires local transit file storage/);
  const { provider: metabase } = await load("providers/metabase/definition.ts");
  assert.deepEqual(
    metabase.actions
      .filter((a) => a.name.includes("card"))
      .map((a) => a.name)
      .toSorted(),
    ["get_card", "list_cards"],
  );
  assert.equal(metabase.actions.find((a) => a.name === "call_tool").operationType, "destructive");
  await witnessPrincipals(load);
  await witnessResources(load);
  await witnessQuery(load);
  await witnessCodecs(load);
  const lock = { revision: rev, actions: evidence };
  if (process.argv[3] === "--print-lock")
    console.log(
      "export const pinnedReadMetadata = " + JSON.stringify(lock, null, 2) + " as const;",
    );
  else if (!process.argv[3])
    assert.deepEqual(
      lock,
      (await import("../../../vault/pinned-read-metadata.ts")).pinnedReadMetadata,
    );
} finally {
  rmSync(root, { recursive: true, force: true });
}
