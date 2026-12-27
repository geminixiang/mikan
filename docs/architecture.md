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
