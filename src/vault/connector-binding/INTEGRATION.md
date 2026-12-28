# OpenConnector binding

The host opens the personal MCP client for admitted DM work using the verified owner's eligible connection IDs. An empty selection does not mint an execution token. The guest receives neither the runtime bearer nor the admin credential. Forget retires access in mikan; it does not delete the issuer's connection.

[ADR 0049](../../../docs/adr/0049-cloud-owner-mcp-boundary.md) reserves `google_cloud`. Owner MCP excludes those connections and blocks `google_cloud.*` actions even after DM confirmation. Review any custom provider using this ID before upgrading. This does not enable package downloads or revoke external tokens.

[ADR 0050](../../../docs/adr/0050-cloud-download-boundary.md) adds an internal host-only guard. The issuer must return a verified email to the administrator by connection ID. Reconfirm old Cloud bindings; forget them before downgrading. Use an issuer that supports the verified-identity contract.

[ADR 0052](../../../docs/adr/0052-approved-private-install.md) is the only download caller. [ADR 0056](../../../docs/adr/0056-personal-repository-reads.md) uses an independent read grant for repository metadata; it does not grant downloads or general Cloud access. A download needs a host-registered install grant for one approved connection, account generation and repository, and serves only `.tgz` and `.whl` artifacts to a disposable installer. The conversation computer has no package route.

Keep the private mint journal with its matching state and issuer. Its random intent is written before the token request and its ID is recorded when known. Recovery reconciles outstanding intents, not every token on the issuer. If creation is uncertain, stop both writers and resolve the specific intent with the issuer operator after all pending creates drain. Never clear an uncertain intent just to enable startup. Revoking a token cannot undo a completed provider write.

## Moving from 1.8

The old runner generated a broad runtime token, persisted its Authorization header in conversation MCP settings and passed resolved settings to the host MCP session. Separate shared profiles, guest environment files, caches and copied or renamed entries may also have consumers. None proves personal ownership. Follow the manual [cutover and rollback procedure](../../content/docs/upgrade-2.0.0.md#3-retire-shared-access-and-review-settings) before enabling personal accounts. There is no automatic legacy retirement.
