---
status: accepted
---

# Credentials follow the sender

A run's credentials are the deployment's shared profile, overlaid by the sender's own credentials. The shared profile (`sandbox.defaultSharedVault`) is least-privilege, read-only, and managed on the host. The sender's own credentials come only from their own `/login` in a direct message and apply only to a run that their own message started. The same rule holds for every service, through one table of key families, and for every key, including ad-hoc ones. Conversation vaults no longer supply credentials. This amends [ADR 0013](0013-vault-scoped-to-development-keys.md): personal `/login` is kept for every service. It supersedes the GitHub-only version of this ADR.

## Context

The Vault had one vault per conversation office. `sandbox.defaultSharedVault` copied one machine identity into every new office: GitHub, Google Cloud, Google Workspace, and Sentry credentials, which reached 93 live conversation vaults in production. Every member of every channel therefore acted as one account. Personal `/login` wrote into the person's DM vault and never applied in channels. A credential stored in a channel's vault acted for everyone in that channel.

The owner asked for one rule for every service and every key: shared on the host, or personal in a DM. A GitHub-only version of this rule left Google, Sentry, the API-key services, and ad-hoc keys with a different behavior, and every exception fragments mikan further.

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
2. **A run's credentials** (`selectRunCredentials`). Each family present in the shared profile or in the sender's vault gets exactly one source:
   - the sender's own credentials, when the run was started by the sender's own message and the sender's DM vault holds a login of that family that verifies for that sender;
   - otherwise the shared profile's entry;
   - otherwise nothing.

   The conversation's own vault supplies nothing.

   The selection returns, per family, its id, its label, and its source, plus one `personal` flag that is true when any family came from the sender. Container choice reads only that flag. Labels are display text for the prompt and never decide where credentials go.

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
   - shared-profile commands (`/login shared …`, `/login copy`);
   - admin-portal setup links;
   - custom OAuth services (`OAUTH_SERVICES_JSON`);
   - the copy of the shared profile into new conversations.

   mikan never writes `vaults/shared/`.

4. **A run that uses anyone's own credentials runs in that person's own container.**
   - Shared-only runs, and every background job, run in the conversation's container (`<office>`).
   - A run with personal credentials runs in a container for the conversation and that sender (`<office>-<hash of sender>`), with the same workspace mounts.
   - No process of another person, whether a sibling thread, a shared-only run, a lingering process, or a job, shares that container's process table or its credential mount. So neither the run's environment nor its files are visible to them, during the run or after it.
   - Each container mounts only its own `<state>/run-credentials/<container>/` read-only at `/run/mikan/credentials`. Personal files go under `<container>/<run>/`. They are removed when the run ends, and cleanup is registered before the first file is written, so a failed staging leaves nothing.
   - Shared files go under `<office>/shared/`, which is rewritten as a whole each time it is staged: a file the profile no longer has is removed, and a failed staging removes the directory.
   - At startup mikan removes every personal run directory and keeps the container roots and shared files, so a running container's bind source and a surviving job's files stay in place. Vault files are no longer mounted. Sentry uses its env keys.
   - **Background jobs run with the shared credentials only**, in the conversation's container, even when a personal run starts them. Their environment and files are read from the shared profile when the job starts, not inherited from the run. Writes that need the person's own account belong in a foreground run.
   - A job is stopped by writing `<job dir>/stop` in the shared workspace; mikan then signals its process group in the conversation's container. A PID from the job is meaningless in a personal container.
   - The office desktop and the sandbox limits tool act on the conversation's container.
5. **Personal authority** (`SenderAuthority`). Only a live, user-attributed platform message without app, bot, or subtype fields carries `own_message`. That is the envelope rule; it does not prove that the person typed the text, and a delegated or compromised platform identity is outside the guarantee. Everything else gets only shared credentials, and resumed runs carry the authority recorded with their cause:
   - buttons and slash commands;
   - session links;
   - schedules and job notices;
   - history answers;
   - app posts.
6. **`/login forget <service or KEY>`** removes that family's keys, files, and marker from the sender's own vault. Table families are named by id (`github`), and one-key families by their exact key name or by `env:<KEY>`, which also reaches an older key spelled like a family id.
7. **The prompt** lists which services use the sender's own accounts and which use the shared ones. For a run started by the sender's own message, it says how to link an account. It forbids copying credentials into files.

## Considered Options

| Option                                                                           | Why not                                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub follows the sender; everything else stays per conversation                | Two rules. The owner requires every service to behave the same.                                                                                                                                                                                                |
| A person-scoped namespace in the Vault                                           | A second store. The DM office vault already is the person's.                                                                                                                                                                                                   |
| Keep conversation vaults as a source and gate them per key                       | Channel credentials act for everyone in the channel; per-key gates are special cases.                                                                                                                                                                          |
| Mount personal credential files at container creation                            | Mounts are fixed per container, while the sender changes per run. A per-run directory under one constant mount follows the sender without recreating the container.                                                                                            |
| One container per conversation with a per-container lease by credential identity | It serializes runs, but cannot exclude a process left behind by another person's earlier run or a background job, which can read `/proc/<pid>/environ` and the credential mount of a later personal run. Killing such processes would end other people's jobs. |
| A dedicated MAC secret or key file                                               | A new secret to manage. The platform bot token already exists exactly where logins happen.                                                                                                                                                                     |
| Derive the MAC key from each OAuth client secret                                 | API-key services have no client secret, so it cannot be one rule.                                                                                                                                                                                              |

## Consequences

- One rule for every service and key. A new service is one table entry.
- Breaking, by design:
  - Credentials in conversation vaults stop reaching runs; people link again with `/login` in a DM.
  - Shared credentials move to the `defaultSharedVault` profile on the host; operators should make them least-privilege.
  - Vault file mounts (`.ssh`, `.kube`, `.config/gh`, arbitrary files) and `OAUTH_SERVICES_JSON` are gone.
  - Rotating a platform's bot token ends the personal logins on that platform.
- A Slack run in a channel makes one API call (`conversations.open` with `prevent_creation`) the first time each sender is seen in a process. On Discord the sender's DM must be one the bot has seen since it started.
- Each person who uses their own credentials in a conversation adds one container (idle-stopped like the others) and one cold start. Installed packages and files outside the workspace are per container.
- Each personal container has its own CPU, memory, and PID limits; there is no total per conversation. Idle personal containers are stopped, not removed.
- Trust boundary: the per-sender container separates processes, not people's work. It keeps other people's processes, including jobs and leftovers, from reading a person's credentials. It does not protect against what the person's run executes:
  - The workspace (`/workspace/<office>`), its skills, and its knowledge are shared between the containers. A script, build file, or skill another member wrote can run inside the person's container with that person's credentials when the agent runs or follows it. Using your own credentials in a shared conversation therefore trusts every member who can write there. In the person's DM only that person writes the workspace.
  - Credentials the agent writes into workspace files are readable to everyone in the conversation.
  - Both are mitigated by the prompt rule against copying credentials, by least-privilege grants, and by `/login forget` plus revoking the grant at the source.

## Removal condition

Checked on 2027-03-31 from production vaults and logs: if fewer than 3 people have a personal login that verifies, remove the sender overlay and keep the shared profile as the only source. Keep the prompt's credential-handling line.
