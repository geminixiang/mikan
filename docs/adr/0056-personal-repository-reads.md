---
status: accepted
---

# Read Artifact Registry repository metadata in a verified Slack DM

## Decision

A linked owner may ask for the name and format of one operator-approved npm or Python repository. Mikan offers `describe_gar_repository` for live Slack DM work with a confirmed Cloud binding and a compatible issuer. The host verifies the invocation, peer and account generation. Send the confirmed provider account ID to OC for comparison with the credential at dispatch. A connection can be reconnected under the same ID. Check again before returning the answer: a provider can finish an earlier request after revocation.

Use a scoped OC GET with one connection and `read:google_cloud`, no actions, and a separate repository list. Do not reuse [installation approval](0052-approved-private-install.md), infer read permission from package access, or enable [general Cloud MCP](0049-cloud-owner-mcp-boundary.md). A generic action would also require addressing wildcard action grants and cached responses after policy changes.

For this lookup the host needs two fields. Going through a CLI adds a container, a listener and another place to check cancellation without adding information. Keep native `gcloud` as a compatibility test, not a required runtime or an automatic login. The host never proxies arbitrary sandbox commands.

## Compatibility

This pilot supports standard project IDs, not legacy domain-scoped projects. No change to native sign-in, channels, schedules, other platforms or existing installation grants. A missing route disables the tool. An empty read list permits no reads. Google IAM must still permit the lookup.

## Migration

Use an authenticated OC build supporting verified Cloud identities and the scoped read route. Follow the [operator setup](../../src/content/docs/sandbox/vault.md#artifact-registry-in-slack-dms). Restart Mikan after changing issuer capabilities. No data migration or additional OAuth scope.

## Rollback

Remove the read list to stop new lookups. Let active requests finish or cancel them, then reconcile outstanding runtime grants before replacing OC. Existing installer settings need not change.

## Evidence

The [receipt tests](../../src/test/gar-read.test.ts) exercise account changes, cancellation and peer checks. The [integration test](../../e2e/private-install.e2e.ts) uses a local issuer and synthetic Google responses; these are not live IAM or Slack acceptance.

## Removal condition

Review on 2027-06-30. If 0 installations rely on this lookup, remove it rather than maintaining a separate Cloud interface without users.
