---
status: accepted
---

# ADR 0053: A Slack channel reads Metabase through its own key, also from approved schedules

Date: 2026-12-27

This is the scheduled exception to the team-access rule in [ADR 0037](0037-credentials-follow-the-sender.md): an operator approves a recurring schedule by name and content. [Team GitHub reads](0045-team-github-app.md) stay unavailable to schedules.

## Context

Channels used a shared Metabase MCP server whose one key served every tool the server exposes, write tools included, to every run. In each of 5 sampled production conversations `execute_sql` was among the three most used Metabase tools. Reminder runs connect to no installation MCP server, so recurring reports have no data source.

## Decision

1. **Two OpenConnector (OC) actions, two host tools.** OC's `metabase` provider gains `metabase.call_read_tool`, which accepts nine fixed Metabase MCP tool names (`browse_data`, `browse_collection`, `search`, `get_content`, `get_parameter_values`, `glossary`, `learn`, `execute_query`, `run_saved_question`) and refuses any other before an upstream request, and `metabase.execute_sql`, which always calls upstream `execute_sql`. The host offers `team_metabase_read` (`tool`, `arguments`) and, only where the channel's binding says `sql: true`, `team_metabase_sql` (`arguments`). The host checks the tool name against the same nine names before it reads the connection. There is no tool discovery and no write tool.
2. **A host setting binds one workspace and channel to one OC connection.** `slack.metabase` in the host `settings.json` lists `team`, `channel`, `connection`, optional `sql` and optional `schedules`. A connection ID listed twice, or a channel listed twice, makes the settings file invalid and names the entry: Metabase query handles belong to the API key, so two channels on one key could read each other's results. The connection must be service `metabase`, scope `team:slack:<team>`, active, `authType` `api_key`, and not a marketplace connection; the host reads it before and after each call.
3. **One call, one grant.** Each call mints an OC runtime token for exactly that action and that connection, with no proxy, trigger or enrollment, records it in the public mint journal of ADR 0045, and awaits its revocation before releasing anything. A failed revocation releases nothing. Output is the JSON result cut to 32,000 characters, with a first line that says it is untrusted data and whether it was cut. A refusal from OC or Metabase is returned the same way, cut to 2,000 characters, so the model can correct a query.
4. **Live turns.** The tools are mounted for an ordinary live human message or mention in the bound channel, under the ADR 0045 checks: the Pi invocation, the live route, the current binding, an internal unshared channel and a full member who is not a guest, bot or app, before the call and again before the result is released. A viewer, DM, button, background job, GitHub-triggered run and one-shot reminder get neither tool. The guard and the mint are shared code with Team GitHub; GitHub's repository checks are unchanged.
5. **Recurring schedules are off unless listed.** `schedules` holds `{ file, sha256 }` pairs. The hash is `scheduleDefinitionHash` in `src/events/index.ts`: SHA-256 over a canonical JSON array. [ADR 0060](0060-office-events-in-the-originating-session.md) requires v2 for all schedules. It covers the channel and any thread, the cron expression with runs of spaces collapsed, the trimmed time zone, and the text in NFC with CRLF as LF and trimmed. `mikan office schedules [office-key]` prints it with the text for each periodic schedule. The scheduler records the hash of the definition that fired the tick. When the tick starts, at every call and before every result, the host reads the schedule file, recomputes the hash, and requires all three hashes to match: the tick, the current file, and the single listed entry for that file name. The run's prompt must equal the prompt the file produces now. A pending or active tick cannot use a changed definition's approval, even after an operator lists the new hash; only a tick from that definition can use it. A run has no person, so the requester check is replaced by a fresh check that the channel is still internal, unshared, unarchived and has the bot as a member, and that the binding still names the connection.
6. **Nothing else reaches a schedule.** A listed schedule receives these tools only: no personal credential, no Team GitHub read, no owner MCP, no installation MCP server.

## Residual risks, accepted by the owner

- **Prompt injection in a schedule.** A listed schedule's text is fixed, but what it reads is not. The originating session now contributes chat and previous tool results to the prompt. These can influence the model, as can text in a Metabase cell, a dashboard description or a workspace file. Operators should refuse to list a schedule whose text tells the model to follow a file, a message or a URL, because that hands the instruction to something the hash does not cover.
- **Exfiltration through the sandbox.** A run that read Metabase data can send it out with the sandbox's network access, or post it to the channel. Mikan does not restrict sandbox egress per run. The controls are the size cap, the untrusted-data marking and the scope of the key.
- **The key decides what is readable.** OC enforces the action and the connection, not the arguments. Create a dedicated Metabase group and API key per channel, grant only the collections and tables that channel's whole audience may see, and remove native-query permission unless `sql: true` is intended.
- **SQL is not read-only by construction.** `execute_sql` sends the statement as written. Whether it can change data depends on the database account Metabase connects with. Enable `sql: true` only when that account is read-only. `run_saved_question` runs a saved question's stored query, which may be native SQL its author wrote.
- **Channel audience.** As in ADR 0045, a result is disclosed to every reader of the channel, present and future.

## Considered Options

- **Generalize `team-github.ts`.** Refused: GitHub's repository, account and permission checks have no Metabase counterpart, and a schedule has no requester. Only the invocation guard and the mint-call-revoke sequence are shared.
- **Let schedules use the tools whenever the channel is bound.** Refused: the agent can create and edit schedules, so one injected live turn would become a standing read.
- **Approve by file name only.** Refused for the same reason; the content is what an operator approves.
- **Parse SQL to prove it reads only.** Refused: dialects, CTEs and functions with side effects make this unreliable. The database account is the control.
- **A filtered `list_tools`.** Refused: the nine names are in the tool schema and `learn` returns the instance's guide.

## Compatibility

Default off. No new environment variable or dependency. Without `slack.metabase`, neither live turns nor schedules get these tools. Team GitHub reads behave as before. `slack.metabase` in a conversation's own settings file is ignored and reported as unused. The compatibility examples in `src/test/compatibility-v2.test.ts` are untouched. Stock OpenConnector does not have the two actions; a call there returns its unknown-action refusal and reads nothing. A tick queued without a hash or with a v1 hash still runs, but without Metabase. Schedule filenames and notice IDs do not change.

## Migration

Follow [the operator procedure](../testing/team-metabase.md) to review and reapprove each schedule, including top-level reports, for the shared session context. Use an OpenConnector build with `metabase.call_read_tool` and `metabase.execute_sql`. Retire the shared Metabase MCP key separately; this setting does not revoke it.

## Rollback

Remove the channel's entry from `slack.metabase` and let in-flight calls finish. Check OC runtime tokens and `public-mint-intents.json` before disconnecting the connection, then revoke the API key in Metabase. Builds predating Metabase support ignore the setting. Builds that recognize v1 approvals can honor them again; follow the [event rollback steps](0060-office-events-in-the-originating-session.md#rollback) before downgrading.

## Evidence

Synthetic only. `src/test/team-metabase.test.ts` covers the settings rules, the allowlist, connection identity, one grant per call, failed revocation, the output cap and every denial of the live and scheduled guards. `src/test/team-metabase-run.test.ts` runs the real runner and scheduler: an approved periodic run reads once and is offered no Team GitHub tool; an edited, unlisted, re-hashed or copied schedule and a one-shot reminder are offered no Metabase tool; a live turn is served in the bound channel and not to a sibling channel or a viewer. A pending tick can read after restart only with its original definition and approval: editing and reapproving its cron expression, removing approval, or moving the binding denies it. `src/test/schedule-definition.test.ts` fixes one hash vector and the CLI output. `e2e/egress/team-metabase.e2e.ts` runs OpenConnector fork commit `18df4266` against a simulated Metabase MCP server: 4 upstream calls, 25 refused attempts to use a grant for another action or tool with 0 upstream requests, and 0 runtime tokens left after each call. No real Slack workspace, Metabase instance or database was used.

## Removal condition

Checked on 2027-03-31: if no deployment lists a schedule under `slack.metabase` for 30 days, remove the scheduled path and restore the ADR 0037 and ADR 0045 rule without exception. If 0 deployments bind a channel at all, remove both tools after draining outstanding grants.
