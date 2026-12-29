---
status: accepted
---

# ADR 0047: Retire the Workspace CLI and require personal OpenConnector sign-in

Date: 2026-12-26

## Decision

Remove preinstalled `gws` from the default managed sandbox image (`sentry-cli` is already absent; smoke tests forbid both). Retire Workspace CLI OAuth settings advertised only in `src/env-manifest.ts` and `deploy/pm2/mikan.env.example`. Supported Google Workspace and Sentry actions exclusively require signed, confirmed personal DM OpenConnector OAuth without shared or CLI fallbacks, validating ID, scope, alias, and provider principal at mint and before every MCP post. `gcloud` and host Sentry telemetry remain unchanged. This neither prevents user reinstalls nor alters production.

A confirmed connection ID cannot become an unmanaged grant through a conflicting app listing. Before returning an owner MCP reply, recheck the confirmed bindings on its grant. Only the selected account may explain an explicit reauthentication error. Return a host-generated error instead of forwarding provider details; a stale sibling invalidates the whole grant. A host check cannot prevent an account switch inside OC during dispatch or undo a write. Do not replay it.

## Compatibility

This does not provide Cloud SDK credentials or authenticate private package installs. Legacy images and files are not erased; existing provider grants are not revoked. The verified scope covers OC identifiers `gmail`, `googlecalendar`, `googlechat`, `googledocs`, `googledrive`, `googleforms`, `googlemeet`, `googlesheets`, `googleslides`, `googletasks` and `sentry`.

## Migration

Operators drop retired Workspace CLI env vars; users authenticate via DM (`/pi-login` on Slack, `/login` elsewhere) and confirm the account before use.

## Rollback

Revert the application and image together using a pre-upgrade state copy. Do not restore shared credentials.

## Evidence

`src/test/vault-personal-kernel.test.ts` simulated two owners, missing/pending/forgotten access, and identity drift; local ARM64 `scripts/smoke-sandbox-image.sh` passed without real provider login.

## Removal condition

Revisit if 0 supported OC Workspace or Sentry MCP endpoints remain active by 2027-12-31.
