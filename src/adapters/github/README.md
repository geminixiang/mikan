# src/adapters/github

Experimental: settings and the conversation layout may change in a minor release (excluded from the 1.0 semver promise in `CHANGELOG.md`).

GitHub adapter: one issue or PR = one conversation. mikan acts as a bound GitHub user account and is driven by signed webhooks (see `DESIGN.md` and [ADR 0015](../../../docs/adr/0015-github-agent-account-and-webhooks.md)).

## Behavior notes

- Delivery is best effort: nothing about deliveries is persisted, repeated GUIDs are dropped in memory, and events sent while mikan is down are lost.
- mikan takes part in an issue or pull request once its office is in the office registry, which `Office.ensure()` writes in the State dir before the first message is logged. The `followup` trigger and the one-time issue context read that record, never the office directory, which the sandbox can write.
- `uploadFile` posts a pointer comment; the REST API cannot attach files.
- There is no streaming: the finished response is posted as one comment, because per-delta edits would churn the API and mark every reply "edited".
- GitHub sets `MessagingInfo.trustModel: "membership"`: only collaborators with at least write access trigger it (`github.minPermission` accepts nothing lower), so `sandbox.defaultSharedVault`, settings-declared MCP servers, and the default OpenConnector token apply as on Slack.

## Repo access and pull requests

The host never runs git (ADR 0016; guard `github-adapter-runs-no-host-processes`). The agent clones, commits, and pushes inside its sandbox with the sandbox's GitHub credentials (the Vault, usually through `sandbox.defaultSharedVault`). What it can push is decided by that token, the account's repository role, and branch protection, not by mikan. The prompt gives the agent account as the commit identity (`<id>+<login>@users.noreply.github.com`).

- `github_checks`: fine-grained PATs have no Checks permission, so check runs from third-party CI apps are not visible.
