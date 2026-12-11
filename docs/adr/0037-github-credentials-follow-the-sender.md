---
status: accepted
---

# GitHub credentials follow the sender

In a run started by a person's own chat message, sandbox `gh` and `git` act as that person's own GitHub account if they linked one through mikan's GitHub OAuth `/login`. Every other run gets only the deployment's designated shared GitHub token (the `sandbox.defaultSharedVault` profile), which the deployment makes read-only, or no GitHub token. A GitHub key stored in a conversation's vault is never forwarded on its own. A personal login stays in the one Vault store: the person's direct-message office vault is their vault. This amends [ADR 0013](0013-vault-scoped-to-development-keys.md): personal GitHub `/login` is kept, not transitional.

## Context

The Vault has one vault per conversation office. `sandbox.defaultSharedVault` copies one machine identity into every new office, so every member of every channel used the same GitHub account. The owner asked that this shared account become read-only and that everyone write to GitHub as themselves.

Production evidence (30 days to 2026-12-11):

- The shared account issued about 290 GitHub writes from mikan sandboxes. 70% happened in channels and 30% in direct messages. Most were pull request reviews and review threads, then comments, issues, branch pushes, and pull requests.
- No personal GitHub login was active. `/login` stores into the direct-message office vault, so even a person who linked GitHub got the shared account in every channel.
- A personal token stored in a channel's vault acts for every member of that channel.

Two facts make per-sender credentials possible:

- `resolveForRun` already received the sender's user ID on every run.
- Messages that arrive during a run are queued, not steered into it, so every run has exactly one sender.

## Decision

1. **The person's vault is their DM office vault.** GitHub OAuth through `/login` in a direct message stores into that office's vault, as before. It replaces the whole GitHub key family there in one write and adds `GITHUB_LOGIN=<platform>/<user>#<mac>`.
   - The MAC is an HMAC-SHA256 over the owner, the vault key, and the OAuth access token. Its key is derived with HKDF and its own label from the GitHub OAuth app's client secret (`GITHUB_OAUTH_CLIENT_SECRET`). That secret lives only in the daemon environment and never enters a vault or a sandbox. No new secret or file is added.
   - That sign-in is the only writer of GitHub keys into any vault but the host-managed default profile. The login portal refuses `GH_TOKEN`, `GITHUB_TOKEN`, the OAuth keys, and `GITHUB_LOGIN` as typed input, and refuses GitHub sign-in for any vault but the requester's own DM (admin links, shared profiles). `/login copy` and the copy of the default profile into a new conversation leave GitHub keys behind. Stored data matches what runs use; keys written before this change are still stripped at run time.
   - A copied, edited, or moved token or owner no longer verifies.
   - Rotating the client secret ends every login. Without a GitHub OAuth app there are no personal logins.
2. **The runtime finds the sender's DM without creating one.**
   - Slack: `conversations.open` with `prevent_creation: true`; only found IDs are cached.
   - Telegram: the private chat ID is the user ID.
   - Discord: the DM channel the client already knows. After a restart that is only a DM the bot has seen since.
   - GitHub: has no DMs.

   There is no index: the office registry records no users. A sender without a known DM has no sender vault.

3. **One rule picks a run's personal-credential keys** (`credentialEnvForRun` in `src/vault/personal-credentials.ts`). It is service-agnostic. Each service is one entry in `PERSONAL_CREDENTIALS`, which lists:
   - its key family;
   - the key the login binds;
   - its marker key;
   - the keys a run receives;
   - its OAuth service and secret.

   GitHub is the only entry. Giving another service, such as Google Cloud or Sentry, the same rule means adding an entry, not new plumbing. For GitHub the rule is:
   - Every GitHub alias of the conversation vault is removed: `GH_TOKEN`, `GITHUB_TOKEN`, `GITHUB_OAUTH_ACCESS_TOKEN`, `GITHUB_OAUTH_REFRESH_TOKEN`, and `GITHUB_LOGIN`.
   - If the sender's DM vault holds a login whose MAC verifies for that sender and that vault, the run gets `GH_TOKEN` and `GITHUB_TOKEN` set to that token. This applies even when the conversation has no vault of its own.
   - Otherwise the run gets the shared profile's token as `GH_TOKEN` and `GITHUB_TOKEN`, or no GitHub key. Open-trigger conversations get no shared token, as before.
   - No other key from the DM vault, and no DM file mount, is used.

4. **Only the person's own message carries their token (an allow-list).** One value, `SenderAuthority`, travels from adapter to credential selection as `authority` on the event, the message, the stored run cause, and the command context.
   - `own_message`: a live message attributed to a user with no app, bot, or subtype fields. On Slack, a live event with a `user` and no `bot_id`, `app_id`, `bot_profile`, or `subtype`; on Discord, a message from a non-bot author; on Telegram, a message or command from a non-bot user.
   - `platform_action`: buttons, slash commands, interactions, and suggested-reply taps.
   - Absent: everything else, including Slack messages carrying app or bot fields, messages answered from history after a restart, session-view follow-ups (bearer links, possibly posted in a shared conversation or derived from an event), scheduled events, job notices, and GitHub adapter events.
   - This is a rule about the event envelope. It does not prove that the person typed the text. A delegated platform identity (for example a user token given to a tool that posts as plain user messages) or a compromised one is outside this guarantee: mikan acts for whoever the platform attributes the message to.
   - Only `own_message` looks up the sender's DM and so can select a personal token. A run resumed after a Slack restart takes the authority recorded with its cause; a cause without one has none.
   - `/login` and `/admin` refuse events without an authority, so a session link cannot change its issuer's login.

5. **The agent is told which identity it has.** The system prompt states it for each run:
   - the sender's linked account;
   - the deployment's shared token, which may be read-only;
   - no token; or
   - a run not started by the sender's own message.

   For a run started by the sender's own message, the prompt also says how they link their own account: `/login` in a direct message. It says that GitHub tokens arrive only as run environment, that other credentials may be mounted as files, and that no credential may be copied into a file.

6. **`/login forget github`** removes the sender's whole GitHub key family from their DM vault in one write. It does nothing to a vault that holds no verified login of theirs.
7. **The fallback profile belongs to the operator.**
   - Every fallback reads the `defaultSharedVault` profile live.
   - Writing or deleting that profile is refused on every path except the host: `FileVaultManager`, `/login shared`, setup links (including links issued before it became the default), and the admin portal.
   - mikan has no authenticated operator role in chat, since `/admin` is open to any member. The operator therefore changes the profile, or which profile is the default, on the host: files and `settings.json`.
   - Other named profiles stay editable as before.
   - Profile names are compared case-insensitively after `normalizeSharedVaultName`, because hosts such as APFS treat `Team` and `team` as one directory.
   - When the settings are missing or cannot be read, every shared profile is read-only.

## Considered Options

| Option                                                                           | Why not                                                                                                                                                                                  |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A new person-scoped namespace in the Vault (`people/<platform>-<user>`)          | A second store for credentials next to the office vaults. The owner requires the Vault to stay the single place. The DM office vault already is the person's.                            |
| Personal tokens in channel vaults                                                | Every member of the channel acts as the token's owner, which breaks the Vault identity rule.                                                                                             |
| OpenConnector per-user GitHub connections                                        | OpenConnector's runtime token is per office, not per sender. Its tools also do not cover sandbox `git push` or `gh`, which need a raw token.                                             |
| Keep the shared account and rely on GitHub roles                                 | GitHub's Read role still allows issues, comments, and reviews, so a role change alone does not make the account read-only, and writes stay unattributed.                                 |
| An unkeyed fingerprint of the token as the marker                                | Anyone who can write vault contents can recompute it for any owner. The marker must be authenticated with a key outside the vault.                                                       |
| A new dedicated secret or key file for the MAC                                   | A new storage location for a secret. The GitHub OAuth client secret already exists exactly where OAuth logins do.                                                                        |
| Fall back to the conversation's own GitHub keys when there is no verified sender | This fails open: legacy personal logins, partial profile copies, and tokens an admin stored in a channel would reach other senders and unattended runs.                                  |
| Exclude non-human triggers by run ID (a deny-list)                               | Buttons, slash commands, and session links reuse ordinary message types and IDs, so a deny-list missed them. An origin stamped only at message ingress fails closed for any new trigger. |
| Let `/admin` or `/login shared` maintain the default profile                     | Any member can open both, so one person could replace the identity every other fallback run uses.                                                                                        |
| Open a Discord DM (`createDM`) when none is cached                               | It creates a channel as a side effect of reading. Failing closed until the person messages the bot again is enough.                                                                      |

## Consequences

- A person who links GitHub once in a DM writes to GitHub as themselves when they ask mikan with their own message in a DM, channel, or thread, provided mikan can find their DM with the bot. On Discord, after a restart, that means a DM the bot has seen since; until the person messages the bot in DM again, their channel runs get the shared token. Buttons, slash commands, and session links never use the login.
- Everyone else gets the shared token or none.
- Breaking, by design (fail closed):
  - GitHub keys already stored in a conversation vault (admin links, `/login copy`, pasted tokens, or a GitHub login made before this change) no longer reach `gh` or `git`, and those paths now refuse or skip GitHub keys.
  - People must link again with GitHub OAuth `/login`.
  - A deployment that relied on per-conversation GitHub tokens must move that token into the `defaultSharedVault` profile.
  - A deployment without `defaultSharedVault` has no GitHub token for unlinked senders.
  - The default shared profile can no longer be created, updated, or deleted from chat or the portals.
  - Agent runs started from a session link or a button no longer get a personal token.
- A run in a channel makes one Slack API call the first time each sender with a DM is seen in a process.
- Residual risk:
  - A channel's sandbox container and files are shared by everyone who talks there.
  - During a person's run, their token is in that run's process environment. If the agent writes it to a file (`gh auth login`, `.git-credentials`, a script), a later run by another member can read it.
  - Mitigation: GitHub tokens are injected only as run environment, and `git` authenticates through `gh auth git-credential` from that environment, so no file is needed. The system prompt forbids copying credentials into files. A leaked token is revoked by `/login forget github` plus revoking the OAuth grant on GitHub.
  - A background job started in a person's run keeps their environment until it exits.

## Removal condition

Checked on 2027-03-31 from production vaults and logs: if fewer than 3 people have a `GITHUB_LOGIN` marker that verifies, remove the sender lookup and the overlay. GitHub then uses only the shared profile's token. Keep the prompt's credential-handling line.
