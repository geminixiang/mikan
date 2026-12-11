# src/vault

Scope: the Vault holds only the development keys that R&D services need injected into a sandbox container. Other external credentials go through OpenConnector; shared profiles are transitional ([ADR 0013](../../docs/adr/0013-vault-scoped-to-development-keys.md)), and personal GitHub `/login` follows the sender ([ADR 0037](../../docs/adr/0037-github-credentials-follow-the-sender.md)).

## Vault keys

A run authenticates as its **office key**, which is platform-scoped, so two platforms sharing a raw conversation id can never resolve each other's credentials.

`shared/<name>` is a reserved namespace for named shared login profiles. `extensions/` also remains reserved as a legacy namespace: executable extensions are no longer loaded, but old secret files are left untouched and must never be mistaken for user vaults or mounted into a Sandbox.

## Identity model (which credentials a conversation gets)

Rule: **an agent's effective credentials must not exceed what the people able to drive that conversation should wield**, and escalation is always explicit — never ambient. Three identity tiers, narrowest first:

1. **Platform bot identity** (e.g. the GitHub agent token): host-side tokens that never enter the sandbox.
2. **Shared machine identity** (`sandbox.defaultSharedVault`): convenience credentials copied once into each new conversation's vault, without GitHub keys, which runs read from the profile live. For GitHub it is the only token a run gets without a verified sender, and a deployment should make it read-only. Only the host may change it: every vault write path refuses the configured default profile (by case-insensitive name), and every shared profile while the settings are missing or unreadable.
3. **Personal identity** (OAuth through `/login` in a direct message, for each service listed in `PERSONAL_CREDENTIALS` in `personal-credentials.ts`; GitHub today): stored in the person's DM office vault, which is the person's vault, with a `GITHUB_LOGIN` marker authenticated by the daemon. In a run started by that person's own platform message (DM, channel, or thread), that token replaces the conversation's GitHub keys for that run only. Session links, buttons, commands, app-posted messages, and messages answered from history never carry it. No other DM key leaves the DM. A run without a provable human sender (a scheduled event, a job notice, or a resumed run of either) never acts as a person ([ADR 0037](../../docs/adr/0037-github-credentials-follow-the-sender.md)).

A personal credential applies only to runs its owner sends. It is never written into a shared conversation's vault, and GitHub keys stored in a conversation's own vault are never forwarded to its runs.

An admin can still explicitly provision a vault for any conversation (including open-trigger ones); only the _ambient default_ is trust-gated.
