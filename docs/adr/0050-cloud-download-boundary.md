---
status: accepted
---

# ADR 0050: Internal Host-Only Guard for `google_cloud` Downloads

Date: 2026-12-27

_The live Slack DM work admission is replaced by the install grant of [ADR 0052](0052-approved-private-install.md)._

## Decision

Add an internal host-only download guard for reserved service `google_cloud` (no shipped Cloud/package relay, no guest API). Cloud bindings require administration by-ID `verifiedEmail` (never public `displayName`) and stable `providerAccountId` subject. Confirmed Cloud records retain principal and a fifth per-generation keyed email marker, not plaintext in that tuple. Pre-mint and pre-dispatch checks verify signed owner, live Slack DM work, and exact binding. Each token permits only the `download:google_cloud` proxy on one connection and blocks actions. The host bounds bytes, aborts after 120 seconds without progress (including a stalled writer), and journals revocation. Before wiring a guest, require repository and content-type checks and discard incomplete results. Package integrity still needs trusted digests.

## Compatibility

Old four-field signed bindings cannot download. Non-Cloud formats are unchanged. OpenConnector's experimental fork needs unpublished verified-identity changes.

## Migration

Require fresh login and confirmation for new confirmed Cloud records while preserving the pending consent barrier.

## Rollback

Forget confirmed Cloud bindings before downgrading; older versions cannot read the new confirmed tuple, so restore a matched backup.

## Evidence

Synthetic-only tests ran 7 Mikan cases red, then all 224 targeted cases green; no production integration.

## Removal condition

Remove when 0 legacy bindings remain and the guard is superseded; review date 2027-12-31.
