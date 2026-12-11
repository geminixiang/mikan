---
status: accepted
---

# GitHub credentials follow the sender

In a run that a person sends, sandbox `gh` and `git` act as that person's own GitHub account if they linked one with `/login`. Otherwise they use the conversation's credentials, which a deployment can make read-only. A personal GitHub login stays in the one Vault store: the person's direct-message office vault is their vault. A run without a human sender never acts as a person. This amends [ADR 0013](0013-vault-scoped-to-development-keys.md): personal GitHub `/login` is kept, not transitional.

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

1. **The person's vault is their DM office vault.** `/login` in a direct message stores into that office's vault, as before. When the link was created for the requester's own vault and the stored keys include `GH_TOKEN` or `GITHUB_TOKEN`, the portal also writes `GITHUB_LOGIN=<platform>/<user>#<fingerprint>`.
   - The fingerprint is the first 16 hex digits of the token's SHA-256.
   - A login counts only while the fingerprint matches the vault's current token. A shared profile copied over it, or any later edit of the token, therefore ends it without extra bookkeeping.
   - Admin login links and shared profiles never get the marker.
2. **The runtime finds the sender's DM.** For a run a person sends, the runtime asks the platform for the sender's direct conversation:
   - Slack: `conversations.open`, cached per process.
   - Telegram: the private chat ID is the user ID.
   - Discord: `users.fetch(...).createDM()`.
   - GitHub: has no DMs.

   There is no index: the office registry records no users. A failed lookup means no sender vault.

3. **One rule picks a run's GitHub keys** (`githubEnvForRun`):
   - If the sender's DM vault holds the sender's own login, the run gets `GH_TOKEN` and `GITHUB_TOKEN` set to that token. No other key from the DM vault is used.
   - Otherwise the run keeps the conversation vault's GitHub keys, unless those are someone's login. In that case it gets the `defaultSharedVault` profile's GitHub keys, or none.
   - `GITHUB_LOGIN` never reaches the sandbox.
4. **No human sender, no personal token.** Scheduled events and background-job notices (`event:` and `job:` run IDs) skip the lookup. In a DM vault that holds a login, they get the shared profile's GitHub keys.
5. **The agent is told which identity it has.** The system prompt states it for each run:
   - the sender's own account;
   - the conversation's credentials, which may be read-only;
   - no credentials; or
   - a run without a human sender.

   On platforms that support it, the prompt also says how a sender links their own account: `/login` in a direct message. Every prompt says that credentials reach the agent only as run environment and must never be written to files.

6. **`/login forget github`** removes the sender's own GitHub keys from their DM vault. It does nothing to a vault that holds no login of theirs.

## Considered Options

| Option                                                                  | Why not                                                                                                                                                       |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A new person-scoped namespace in the Vault (`people/<platform>-<user>`) | A second store for credentials next to the office vaults. The owner requires the Vault to stay the single place. The DM office vault already is the person's. |
| Personal tokens in channel vaults                                       | Every member of the channel acts as the token's owner, which breaks the Vault identity rule.                                                                  |
| OpenConnector per-user GitHub connections                               | OpenConnector's runtime token is per office, not per sender. Its tools also do not cover sandbox `git push` or `gh`, which need a raw token.                  |
| Keep the shared account and rely on GitHub roles                        | GitHub's Read role still allows issues, comments, and reviews, so a role change alone does not make the account read-only, and writes stay unattributed.      |
| Decide "personal" by comparing the DM token with the shared profile's   | A shared token rotated or copied under another name would look personal. The fingerprinted marker states the owner and goes stale on its own.                 |

## Consequences

- A person who links GitHub once in a DM writes to GitHub as themselves in every DM, channel, and thread where they ask mikan. A person who has not linked keeps whatever the conversation has.
- Existing GitHub logins made before this change have no marker. They keep working in their DM as conversation credentials, and apply in channels only after `/login` is run again.
- A run in a channel makes one Slack API call the first time each sender is seen in a process.
- Residual risk:
  - A channel's sandbox container and files are shared by everyone who talks there.
  - During a person's run, their token is in that run's process environment. If the agent writes it to a file (`gh auth login`, `.git-credentials`, a script), a later run by another member can read it.
  - Mitigation: tokens are injected only as run environment, and `git` authenticates through `gh auth git-credential` from that environment, so no file is needed. The system prompt forbids writing credentials to files. A leaked token is revoked by `/login forget github` plus revoking the OAuth grant on GitHub.
  - A background job started in a person's run keeps their environment until it exits.

## Removal condition

Checked on 2027-03-31 from production vaults and logs: if fewer than 3 people have a valid `GITHUB_LOGIN` marker, remove the sender lookup and the overlay. GitHub then uses only the conversation's credentials. Keep the prompt's credential-handling line.
