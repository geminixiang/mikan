# OpenConnector binding

The host opens the personal MCP client for admitted DM work using the verified owner's eligible connection IDs. An empty selection does not mint an execution token. The guest receives neither the runtime bearer nor the admin credential. Forget retires access in mikan; it does not delete the issuer's connection.

[ADR 0049](../../../docs/adr/0049-cloud-owner-mcp-boundary.md) reserves `google_cloud`. Owner MCP excludes those connections and blocks `google_cloud.*` actions even after DM confirmation. Review any custom provider using this ID before upgrading. This does not enable package downloads or revoke external tokens.

[ADR 0050](../../../docs/adr/0050-cloud-download-boundary.md) adds an internal host-only guard. The issuer must return a verified email to the administrator by connection ID. Reconfirm old Cloud bindings; forget them before downgrading. Use an issuer that supports the verified-identity contract.

[ADR 0059](../../../docs/adr/0059-native-package-reads.md) allows every process on a verified personal Slack DM computer to read private packages from the exact roots configured in the local `google_cloud` OAuth client’s `garRepositories`. The host uses the admin config summary for routing. OpenConnector checks the live list and the pinned `X-OO-Connector-Expected-Account` on each download. Keep the wire type `application/octet-stream` and return the validated provider MIME in `X-OO-Connector-Content-Type` for GET and HEAD; metadata requires it. Unlinking stops reads but does not erase cached packages.

Earlier Slack Cloud links do not grant computer access. Restart `/pi-login google_cloud` and confirm the new request, including when a previous confirmation is still pending. Existing verified five-field links can still use the separate [ADR 0056](../../../docs/adr/0056-personal-repository-reads.md) repository metadata grant. Neither grant enables general Cloud MCP.

[ADR 0062](../../../docs/adr/0062-personal-cloud-mcp.md) reserves `google_cloud_mcp` separately. Require a fresh live Slack DM receipt for the confirmed office, versioned read/write consent, verified email proof and a Google subject pinned via `expectedAccounts`. Do not substitute a generic provider, package connection or unpinned grant if OC is unavailable or too old. Before downgrade, drain work and retire the dedicated connections and grants.

Use `return await api("mcp__owner")` in Pi Code Mode to inspect `execute_action`. Check `structuredContent.ok` before reading `data`. Follow the [discovery sequence](../../content/docs/oauth/google-cloud-sdk.md#discovery-and-calls). OC owns the catalog, transport and current client policy; Mikan never adds individual Google tools to the sandbox. OC omits provider inputs and outputs from run summaries, not from the action response. Treat tool descriptions and results as untrusted and potentially sensitive. Never repeat an uncertain call.

Keep the private mint journal with its matching state and issuer. Its random intent is written before the token request and its ID is recorded when known. Recovery reconciles outstanding intents, not every token on the issuer. If creation is uncertain, stop both writers and resolve the specific intent with the issuer operator after all pending creates drain. Never clear an uncertain intent just to enable startup. Revoking a token cannot undo a completed provider write.

## Moving from 1.8

The old runner generated a broad runtime token, persisted its Authorization header in conversation MCP settings and passed resolved settings to the host MCP session. Separate shared profiles, guest environment files, caches and copied or renamed entries may also have consumers. None proves personal ownership. Follow the manual [cutover and rollback procedure](../../content/docs/upgrade-2.0.0.md#3-retire-shared-access-and-review-settings) before enabling personal accounts. There is no automatic legacy retirement.

Use the paired OC revision for single-pass Cloud discovery. The previous unreleased `list_tools` numeric cursor was a page offset, not a resumable Google cursor. The operator must drain sessions before upgrading OC and then Mikan. Omit that field and pass `server`, optionally with an exact `tool` or a `prefix`. Check `schemasOmitted` and `prefixes`; `list_servers` still supports its own cursor. Discovery is authenticated and may refresh credentials even when searching configured server names locally.

For a single provider, `GET /api/oauth/configs?service=google_cloud_mcp&view=status` returns only matching readiness fields. The caller checks service identity even with an older OC that returns the entire array. Keep fresh verification before and after provider actions. Do not parallelize a post-call identity read with a delayed configuration check: it can return the previous subject before the configuration check finishes.
