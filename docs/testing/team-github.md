# Slack channel reads through a GitHub App

Disabled by default. A personal DM login never gives a channel access. The channel tool reads the default README (first 32,000 UTF-16 code units), the first page of open PRs or open issues (at most 30 items). Issues exclude PRs on the same GitHub page. List results contain numbers, titles and GitHub links, not bodies. These results are not a complete inventory. No push, clone, issue creation, review, CI logs or general GitHub API calls are available through this tool.

## Configure an isolated test

1. Decide who may see the data. Approve the **entire channel audience and its history**, not just the requester. Do not use a channel with unauthorized guest readers, external integrations or Slack Connect. Slack must allow the bot to read channel and user metadata. Invite it to the approved channel. Use a dedicated private test channel first.
2. Create a dedicated GitHub App. Disable webhooks and do not enable user authorization. Grant repository Metadata (read), Contents (read for README), Pull requests (read for PRs) and Issues (read for issues) only as needed. No write or organization permissions. Install on **Only select repositories**. Check this in GitHub at setup and after any change: OC's connection summary reports stored permissions, not the current repository selection. Do not reuse an overprivileged App.
3. Use an authenticated, encrypted OC installation. On the trusted host, register the App via OC's admin `POST /v1/connections/github/connect/custom-credential`. Set `scope` to `team:slack:T123` using the actual Slack workspace ID; `values` contains `appId`, `installationId` and `privateKey`. Supply the private key directly to OC from a protected source. Never put it in chat, the command line, Mikan settings, environment variables or a container. Record the returned `data.id` (OC connection ID, not App ID, alias or installation ID). Reconnect in OC after changing permissions. Never grant generic runtime clients access to this scope. See [OC connection API](https://github.com/oomol-lab/open-connector/blob/v1.13.0/docs/programmatic-connections.md).
4. Use the existing Mikan OC configuration (including the host link origin and issuer authentication). Add this entry to **host** `~/.mikan/settings.json`, merging with existing Slack settings. The GitHub webhook adapter is not required.

```json
{
  "slack": {
    "githubApp": [
      { "team": "T123", "channel": "C456", "connection": "app123", "repos": ["acme/demo"] }
    ]
  }
}
```

One binding per team and channel. Duplicates fail closed. No wildcard. Names are case-insensitive; the owner must be the installation account. Do not reuse a repository name for different data without first removing its bindings. The host reads the policy at invocation; changes do not erase material already in Slack or a session. Normal OC v1.13.0 is sufficient for team actions; the personal Git extension is separate.

## Acceptance

Ask a full member to mention Mikan and request `acme/demo`'s README, then its open PRs and issues. Compare results with GitHub and inspect Slack on the receiving side. Repeat from an unbound channel and request an unapproved repo from the bound channel. Use a unique private marker not already in chat. Confirm no unauthorized provider call, no writes and no access via personal OAuth. Remove the binding and retry. Check OC runtime tokens and any pending mint journal entries; do not discard unresolved intents. OC installation tokens may be cached inside OC independently of the per-call Mikan grants. The OC runtime grant has no server-side TTL; cleanup failures require reconciliation.

For a local integration test with no real GitHub account, install dependencies in a trusted OC v1.13.0 checkout, then run:

```sh
MIKAN_TEST_GITHUB_OC_CHECKOUT=/path/to/open-connector node_modules/.bin/vitest run --config .config/vitest.e2e.config.ts e2e/egress/team-github.e2e.ts
```
