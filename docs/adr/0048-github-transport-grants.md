---
status: accepted
---

# ADR 0048: Match personal Git grants to the OpenConnector transport

Date: 2026-12-27

## Decision

Probe OpenAPI at startup for complete binary Git Smart HTTP routes. Never combine partial schemas or retry a denial with another grant. The wire URL is unchanged. Strip only the transport suffix from the repository when deriving a grant. REST uses a separate `github` proxy token that can still write.

- Prefer [upstream repository grants](https://github.com/oomol-lab/open-connector/blob/805942d014ced26cd80591bc38f09f06a6aabb34/docs/runtime-api.md#git-smart-http). Require `allowedGit` on both token creation and the returned summary. Request exactly one connection and repository, with `read` for upload-pack and `write` for receive-pack including discovery. Grant no proxy access. Reject unexpected Git grants before dispatch, including on non-Git tokens.
- Older fork contracts use `github` and `github-git`. The parameterized service variant adds `github-git-push` for receive-pack; prefer it over the literal GitHub variant, which cannot split push.

## Compatibility

The upstream transport rejects redirects. Use the canonical URL after a rename. Git support does not imply support for REST media types, verified Cloud identity or downloads.

## Migration

Test against the latest upstream main commit and record the exact build. Back up OC state before applying its migrations. OC migration 0028 grants no Git access to existing tokens. Reconcile outstanding issuances before changing the issuer and restart Mikan to probe the new contract.

## Rollback

Restore the previous matching OC build and pre-migration state with the compatible Mikan build. Reconcile any uncertain external effects before continuing.

## Evidence

Docker with two synthetic DM owners and a local GitHub stand-in passed on fork `18df4266` and upstream `805942d0` with the REST `Accept` fix. Unmodified upstream returned JSON for a requested diff. The upstream test requires refusal of the old URL followed by a successful clone and push at the new URL. No live GitHub was used.

## Removal condition

Remove literal `github` fallback when supported runtimes needing it reach 0, reviewed by 2027-12-31.
