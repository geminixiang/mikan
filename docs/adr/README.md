# Current decisions

Start with the [architecture](../architecture.md) for data flow, [Office policy](../office-policy.md) for access, and [release checklist](../2.0.md) for deployment. Use the records below for rationale, compatibility and rollback. Evidence describes the build tested, not necessarily the current release.

Numbers are stable. Gaps are intentional. When a decision changes, update the affected guidance in the same change. For a partial replacement, retain the still-active rule and link the new decision. For a full replacement, retire the file and its index entry together. Use Git history for prior wording.

## Where to look

### Office and isolation

- [0003 · Office isolation](0003-isolated-conversation-offices.md)
- [0005 · Platform identity](0005-office-address-identity.md)
- [0016 · Host trust](0016-host-sandbox-trust-boundary.md)
- [0042 · No cross-office mounts](0042-no-cross-office-files.md)

### Execution

- [0064 · Optional Slack DM SSH projects](0064-ssh-projects.md)
- [0004 · Persistent computers vs. disposable workers](0004-persistent-offices-and-ephemeral-factory-floors.md)
- [0022 · Sandbox contract](0022-sandbox-contract-not-a-container-engine.md)
- [0023 · Image updates](0023-mikan-keeps-its-sandbox-image-current.md)
- [0025 · Desktop](0025-office-desktop-shared-with-people.md)
- [0030 · Browser CLI](0030-browse-with-the-agent-browser-cli.md)

### Agent and knowledge

- [0017 · Pi Durable](0017-pi-durable-harness.md)
- [0006 · Skills, not executable extensions](0006-remove-executable-extensions.md)
- [0029 · Memory](0029-remove-memory-capture.md)
- [0024 · Web fetch](0024-web-fetch-as-a-host-tool.md)
- [0031 · Subagents](0031-a-minimal-subagent.md)
- [0007 · OTLP](0007-standard-otlp-observability.md)

### Sessions and recovery

- [0010 · Long-lived sessions](0010-long-lived-sessions-replace-biweekly-rotation.md)
- [0018 · DM forks](0018-one-durable-storage-per-office.md)
- [0027 · Interrupted runs](0027-interrupted-runs-continue-after-restart.md)
- [0063 · Recovery and delivery](0063-recovery-and-delivery.md)
- [0033 · Background jobs](0033-background-jobs.md)
- [0060 · Office events in the originating session](0060-office-events-in-the-originating-session.md)
- [0061 · One event tool, explicit personal access](0061-one-event-tool.md)

### Chat

- [0001 · Slack rendering](0001-slack-native-markdown-blocks.md)
- [0026 · Slack setup](0026-mikan-keeps-its-slack-app-configured.md)
- [0035 · History backfill](0035-read-channel-history-on-join.md)
- [0036 · Input receipts](0036-slack-input-receipts.md)
- [0034 · Suggested replies](0034-suggested-replies.md)
- [0015 · GitHub webhooks (experimental)](0015-github-agent-account-and-webhooks.md)

### Accounts and Git

- [0037 · Credential ownership](0037-credentials-follow-the-sender.md)
- [0043 · Personal Git](0043-login-gives-git-in-dm.md)
- [0044 · Login continuation](0044-github-login-continuation.md)
- [0045 · Team reads](0045-team-github-app.md)
- [0046 · Paired Apps](0046-paired-github-apps.md)
- [0048 · Transport grants](0048-github-transport-grants.md)
- [0054 · Channel defaults](0054-channels-read-your-dm-writes.md)
- [0055 · DM handoff](0055-channel-work-continues-in-dm.md)

### Other integrations

- [0047 · Workspace and Sentry](0047-personal-workspace-and-sentry.md)
- [0049 · Cloud scope](0049-cloud-owner-mcp-boundary.md)
- [0050 · Host downloads](0050-cloud-download-boundary.md)
- [0053 · Team Metabase](0053-team-metabase-reads.md)
- [0056 · Personal Artifact Registry reads](0056-personal-repository-reads.md)
- [0057 · Personal MCP account binding](0057-owner-mcp-account-binding.md)
- [0058 · Connector login buttons](0058-connector-login-buttons.md)
- [0059 · Native package reads](0059-native-package-reads.md)
- [0062 · Personal Google Cloud MCP](0062-personal-cloud-mcp.md)

### Upgrades

- [0014 · Versioned migrations](0014-versioned-state-migrations.md)
- [0039 · 2.x compatibility](0039-stable-2x-contract.md)
