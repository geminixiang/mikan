# mikan architecture

mikan connects chat platforms to pi-durable, managed OCI or a bound SSH project, and optional
OpenConnector tools. [`src/main.ts`](../src/main.ts) wires the daemon together.

[Decisions](adr/README.md) · [Office authorization](office-policy.md) · [2.0 release gates](2.0.md)

![Mikan data flow](../src/content/docs/assets/architecture.svg)

## Blocks

- [`src/adapters`](../src/adapters) receives chat events and sends replies.
- [`src/runtime`](../src/runtime) admits work and manages turns, jobs, schedules,
  and pending delivery.
- [`src/office`](../src/office) resolves the workspace and what the run can mount.
- [`src/harness`](../src/harness) runs the model and tools through pi-durable.
- [`src/sandbox`](../src/sandbox) resolves the managed computer or an [SSH project](adr/0064-ssh-projects.md) for shell and file work.
- [`src/vault`](../src/vault) manages personal connections on the host.

## Data flow

1. A platform event arrives with its conversation and sender. The runtime
   verifies the route and selects the office before starting work.
2. The office supplies files, settings, and session state. The harness runs the
   turn, using the sandbox for commands and the host for credentialed calls.
3. The runtime sends output back to the original conversation or thread. Jobs
   and schedules resume from stored work rather than from the latest sender.

For an SSH-bound Slack DM the same host tracks the conversation, while the project stays on its own machine. The runner obtains a Pi execution environment only after a matching admission. The operator file selects a target, not permission to run a turn. Managed mounts, account relays and machine-management tools do not follow the conversation onto SSH.

## Where a tool belongs

A message is not proof that a tool is allowed. The host builds the [turn submission](../src/harness/types.ts) separately. It carries platform handles and either admitted tools or a private work fence. The runner binds those tools for one turn; cancellation or retirement ends their use. Message fields cannot add tools.

- **Live channel:** add a function to `liveTeamTools` in [main](../src/main.ts). It receives an admitted Slack channel turn and returns zero, one or several registrations. It owns its provider policy. Keep the per-call checks in [guardedTeamCall](../src/runtime/team-guard.ts) when using a team account. The [fixture-only Jira read](../src/test/team-tools.test.ts) demonstrates the extension point, not a shipped provider.
- **Office event:** the [`event` tool](adr/0061-one-event-tool.md) creates these by default, even in DMs. [Registered notices](../src/runtime/registered-notice.ts) supply only tools approved for that schedule. They do not inherit live channel tools. Public jobs have separate eligibility.
- **DM:** the verified receipt supplies a task fence. Owner tools and MCP leases remain tied to that work, never to a shared tool list. The fence also lets `event` write personal schedules through the turn journal, which handles their delivery and recovery.

[Public admission](../src/runtime/public-occurrence.ts) binds history, settings and capabilities to the exact message until dispatch returns. A successful settings lookup consumes only that permission. Copying a message does not copy its admission.

## State and recovery

| Question                                   | Owner                                                                                           | What must survive a restart?                                                                                                                    |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Which installation can deliver this event? | [Native ingress](../src/runtime/native-ingress.ts)                                              | Rebind the verified installation, recovery route and reply planner before admitting live work. Never infer a route from the last sender.        |
| Which work was admitted?                   | [Turn journal](../src/runtime/turn-journal.ts)                                                  | Persist the original occurrence, work and destination. Recheck ownership in the same transaction as each guarded mutation.                      |
| Did the model answer?                      | [Pi submission](../src/harness/session.ts)                                                      | Read the original submission's outcome. An idle conversation or a later answer is not evidence about this request.                              |
| Did the platform receive the result?       | [Reply outbox](../src/runtime/reply-outbox.ts) and [file outbox](../src/runtime/file-outbox.ts) | Distinguish pending delivery from an attempted write without confirmation. Never treat missing acknowledgement as permission to repeat a write. |
| May this run use a personal account?       | [Vault](../src/vault/personal-vault.ts)                                                         | Revalidate the binding. A computer, a transcript or an old receipt is not a live grant.                                                         |

On shutdown, stop admission and polling before draining work. Keep dependencies
alive for existing work, then close the vault. A late
[Slack recovery scan](../src/test/native-ingress.test.ts) must not install a
listener or restart polling after shutdown begins.

## Conversation lifetime

One office owns a main Pi conversation and one managed computer. Threads use the same files. Only a [verified DM thread](adr/0018-one-durable-storage-per-office.md) can fork at a registered, confirmed parent reply. Other chat threads start from their own chat. GitHub review threads stay in the pull request session. [Office events](adr/0060-office-events-in-the-originating-session.md) queue as system notices alongside human turns in the session that created them. They share its history and reply destination, not the last sender’s permissions. A change of authorized mounts may require a replacement once the computer is free. Background job sandboxes are disposable, not additional user computers.

`ChatHistorySync` only selects eligible messages, deduplicates, respects pre-existing reset markers and excludes the triggering message and later queued events. Pi Durable owns compaction. This replaces the age and message-count window in ADR 0035 without changing platform history acquisition limits.

## Isolation boundaries

Mikan keeps the data, the caller and the destination distinct. See [Office authorization](office-policy.md) for what each surface grants. In particular, a channel-to-DM handoff starts only on the requester's confirmation. Sharing a verified PR back is a second choice tied to the original request, not the most recent repository.

The Office computer persists across turns. Native package managers run there. [Package reads](adr/0059-native-package-reads.md) use the linked personal account through a host relay; Mikan never copies its credentials into the guest.
