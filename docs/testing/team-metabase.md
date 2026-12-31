# Slack channel reads through a Metabase API key

Disabled by default. See [ADR 0053](../adr/0053-team-metabase-reads.md). A bound channel gets `team_metabase_read`, which calls one of nine fixed Metabase MCP tools (`browse_data`, `browse_collection`, `search`, `get_content`, `get_parameter_values`, `glossary`, `learn`, `execute_query`, `run_saved_question`), and, only with `sql: true`, `team_metabase_sql`, which calls `execute_sql`. Results are cut to 32,000 characters and say so. No tool discovery or personal login. The tool list alone does not guarantee read-only database access.

## Configure an isolated test

1. Decide who may see the data. Approve the **entire channel audience and its history**, not just the requester. Do not use a channel with guests, external integrations or Slack Connect. Invite the bot. Use a dedicated private test channel first.
2. In Metabase create **one group and one API key for this channel only**. Grant the group only the collections and tables that audience may see. Remove native-query permission unless you intend `sql: true`. Query handles belong to the API key: a key shared by two channels lets each read the other's results, so the settings file is refused when one connection appears twice.
3. Require a read-only database account even with `sql: false`. Saved questions can run stored native SQL through `run_saved_question` or `execute_query`. Enabling `sql: true` additionally allows the caller to supply SQL directly.
4. Use an OpenConnector (OC) build that has `metabase.call_read_tool` and `metabase.execute_sql`. On the trusted host, register the key with OC's admin `POST /v1/connections/metabase/connect/api-key`: `scope` is `team:slack:T123` with the real Slack workspace ID, `apiKey` is the key, `extra.instanceUrl` is the instance URL. Supply the key to OC from a protected source. Never put it in chat, the command line, Mikan settings, environment variables or a container. Record the returned `data.id`. Never grant generic runtime clients access to this scope.
5. Add the binding to **host** `~/.mikan/settings.json`, merging with existing Slack settings:

```json
{
  "slack": {
    "metabase": [{ "team": "T123", "channel": "C456", "connection": "mb123" }]
  }
}
```

One binding per team and channel, one connection per binding, no wildcard. The host reads the setting at every call; a change does not erase what is already in Slack or a session.

## Allow a recurring schedule

Recurring schedules get no Metabase tool unless listed. One-time reminders and background jobs never do.

**Upgrading from v1 approvals:** Review every report, including top-level ones. A report now runs with the originating session’s history. Timers still run with old approvals, but cannot query Metabase. They can still see earlier results in the session. Remove obsolete approvals rather than carrying both versions.

1. Create the schedule in the intended channel or thread, then print its definition on the host:

```sh
mikan office schedules
```

Each line gives `file`, `channel`, `sha256`, `cron`, `timezone` and `text`, plus `thread` for a thread target. Check the destination and read the text. The session can contain untrusted messages and tool results; a thread does not narrow the approved channel audience. Refuse a schedule that tells the model to follow a file, a message or a link: the hash does not cover those, and a run can send what it read out through the sandbox's network access.

2. If you trust that context, list the file and its new `sha256` under the channel's binding. Replace the example values with the reviewed output:

```json
{
  "slack": {
    "metabase": [
      {
        "team": "T123",
        "channel": "C456",
        "connection": "mb123",
        "sql": true,
        "schedules": [
          {
            "file": "weekly-revenue.json",
            "sha256": "f5f6e9d3a721eac6ed163c0bff3b2fc2cb110db0282fe29668bc34d4636b305c"
          }
        ]
      }
    ]
  }
}
```

The v2 hash covers the normalized text, cron expression and time zone, channel and optional thread, not the session history. A change that alters the hash removes access, whether made by a person or by the agent's `event` tool. Print and review the new definition before listing it again. Reapproval allows new ticks from the reviewed definition, not pending or running ticks from the old one. A tick queued with a v1 hash or no hash still runs without Metabase; let the next approved tick run rather than replaying the earlier report. A listed schedule gets these tools and no other credential.

## Acceptance

With project owner and operator approval, ask a full member to mention Mikan in the bound channel and request a known saved question. Compare with Metabase. Repeat from an unbound channel. Verify the write tool is absent and SQL is unavailable without `sql: true`. Let a listed schedule run once, change its text, and verify that its next run does not get Metabase tools. Also check that a pending tick cannot read after restart if you remove its approval or edit and reapprove its timing before it runs. Remove the binding and retry without replacing the channel's Computer. Check OC runtime tokens and pending entries in the public mint journal after each step; the OC runtime grant has no server-side TTL, so a failed cleanup needs reconciliation.

For a local integration test with no real Metabase, install dependencies in a trusted OC checkout that has the two actions, then run:

```sh
MIKAN_TEST_GITHUB_OC_CHECKOUT=/path/to/open-connector \
  npm run test:e2e -- e2e/egress/team-metabase.e2e.ts
```
