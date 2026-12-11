---
status: accepted
---

# Credentials follow the sender

A run's credentials are the sender's own, or none. There are no shared credentials. The sender's own credentials come only from their own `/login` in a direct message and apply only to a run that their own message started. The same rule holds for every service, through one table of key families, and for every key, including ad-hoc ones. Conversation vaults and shared profiles no longer supply credentials; team-wide integrations go through MCP servers or OpenConnector. This amends [ADR 0013](0013-vault-scoped-to-development-keys.md): personal `/login` is kept for every service. It supersedes the GitHub-only version of this ADR.

## Context

The Vault had one vault per conversation office. `sandbox.defaultSharedVault` copied one machine identity into every new office: GitHub, Google Cloud, Google Workspace, and Sentry credentials, which reached 93 live conversation vaults in production. Every member of every channel therefore acted as one account. Personal `/login` wrote into the person's DM vault and never applied in channels. A credential stored in a channel's vault acted for everyone in that channel.

The owner asked for one rule for every service and every key, and then for personal credentials only: a shared machine identity cannot say who acted, and every member of a channel acted through it. A GitHub-only version of this rule left Google, Sentry, the API-key services, and ad-hoc keys with a different behavior, and every exception fragments mikan further.

Production evidence (30 days to 2026-12-11):

- The shared account issued about 290 GitHub writes from mikan sandboxes, 70% of them in channels.
- No personal login was active outside legacy directories.
- The live conversation vaults held, besides the shared copy, four ad-hoc keys in three conversations.

## Decision

1. **One table of key families** (`CREDENTIAL_FAMILIES`, `src/vault/credentials.ts`) owns every credential fact.
   - Each family lists its values. A value is one secret written to all of its alias keys (`GH_TOKEN`, `GITHUB_TOKEN`, `GITHUB_OAUTH_ACCESS_TOKEN`), optionally with its OAuth role (access or refresh token).
   - A family also lists its files with the env keys that point to them, its OAuth service, and the static env a run gets with it (the Git credential helper for GitHub).
   - Entries: GitHub, Google Workspace CLI, Google Cloud SDK, Sentry, OpenAI, Anthropic, Gemini, OpenRouter, Vercel, and Cloudflare.
   - Any other key forms its own one-key family under its exact name. A new key spelled like a family id in any case (`github`) is refused, so a name never means two families.
   - The login portal, the OAuth callback, the selector, and the sandbox read the table. The login presets and the OAuth services keep only UI text and protocol facts (endpoints, scopes, the shape of a Google `authorized_user` file). A test holds every preset field and OAuth output to its family.
2. **A run's credentials are the sender's own, or none** (`selectRunCredentials`). A run gets a family from the sender's DM vault when the run was started by the sender's own message and that vault holds a login of the family that verifies for that sender. Otherwise it gets nothing of that family, and the prompt tells the agent to answer "DM me `/login <service>`".
   - There is no shared, default, or deployment-wide credential: no `sandbox.defaultSharedVault`, no `vaults/shared/` profile, no shared base in the selection. A conversation's own vault supplies nothing.
   - Integrations the whole team uses go through MCP servers or OpenConnector ([ADR 0013](0013-vault-scoped-to-development-keys.md)), never through vault keys.
   - The selection returns each selected family's id and label. Labels are display text for the prompt.

3. **Personal credentials come only from `/login` in the person's own DM.** It is the only writer of vault data:
   - API-key entries, typed or from a preset, are grouped by family;
   - OAuth sign-ins store into their family;
   - every family written gets a login marker `MIKAN_LOGIN_<FAMILY>=<owner>#<mac>`.

   - A login replaces the whole family: keys, aliases, and files the login did not supply are removed, and the marker signs exactly what this login wrote. Old, copied, or seeded members never become personal through a later partial login.
   - The MAC is an HMAC-SHA256 over the owner, the vault key, the family, its env values, and its file contents. Its key is derived with HKDF from the bot token of the owner's platform (`SLACK_BOT_TOKEN`, `TELEGRAM_BOT_TOKEN`, `DISCORD_BOT_TOKEN`). That token lives only in the daemon environment, so no secret or file is added.
   - A copied, moved, or edited credential no longer verifies.
   - If the MAC cannot be computed, nothing is written and the existing login stays.
   - Rotating one platform's bot token ends that platform's personal logins. It does not revoke grants at the providers and does not delete stored material.

   Removed paths:
   - shared profiles and `sandbox.defaultSharedVault`, with the shared-profile commands (`/login shared …`, `/login copy`), the copy of the shared profile into new conversations, and the host-only guard for it;
   - admin-portal setup links;
   - custom OAuth services (`OAUTH_SERVICES_JSON`).

   A leftover `sandbox.defaultSharedVault` setting is reported as unused at startup.

4. **A run with the sender's credentials runs in that sender's own container.**
   - It runs in a container for the conversation and that sender (`<office>-<hash of sender>`), with the same workspace mounts. That container alone mounts `<state>/run-credentials/<container>/` read-only at `/run/mikan/credentials`. Files go under `<container>/<run>/` and are removed when the run ends; cleanup is registered before the first file is written, so a failed staging leaves nothing. At startup mikan removes every run directory and keeps the container roots, which are bind sources.
   - Every other run, and every background job, runs in the conversation's container (`<office>`) without credentials and without a credential mount. No process of another person, whether a sibling thread, a lingering process, or a job, shares the sender's process table or credential mount.
   - **Background jobs, schedules, events, buttons, and links get no credentials.** A job started by a personal run still runs in the conversation's container without them, so work that must act as the person belongs in a foreground run.
   - A job is stopped by writing `<job dir>/stop` in the shared workspace; mikan then signals its process group in the conversation's container, and retries a signal that fails until the job exits. A PID from the job is meaningless in a personal container.
   - Containers carry the label `mikan.credentials=sender-only`. At startup mikan removes every managed container without it: one created before 2.0.0 may still hold shared credentials in its processes' environment, its home directory, or cached CLI state. This happens before mikan accepts messages or restores jobs, and fails closed. The mandatory steps are listing the managed containers (`ps`), inspecting each (`inspect`), removing each pre-2.0 one (`rm`), and confirming with `ps` that it is gone; if any of them fails, mikan retries with backoff (five attempts, 15 seconds of waiting plus the time the commands take) and then exits non-zero for the supervisor to restart it. Each failed attempt is logged as `Sandbox reconcile failed, retrying`, and the final error starts with `Sandbox engine: could not confirm`. Two cleanup steps are best effort and do not block startup, because the confirmed disappearance decides: the `kill` before `rm`, whose failure is ignored without a log line, and the removal of the container's network, whose failure is logged as `Failed to remove network`. Each of these engine calls is bounded at 30 seconds: a command that outlives it gets SIGTERM, then SIGKILL two seconds later, and the attempt fails once the command has exited. If its exit still cannot be observed two seconds after SIGKILL, the attempt fails with `did not exit after SIGKILL`. That error bounds the wait; it does not prove the command is gone, so an operator who sees it checks the host for a leftover engine process. Afterwards, every unfinished background job whose container is not in the verified inventory of surviving containers is reported as ended, with its recorded exit status when it had already exited. Deriving this from the inventory, not from a list of removals, finishes the bookkeeping on the next start when an earlier start was interrupted after removing a container. This needs no runbook step and cannot touch a 2.0 container.
   - Vault files are no longer mounted. Sentry uses its env keys. The office desktop and the sandbox limits tool act on the conversation's container.
5. **Personal authority** (`SenderAuthority`). Only a live, user-attributed platform message without app, bot, or subtype fields carries `own_message`. That is the envelope rule; it does not prove that the person typed the text, and a delegated or compromised platform identity is outside the guarantee. Everything else gets no credentials, and resumed runs carry the authority recorded with their cause:
   - buttons and slash commands;
   - session links;
   - schedules and job notices;
   - history answers;
   - app posts;
   - runs triggered from GitHub, whose senders have no DM with the bot.
6. **`/login forget <service or KEY>`** removes that family's keys, files, and marker from the sender's own vault. Table families are named by id (`github`), and one-key families by their exact key name or by `env:<KEY>`, which also reaches an older key spelled like a family id.
7. **The prompt** lists the sender's linked services, tells the agent to ask the sender to DM `/login <service>` for a missing one, and forbids copying credentials into files.

## Considered Options

| Option                                                                           | Why not                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub follows the sender; everything else stays per conversation                | Two rules. The owner requires every service to behave the same.                                                                                                                                                                                                |
| A person-scoped namespace in the Vault                                           | A second store. The DM office vault already is the person's.                                                                                                                                                                                                   |
| Keep conversation vaults as a source and gate them per key                       | Channel credentials act for everyone in the channel; per-key gates are special cases.                                                                                                                                                                          |
| Mount personal credential files at container creation                            | Mounts are fixed per container, while the sender changes per run. A per-run directory under one constant mount follows the sender without recreating the container.                                                                                            |
| One container per conversation with a per-container lease by credential identity | It serializes runs, but cannot exclude a process left behind by another person's earlier run or a background job, which can read `/proc/<pid>/environ` and the credential mount of a later personal run. Killing such processes would end other people's jobs. |
| Keep a least-privilege shared profile as the base for every run                  | A shared machine identity says nothing about who acted, and it acts for every member and every background job. Team integrations belong in MCP or OpenConnector, which own their tokens.                                                                       |
| A dedicated MAC secret or key file                                               | A new secret to manage. The platform bot token already exists exactly where logins happen.                                                                                                                                                                     |
| Derive the MAC key from each OAuth client secret                                 | API-key services have no client secret, so it cannot be one rule.                                                                                                                                                                                              |

## Consequences

- One rule for every service and key: the sender's own login, or nothing. A new service is one table entry.
- Breaking, by design (2.0.0):
  - Shared profiles and `sandbox.defaultSharedVault` stop supplying credentials. Runs without the sender's own login, background jobs, schedules, events, buttons, links, and GitHub-triggered runs have none; work that used the shared account needs the person's own `/login` or an MCP/OpenConnector integration.
  - Credentials in conversation vaults stop reaching runs; people link again with `/login` in a DM.
  - Vault file mounts (`.ssh`, `.kube`, `.config/gh`, arbitrary files) and `OAUTH_SERVICES_JSON` are gone.
  - Rotating a platform's bot token ends the personal logins on that platform.
- After deployment the operator removes the credentials from `vaults/shared/` and the old conversation vaults (after a backup), so mikan no longer holds the shared account's tokens, and then revokes them at the source. Revocation also ends any copy the agent wrote into workspace files before 2.0.0, which the container removal cannot reach.
- A Slack run in a channel makes one API call (`conversations.open` with `prevent_creation`) the first time each sender is seen in a process. On Discord the sender's DM must be one the bot has seen since it started.
- Each person who uses their own credentials in a conversation adds one container and one cold start. Installed packages and files outside the workspace are per container. Each personal container has its own CPU, memory, and PID limits; there is no total per conversation. Idle personal containers are stopped, not removed.
- Trust boundary, accepted by the owner: the per-sender container separates processes, not people's work. It keeps other people's processes, including jobs and leftovers, from reading a person's credentials. It does not protect against what the person's run executes:
  - The workspace (`/workspace/<office>`), its skills, and its knowledge are shared between the containers. A script, build file, or skill another member wrote can run inside the person's container with that person's credentials when the agent runs or follows it. Using your own credentials in a shared conversation therefore trusts every member who can write there. In the person's DM only that person writes the workspace.
  - Credentials the agent writes into workspace files are readable to everyone in the conversation.
  - Both are mitigated by the prompt rule against copying credentials, by narrow grants, and by `/login forget` plus revoking the grant at the source.

## Removal condition

Checked on 2027-03-31 from production vaults and logs: if fewer than 3 people have a personal login that verifies, remove sandbox credentials and move every service to MCP or OpenConnector. Keep the prompt's credential-handling line.
