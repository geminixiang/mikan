# Context

## Domain terms

- **Conversation intake**: The platform-message entry flow that decides whether an incoming chat message starts an agent run.
- **Magic word**: A highest-priority chat control phrase, such as `stop`, that bypasses trigger policy and queueing. Keep magic words rare, because they override normal intake.
- **Bare command**: A command phrase accepted without a leading slash. `stop` is a magic word, not a bare command.
- **Slash command**: A minimal chat control for essential, frequent actions. Slash commands are not a complete configuration surface and do not mirror every Admin capability.
- **Admin**: The complete operator-facing configuration surface. Detailed or infrequent settings belong here, not in slash commands.
- **Platform Adapter**: Slack, Discord, Telegram, or GitHub code that translates platform SDK events into mikan conversation events and provides platform-specific response operations.
- **Response source**: Platform-neutral assistant-authored content in standard Markdown/GFM. Converting it to the platform's native format is wholly the adapter's job; an adapter never steers the model toward platform-native markup.
- **Progressive renderer**: The Platform Adapter module that owns how an in-progress response becomes a visible platform message over time. Callers never learn which platform mechanism (native streaming or message edits) produced the display.
- **Session key**: The office's platform session reference for a direct message, shared channel, or thread: the conversation identity, optionally plus a scoped suffix. It is a platform value, not globally unique; runtime state is addressed by `OfficeAddress` plus session key.
- **Session suffix**: The opaque platform thread, reply-root, or message identity after the session-key separator. It scopes a session and is never a separate conversation identity.
- **Clean session**: A newly created session with no transient context from its predecessor. `/new` creates one; it does not summarize or preserve the previous session.
- **Memory anchor**: The compact, revisable orientation in a Conversation office's `MEMORY.md`, written by the agent during runs. It is evidence-backed context, not final truth: newer Conversation evidence or a Live source wins, and the agent updates the anchor.
- **Live source**: An external system whose mutable state is authoritative only when queried, such as an issue tracker, calendar, or deployment system. Memory may keep identifiers and how to query it; an answer about its current state needs a fresh read in the current run.
- **Scheduled event**: A host-only record, managed through the `event` tool or Admin, that triggers an autonomous agent run: immediate, one-shot, or periodic. It is an execution request, not a model or tool event produced during a run.
- **Background job**: A shell command the agent starts with `bash_background` that keeps running in the office's Sandbox runtime after the run that started it ends. It is a process, not an agent run, and not a Scheduled event.

## Execution surfaces

- **Sandbox runtime**: A persistent execution environment that holds a Workspace projection across turns: the agent's computer. _Avoid_: using the term for ephemeral factory capacity merely because that capacity is isolated.
- **Default office runtime**: The persistent, single-node Sandbox runtime assigned to one Conversation office. _Avoid_: treating a remote ephemeral worker as a default office.
- **OCI sandbox**: The `--sandbox=oci:<image>` backend for Default office runtimes: one managed container per Conversation office, on whichever engine is available.
- **Factory floor**: An elastic execution surface for repetitive, outsourced, or highly parallel work, where each job gets a temporary environment, returns an explicit result, and is discarded. Not implemented ([ADR 0004](docs/adr/0004-persistent-offices-and-ephemeral-factory-floors.md)). A Factory floor is not a Conversation office and never becomes the default persistent runtime.
- **Factory worker**: An agent run assigned to one Factory floor job. It receives only packaged inputs and capabilities and returns all durable results before teardown.
- **Task executor**: The ephemeral command surface behind a Factory floor: one task in, explicit output back, no persistent Workspace projection.

Default office runtimes are single-node by design: moving a live office between nodes needs workspace transport, routing, and migration semantics mikan does not promise. Elastic multi-node capacity belongs to the Factory floor.

## Workspace, isolation, and communication

- **Conversation office**: One conversation's personal working area and persistent data boundary, paired with an independent Sandbox runtime. _Avoid_: treating a conversation office as merely a directory.
- **Office visibility**: The one data-policy dimension of a Conversation office ([ADR 0008](docs/adr/0008-office-visibility-replaces-door-policy.md)): `public` or `private`, derived from the platform conversation type. It does not change execution or network isolation. _Avoid_: door policy, isolated/trusted/full, which named the retired five-way menu.
- **Public office**: An office every other office may read, and that may write the workspace-global memory and skills.
- **Private office**: An office visible only to itself. It reads public offices and the workspace-global knowledge, and writes only its own directory.
- **Conversation communication**: Host-mediated communication between Conversation offices. It passes messages or work results, not filesystem access or ownership of an execution environment.
- **Shared bulletin**: Organization-level information intentionally published for multiple conversations, independent of Conversation communication and Office visibility.
- **Workspace**: One mikan deployment's organizational agent world: its Conversation offices, shared information, and communication facilities. A Workspace is not necessarily one trust domain.
- **Workspace projection**: The explicit data view presented to a Sandbox runtime. No projection mounts the workspace root.
- **Office registry**: The host-only directory of Conversation offices. Office keys are not reversible to raw platform IDs, so the registry records each office's `(platform, conversationId)`.
- **Host workspace root**: The directory on the mikan host that stores workspace data.
- **Runtime workspace root**: The path at which a Workspace projection appears inside a Sandbox runtime. The model only ever sees runtime paths.
- **State dir**: mikan's host-only private storage for settings, credentials, and office records. It is never part of a Workspace projection.
- **Vault**: The host-only per-office store of development keys that R&D services need injected into the Sandbox runtime. It is not a general credential store; other external credentials go through OpenConnector ([ADR 0013](docs/adr/0013-vault-scoped-to-development-keys.md)).
- **Conversation integration identity**: A host-side service credential that identifies one Conversation office while using a shared external account. It distinguishes offices for audit and revocation; it does not by itself restrict which connections an office may use.
- **Open network**: Sandbox runtimes have unrestricted network connectivity by default. Authority comes from injected credentials and capabilities, not from network reachability.
