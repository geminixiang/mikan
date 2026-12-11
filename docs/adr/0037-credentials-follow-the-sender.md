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

1. **One table of key families** (`CREDENTIAL_FAMILIES`, `src/vault/credentials.ts`).
   - Each family lists the env keys it owns and, for file credentials, the file and the env keys that point to it.
   - Entries: GitHub, Google Workspace CLI, Google Cloud SDK, Sentry, OpenAI, Anthropic, Gemini, OpenRouter, Vercel, and Cloudflare.
   - Any other key forms its own one-key family.
   - No code path names a service. The OAuth flows find their family by `oauthServiceId`; everything else uses the family.
2. **A run's credentials** (`selectRunCredentials`). Each family present in the shared profile or in the sender's vault gets exactly one source:
   - the sender's own credentials, when the run was started by the sender's own message and the sender's DM vault holds a login of that family that verifies for that sender;
   - otherwise the shared profile's entry;
   - otherwise nothing.

   The conversation's own vault supplies nothing.

3. **Personal credentials come only from `/login` in the person's own DM.** It is the only writer of vault data:
   - API-key entries, typed or from a preset, are grouped by family;
   - OAuth sign-ins store into their family;
   - every family written gets a login marker `MIKAN_LOGIN_<FAMILY>=<owner>#<mac>`.

   The MAC is an HMAC-SHA256 over the owner, the vault key, the family, its env values, and its file contents. Its key is derived with HKDF from the platform bot token (`SLACK_BOT_TOKEN`, `TELEGRAM_BOT_TOKEN`, `DISCORD_BOT_TOKEN`). That token lives only in the daemon environment, so no secret or file is added. A copied, moved, or edited credential no longer verifies.

   Removed paths:
   - shared-profile commands (`/login shared …`, `/login copy`);
   - admin-portal setup links;
   - custom OAuth services (`OAUTH_SERVICES_JSON`);
   - the copy of the shared profile into new conversations.

   mikan never writes `vaults/shared/`.

4. **Credential files exist only during the run.**
   - The host writes each selected file under `<state>/run-credentials/<office>/<run>/` and points its env keys there.
   - That directory is mounted read-only at `/run/mikan/credentials`, one mount per office, so the container does not change between runs.
   - The run's directory is removed when the run ends, and the whole tree is removed at startup.
   - Vault files are no longer mounted. Sentry uses its env keys instead of `.sentryclirc`.
5. **Personal authority** (`SenderAuthority`). Only a live, user-attributed platform message without app, bot, or subtype fields carries `own_message`. That is the envelope rule; it does not prove that the person typed the text, and a delegated or compromised platform identity is outside the guarantee. Everything else gets only shared credentials, and resumed runs carry the authority recorded with their cause:
   - buttons and slash commands;
   - session links;
   - schedules and job notices;
   - history answers;
   - app posts.
6. **`/login forget <service or KEY>`** removes that family's keys, files, and marker from the sender's own vault.
7. **The prompt** lists which services use the sender's own accounts and which use the shared ones. For a run started by the sender's own message, it says how to link an account. It forbids copying credentials into files.

## Considered Options

| Option                                                            | Why not                                                                                                                                                             |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub follows the sender; everything else stays per conversation | Two rules. The owner requires every service to behave the same.                                                                                                     |
| A person-scoped namespace in the Vault                            | A second store. The DM office vault already is the person's.                                                                                                        |
| Keep conversation vaults as a source and gate them per key        | Channel credentials act for everyone in the channel; per-key gates are special cases.                                                                               |
| Mount personal credential files at container creation             | Mounts are fixed per container, while the sender changes per run. A per-run directory under one constant mount follows the sender without recreating the container. |
| A dedicated MAC secret or key file                                | A new secret to manage. The platform bot token already exists exactly where logins happen.                                                                          |
| Derive the MAC key from each OAuth client secret                  | API-key services have no client secret, so it cannot be one rule.                                                                                                   |

## Consequences

- One rule for every service and key. A new service is one table entry.
- Breaking, by design:
  - Credentials in conversation vaults stop reaching runs; people link again with `/login` in a DM.
  - Shared credentials move to the `defaultSharedVault` profile on the host; operators should make them least-privilege.
  - Vault file mounts (`.ssh`, `.kube`, `.config/gh`, arbitrary files) and `OAUTH_SERVICES_JSON` are gone.
  - Rotating the platform bot token ends every personal login.
- A Slack run in a channel makes one API call (`conversations.open` with `prevent_creation`) the first time each sender is seen in a process. On Discord the sender's DM must be one the bot has seen since it started.
- Residual risk:
  - A conversation's sandbox is shared by everyone who talks there. During a person's run, their credentials are in that run's environment and its run directory. If the agent copies them into a file, a later run by another member can read it.
  - Mitigation: env and per-run files only, removed at run end; a prompt rule against copying; `/login forget` plus revoking the grant at the source.
  - A background job started in a person's run keeps their environment.

## Removal condition

Checked on 2027-03-31 from production vaults and logs: if fewer than 3 people have a personal login that verifies, remove the sender overlay and keep the shared profile as the only source. Keep the prompt's credential-handling line.
