# src/vault

Scope: the Vault holds the development credentials that sandbox tools read from env vars or files. Other external integrations go through OpenConnector ([ADR 0013](../../docs/adr/0013-vault-scoped-to-development-keys.md)). Credentials follow the sender ([ADR 0037](../../docs/adr/0037-credentials-follow-the-sender.md)).

## Vault keys

A person's vault is their DM office vault (`officeKey`). Office keys are platform-scoped, so two platforms sharing a raw conversation id never resolve each other's credentials. `shared/<name>` holds shared profiles; mikan reads them and never writes them. `extensions/` stays reserved so old files are not mistaken for user vaults.

## One rule for every credential

`CREDENTIAL_FAMILIES` (`credentials.ts`) groups keys by service. Any key not in the table is a one-key family of its own. For every family, a run gets exactly one source:

1. **Personal:** the sender's own DM vault, when the run was started by the sender's own message (`authority: own_message`) and that family's `MIKAN_LOGIN_*` marker verifies for that sender, vault, and content. Only the person's own `/login` in their DM writes vault data and markers.
2. **Shared:** otherwise the `sandbox.defaultSharedVault` profile, which is least-privilege, read-only, and edited only on the host. Open-trigger surfaces get no shared profile.
3. **None:** otherwise.

Conversation vaults supply nothing. A run with someone's own credentials runs in that person's container for the conversation; shared-only runs and all background jobs run in the conversation's container with shared credentials. Each container mounts only its own `run-credentials/<container>/` read-only at `/run/mikan/credentials`; personal files live there for one run.
