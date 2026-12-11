# src/vault

Scope: the Vault holds the development credentials that sandbox tools read from env vars or files. Other external integrations go through OpenConnector ([ADR 0013](../../docs/adr/0013-vault-scoped-to-development-keys.md)). Credentials follow the sender ([ADR 0037](../../docs/adr/0037-credentials-follow-the-sender.md)).

## Vault keys

A person's vault is their DM office vault (`officeKey`). Office keys are platform-scoped, so two platforms sharing a raw conversation id never resolve each other's credentials. `extensions/` stays reserved so old files are not mistaken for user vaults.

## One rule for every credential

`CREDENTIAL_FAMILIES` (`credentials.ts`) groups keys by service. Any key not in the table is a one-key family of its own. A run gets a family from the sender's own DM vault when the run was started by the sender's own message (`authority: own_message`) and that family's `MIKAN_LOGIN_*` marker verifies for that sender, vault, and content; otherwise it gets nothing of that family. Only the person's own `/login` in their DM writes vault data and markers. There are no shared credentials: team-wide integrations go through MCP servers or OpenConnector.

Conversation vaults supply nothing. A run with the sender's credentials runs in a container for that sender and conversation, which alone mounts `run-credentials/<container>/` read-only at `/run/mikan/credentials`; its files live there for one run. Every other run, and every background job, runs in the conversation's container without credentials.
