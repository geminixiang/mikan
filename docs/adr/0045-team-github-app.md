---
status: accepted
---

# Give a Slack channel a specific GitHub read capability, not a user's login

2026-12-26. Clarifies the team-integration boundary in [ADR 0037](0037-credentials-follow-the-sender.md). [Personal Git](0043-login-gives-git-in-dm.md) and [login continuation](0044-github-login-continuation.md) remain DM-only.

## Decision

Use a dedicated read-only GitHub App through OpenConnector (OC). A host operator authorizes one Slack workspace and channel, one OC connection and exact repositories. No channel inherits a person's account, a shared PAT or a generic GitHub proxy. No credential goes into a workspace, model or guest. An ordinary live human message can invoke one of three fixed provider reads; a viewer, background job, schedule, bot, DM or interactive callback cannot acquire this tool.

The host rechecks the live route, Pi invocation, current policy, internal channel and requester. It accepts only a scoped GitHub installation connection with a matching account and supported read permissions. Each OC runtime grant allows one action and one connection, no proxy, no trigger and no enrollment. The host builds the provider arguments, checks returned repository and connection identity, limits output and awaits revocation before releasing results. It rechecks channel, actor and policy before returning data to the agent. OC enforces action and connection, **not** the repository parameter. The installation itself must be restricted in GitHub.

A grant is permission to disclose data to **all readers of that channel**, including future members and integrations. It is not per-reader GitHub authorization. Guest callers and shared channels are rejected, but other readers can see past replies. Removing a binding cannot retract messages, retained files, model context or data already delivered. Use a dedicated restricted channel or do not enable this feature if its audience can drift beyond the intended group.

## Compatibility

Default off. Existing credentials, personal Git, GitHub webhook settings and disabled shared MCP configuration are unaffected. No general-purpose channel shell credentials. No new dependency or environment variable.

## Migration

Follow [the operator procedure](../testing/team-github.md). Start with a disposable private repository and a dedicated internal channel. Retire broad legacy grants separately; adding this setting does not revoke them.

## Rollback

Remove the channel binding and drain in-flight reads. Check OC runtime grants and the public mint journal before disconnecting the App. Remove the GitHub installation or revoke its key if retiring it. Older builds ignore the new setting. Keep the journal until recovery confirms cleanup.

## Evidence

`src/test/team-github.test.ts` covers Pi invocation, sibling and viewer denial, scope, repo and output checks, cancellation of access and failed revocation. `src/test/slack-bot.test.ts` checks Slack identity and sharing flags. `e2e/egress/team-github.e2e.ts` exercises stock OC v1.13.0 with a simulated GitHub provider. No real App installation has been validated.

## Removal condition

On 2027-03-31, if at least one deployment has enabled this feature for 30 days but there have been zero successful channel reads in that period, remove the channel tool after draining outstanding grants. Keep DM credentials separate regardless.
