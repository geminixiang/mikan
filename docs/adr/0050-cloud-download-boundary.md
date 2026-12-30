---
status: accepted
---

# ADR 0050: Internal Host-Only Guard for `google_cloud` Downloads

Date: 2026-12-27

## Decision

The host guards `google_cloud` downloads for [native package reads](0059-native-package-reads.md). Cloud bindings require administration by-ID `verifiedEmail` and a stable provider subject. Check the signed owner, generation, verified email marker, computer authorization and provider identity before issuing and using a scoped download grant. A live DM turn alone is insufficient. Each token permits only `download:google_cloud` on one connection and blocks actions. The host bounds transfers and tracks revocation. Package integrity still needs trusted digests.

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
