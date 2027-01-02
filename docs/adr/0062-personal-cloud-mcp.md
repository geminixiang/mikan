---
status: accepted
---

# ADR 0062: Separate Google Cloud MCP from package access

A user who connected Artifact Registry to install dependencies did not agree to let an agent edit cloud resources. Conversely, enabling Cloud MCP should not give build scripts a Google identity. Keep [ADR 0049](0049-cloud-owner-mcp-boundary.md) intact. Do not broaden `google_cloud`, install a shared bearer or create a new login and executor for every Google product.

## Decision

- Reserve `google_cloud_mcp` for a separate local OpenConnector (OC) provider. Require a fresh dedicated OAuth client, offline Google user consent to `openid`, `email` and `https://www.googleapis.com/auth/cloud-platform`, and explicit confirmation in the same verified Slack DM. Check Google's subject and verified email; sign the binding with an email proof and a versioned read/write consent marker. A browser callback alone cannot activate it. Wait for a new message.
- Limit the grant to live personal Slack DM work. Do not infer it from history, a channel request, a GitHub continuation, recovery, a job or a schedule. Use the [owner MCP account pin](0057-owner-mcp-account-binding.md) for the subject. Mikan checks the signed binding; OC checks the selected credential, including refresh. Keep credentials on the host. This grants neither CLI nor Application Default Credentials.
- In Pi Code Mode, expose the existing `mcp__owner` interface. OC implements three actions across products: `google_cloud_mcp.list_servers`, `google_cloud_mcp.list_tools` and `google_cloud_mcp.call_tool`. OC resolves operator configuration against a reviewed snapshot of [Google's Cloud table](https://docs.cloud.google.com/mcp/supported-products#google-cloud-mcp-servers), not caller URLs. There are 679 concrete endpoints on 268 hosts plus four regional templates. A hostname alone would conflate distinct paths. Do not follow redirects or accept caller credentials or transport settings.
- Allow discovery separately from invocation. A new name must not become callable merely because Google advertises it. Require the exact server and tool in the client's current policy. This controls names, not semantics or arguments: a changed implementation, arbitrary query or general CLI tool can still exercise broad rights. Treat invocation as potentially destructive. IAM, API enablement and the issued scopes still apply; there is no technical approval step per call. Never replay a write of uncertain outcome.

### 2027-01-02 · One discovery scan

A cursor belongs to the upstream session that issued it. Reopening that session for each page made N pages cost N(N+1)/2 upstream list requests. Walk the cursors in one SDK session instead, keeping them out of the model context. For a known name stop when found. If schemas do not fit, send names and enablement and allow an exact schema request. Neither path changes authentication or policy checks. Preserve independent account checks before and after a call: sampling the subject in parallel with a delayed configuration read released a stale reply in a switch test.

## Compatibility

No migration from package access or Workspace. No change to `google_cloud.*` exclusions or [native reads](0059-native-package-reads.md). Empty tool configuration enables no servers. Without a compatible local provider and account checks, leave Cloud MCP unavailable. An active login can pause other personal MCP access. Review custom uses of the new reserved ID before upgrade.

## Migration

The previous unreleased `list_tools` cursor is no longer accepted. Deploy OC first, then Mikan; reverse that order on downgrade. Drain and back up both installations. Upgrade every OC worker and Mikan before configuring the new client; older Mikan builds may treat this ID as an ordinary connector. Follow the [operator guide](../../src/content/docs/oauth/google-cloud-sdk.md#operator-setup) and [release gates](../2.0.md). Verify the actual scopes issued on authorization and refresh; requested scopes are not proof. Start with discovery only. Review changes to grants as changes for all linked users, not just new logins.

## Rollback

Stop new work, drain in-flight calls and check external effects. Clear the server list, retire outstanding grants and reconcile the mint journal. Forget the bindings, remove the OC connections and revoke the dedicated Google grants before restoring matched backups and binaries. Keep the provider disabled on older versions. Forget alone does not revoke OAuth or remove history.

## Evidence

The local `cloud-mcp.e2e.ts` fixture runs OC against a synthetic MCP server. It checks discovery, denial of a newly advertised tool, an allowed call, unlink and job isolation. It cannot establish Google consent, IAM, regional availability or billing behavior.

## Removal condition

Review on 2027-06-30. Retire the provider only after zero bindings and zero outstanding grants remain, or replace it with equivalent consent, identity and exact destination and tool controls. Never convert package grants into Cloud MCP grants.
