# Current decisions

Start with the [architecture](../architecture.md) for data flow, [Office policy](../office-policy.md) for access, and [release checklist](../2.0.md) for deployment. Use the records below for rationale, compatibility and rollback. Evidence describes the build tested, not necessarily the current release.

## Where to look

- **Conversations and files:** [Office identity](0005-office-address-identity.md), [no cross-office mounts](0042-no-cross-office-files.md), [host trust](0016-host-sandbox-trust-boundary.md) and the [2.x compatibility contract](0039-stable-2x-contract.md).
- **Agent and state:** [Pi Durable](0017-pi-durable-harness.md), [thread forks](0018-one-durable-storage-per-office.md), [recovery](0027-interrupted-runs-continue-after-restart.md), [subagents](0031-a-minimal-subagent.md), [background jobs](0033-background-jobs.md) and [recurring runs](0051-scheduled-run-sessions.md).
- **Chat:** [Slack input receipts](0036-slack-input-receipts.md), [history backfill](0035-read-channel-history-on-join.md), [suggested replies](0034-suggested-replies.md) and the [experimental GitHub adapter](0015-github-agent-account-and-webhooks.md).
- **GitHub accounts:** [personal Git](0043-login-gives-git-in-dm.md), [DM confirmation](0044-github-login-continuation.md), [team reads](0045-team-github-app.md), [paired Apps](0046-paired-github-apps.md), [transport](0048-github-transport-grants.md) and [channel handoff](0055-channel-work-continues-in-dm.md). The GitHub chat adapter is not a channel write identity.
- **Other integrations:** [personal accounts](0037-credentials-follow-the-sender.md), [Workspace and Sentry](0047-personal-workspace-and-sentry.md), [scoped Cloud access](0049-cloud-owner-mcp-boundary.md), [host downloads](0050-cloud-download-boundary.md), [private installs](0052-approved-private-install.md) and [channel Metabase](0053-team-metabase-reads.md).

Numbers are stable. Gaps are intentional. Use Git history for superseded decisions and experiments, not as current instructions. For example, [0042](0042-no-cross-office-files.md) replaces file visibility and snapshots, [0031](0031-a-minimal-subagent.md) defines the current subagent, and [0054](0054-channels-read-your-dm-writes.md) distinguishes Mikan-provided access from a user's own sign-in.
