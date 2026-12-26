---
status: accepted
---

# ADR 0048: Match personal Git grants to the OpenConnector transport

Date: 2026-12-27

## Decision

Probe OpenAPI at startup for a complete binary Git Smart HTTP contract (`{service}` preferred over literal `github`; never combine partial schemas). Allow repository names up to 100 characters before the transport suffix. Do not retry denials with another grant. Grants: REST uses `github` (may still write); Git upload/receive require `github` + `github-git`; `{service}` receive-pack discovery/POST adds `github-git-push`. Legacy literal never splits push.

## Compatibility

Supports the earlier QA patch `04d71a91` and parameterized `{service}` contracts; unmodified fork `678af238` overrides `Accept` headers and breaks `gh` diff, so replacement is not advised.

## Migration

No config or data migration; restart Mikan to re-probe OpenAPI after replacing OC.

## Rollback

Restore the previous Mikan build with its matching GitHub-specific OC build. Older clients do not recognize the parameterized contract.

## Evidence

Offline GitHub mock (no live GitHub): 10/10 Git/REST 200/404 and revoke on `04d71a91` and `678af238`; Docker two-synthetic-user `git`/`gh` passed on `04d71a91` and local `678af238` with separate `Accept`-preservation patch.

## Removal condition

Remove literal `github` fallback when supported runtimes needing it reach 0, reviewed by 2027-12-31.
