# mikan architecture

mikan connects chat platforms to pi-durable, an OCI sandbox, and optional
OpenConnector tools. [`src/main.ts`](../src/main.ts) wires the daemon together.

## Blocks

- [`src/adapters`](../src/adapters) receives chat events and sends replies.
- [`src/runtime`](../src/runtime) admits work and manages turns, jobs, schedules,
  and pending delivery.
- [`src/office`](../src/office) resolves the workspace and what the run can mount.
- [`src/harness`](../src/harness) runs the model and tools through pi-durable.
- [`src/sandbox`](../src/sandbox) provisions the OCI computer for shell and file work.
- [`src/vault`](../src/vault) manages personal connections on the host.

## Data flow

1. A platform event arrives with its conversation and sender. The runtime
   verifies the route and selects the office before starting work.
2. The office supplies files, settings, and session state. The harness runs the
   turn, using the sandbox for commands and the host for credentialed calls.
3. The runtime sends output back to the original conversation or thread. Jobs
   and schedules resume from stored work rather than from the latest sender.

## Where a tool belongs

A message is not proof that a tool is allowed. The host builds the [turn submission](../src/harness/types.ts) separately. It carries platform handles and either admitted tools or a private work fence. The runner binds those tools for one turn; cancellation or retirement ends their use. Message fields cannot add tools.

- **Live channel:** add a function to `liveTeamTools` in [main](../src/main.ts). It receives an admitted Slack channel turn and returns zero, one or several registrations. It owns its provider policy. Keep the per-call checks in [guardedTeamCall](../src/runtime/team-guard.ts) when using a team account. The [fixture-only Jira read](../src/test/team-tools.test.ts) demonstrates the extension point, not a shipped provider.
- **Schedule:** [registered notices](../src/runtime/registered-notice.ts) supply only tools approved for that schedule. They do not inherit live channel tools. Public jobs have separate eligibility.
- **DM:** the verified receipt supplies a task fence. Owner tools and MCP leases remain tied to that work, never to a shared tool list.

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
alive for existing work, then close private installs and the vault. A late
[Slack recovery scan](../src/test/native-ingress.test.ts) must not install a
listener or restart polling after shutdown begins.

## Conversation lifetime

One office owns a main Pi conversation and one managed computer. A thread uses the same workspace and branches context at a registered, confirmed reply. An unverified root only imports the thread’s own chat. Each run of a recurring reminder is such a side conversation, started empty and answered in the main conversation ([ADR 0051](adr/0051-scheduled-run-sessions.md)). This is a context boundary, not filesystem isolation. A change of authorized mounts may require a replacement once the computer is free. Background job sandboxes are disposable, not additional user computers.

`ChatHistorySync` only selects eligible messages, deduplicates, respects pre-existing reset markers and excludes the triggering message and later queued events. Pi Durable owns compaction. This replaces the age and message-count window in ADR 0035 without changing platform history acquisition limits.

## Isolation boundaries

- A verified one-to-one DM has its own office. Channels are shared offices and
  cannot borrow personal connections. Work originating in a DM stays bound to
  its verified owner, including jobs and schedules.
- Office files, mounts, and container networks are isolated from other offices.
  The host selects the mounts; guest files cannot grant host access.
- Linked account credentials stay on the host, outside the sandbox, model
  context, logs, and chat. Host-side tool calls and GitHub egress use the
  admitted owner's connection, not a shared fallback. An explicitly approved
  internal Slack channel can use [three fixed GitHub App reads](adr/0045-team-github-app.md)
  through OC, never the personal credential or a general-purpose proxy. A channel
  bound to its own Metabase API key can use [nine fixed Metabase read tools](adr/0053-team-metabase-reads.md),
  also from a recurring schedule an operator approved by file and content hash.
- Boundary tests in [`src/test`](../src/test) check workspace visibility, owner
  admission, credential isolation, and delivery to the original route.
