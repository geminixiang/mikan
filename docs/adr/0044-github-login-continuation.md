---
status: accepted
---

# Confirm GitHub in the original Slack DM and continue without replaying work

2026-12-25. Extends [ADR 0043](0043-login-gives-git-in-dm.md).

## Decision

Completing OAuth proves that someone controls the browser, not that this is the account the requester wants. A proactive sign-in with a provider-reported identity asks the original DM owner to confirm or cancel. The host binds the decision to the installation, DM, thread, peer, generation and acknowledged Slack message. It rechecks the provider before activation. A missing delivery acknowledgement leads to typed instructions, not another actionable card. Cancel does not revoke provider access. A retired generation stays recorded so OpenConnector discovery cannot silently grant that account.

A confirmed proactive login may create **one new child turn**, not a replay of the old session. The signed handoff identifies the original request in the host journal. It does not carry a second copy of the request or a model-selected destination. The journal checks the current session, the original owner's message, settlement, absence of attachments, and the single acknowledged login operation. Other tools or a newer request on the same route suppress automatic continuation. A repeated login tool call in that turn shares the first call's result. Existing permission requirements for the requested task still apply.

The vault commits the handoff with confirmation. The journal deduplicates it by login generation before the vault acknowledges it. Before Pi owns the child, recovery can submit the saved input; after engine registration only Pi interruption recovery may proceed. Uncertain writes must be reconciled, not repeated. This does not guarantee exactly-once effects at an external provider.

## Compatibility

Explicit login commands and non-Slack transports retain their existing flows. Only a verified proactive Slack request can queue a continuation. Missing provider identity never triggers automatic continuation. Neither the model nor the sandbox receives OAuth credentials.

## Migration

Opening the existing host databases adds `github_resumes` in the personal vault and `github_waiting` in the turn journal. No guest migration or new setting is required. Unredeemed in-memory browser links still expire on restart.

## Rollback

Stop intake and let pending confirmations and follow-ups settle before rolling back. Back up both stores together. Older builds do not process these handoffs. Do not replay pending writes or restore a stale authorization independently of its journal. Check external effects before asking for a fresh request.

## Evidence

`src/test/vault-personal-kernel.test.ts` exercises simulated Slack and OpenConnector, duplicate and cross-owner clicks, cancellation during revalidation, account replacement, lost acknowledgement, signed state and restart boundaries. `src/test/queued-message-provider-context.test.ts` uses Pi with a simulated model and checks the new input and prior-tool exclusion. A real Slack DM received the two controls with inert identifiers; actual Slack click through live OAuth still needs acceptance.

## Removal condition

On 2027-03-31, if the preceding 30 days of production use show zero GitHub follow-ups despite at least 3 personal GitHub logins, retire automatic continuation and keep explicit account confirmation. Otherwise replace the handoff when the upstream runtime can bind a durable login decision to the same owner, original input and effect history across restart, and after draining existing records.
