---
status: accepted
---

# Personal credentials stay with the owner in their DM

Personal account access belongs to the verified owner in their DM. A channel cannot borrow it, even when that owner sent the message. A channel can use team access explicitly bound by an operator.

## Context

The Vault had one vault per conversation office. `sandbox.defaultSharedVault` copied one machine identity into every new office: GitHub, Google Cloud, Google Workspace, and Sentry credentials, which reached 93 live conversation vaults in production. Every member of every channel therefore acted as one account. Personal `/login` wrote into the person's DM vault and never applied in channels. A credential stored in a channel's vault acted for everyone in that channel.

The owner asked for one rule for every service and every key, and then for personal credentials only: a shared machine identity cannot say who acted, and every member of a channel acted through it. A GitHub-only version of this rule left Google, Sentry, the API-key services, and ad-hoc keys with a different behavior, and every exception fragments mikan further.

Production evidence (30 days to 2026-12-11):

- The shared account issued about 290 GitHub writes from mikan sandboxes, 70% of them in channels.
- No personal login was active outside legacy directories.
- The live conversation vaults held, besides the shared copy, four ad-hoc keys in three conversations.

## Decision

1. **Personal sign-in belongs in the owner's DM.** Use `/pi-login` on Slack or `/login` elsewhere. The host vault binds the owner to the confirmed OpenConnector account. A copied file, conversation vault or former shared profile supplies no authority. See [GitHub confirmation](0044-github-login-continuation.md) and [Workspace and Sentry](0047-personal-workspace-and-sentry.md).
2. **Keep linked secrets out of the sandbox.** OpenConnector handles provider access. The host checks the current binding for the admitted work; it does not mount provider files or inject linked tokens into the environment. In a linked DM, `git` and `gh` run in the sandbox and the host authorizes requests ([ADR 0043](0043-login-gives-git-in-dm.md)).
3. **A channel uses its own explicit bindings.** [Team GitHub reads](0045-team-github-app.md) and [Metabase](0053-team-metabase-reads.md) are not personal sign-ins. Work that needs a personal account [continues in the requester's DM](0055-channel-work-continues-in-dm.md), with their confirmation. They choose whether to post back.
4. **Delayed work keeps its origin.** DM jobs and [explicit personal schedules](0061-one-event-tool.md) stay bound to the original owner, not the latest sender. Ordinary office events do not gain personal tools just because they run in a DM. Channel jobs run without personal access. A schedule does not inherit live channel tools; [ADR 0053](0053-team-metabase-reads.md) permits Metabase for separately approved recurring schedules.

## Considered Options

- **A shared profile as the base for every run** gives every channel member the same identity and obscures who acted.
- **A personal container per sender in a shared office** separates processes but not work. A script or skill written by one member could run under another member's account.
- **GitHub alone follows the sender** leaves other services with the same shared-account problem.

## Consequences

- The [1.8.x upgrade guide](../../src/content/docs/upgrade-2.0.0.md) covers draining work, retiring old containers and shared credentials, and linking personal accounts again. Stopping a container does not revoke provider access.
- A member can still sign in directly on the shared computer. That is not a host-managed connection and may make the account usable by others there ([ADR 0054](0054-channels-read-your-dm-writes.md)).

## Removal condition

The original 2027-03-31 check (fewer than 3 people with a verified personal login) targeted sandbox credential injection. That path is already removed. Keep the prompt's credential-handling line.
