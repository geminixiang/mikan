---
status: accepted
---

# Protect the 2.x upgrade contract with executable examples

2026-12-24. The 1.8 to 2.0 transition is the opportunity to change the guest filesystem contract. Once on 2.x, internal refactors and dependency upgrades should not require operators to relocate working files, change their authorship, or start new sessions. The host manages the computer, not the user's Git repositories. This decision does not revive the superseded architecture ledger in ADR 0038.

## Compatibility

`src/test/compatibility-v2.test.ts` is a deliberately small baseline. It pins a known platform-scoped office key, host-only log and session paths, reopen behavior, the main and thread keys, the same computer for both, the default writable `/workspace`, read-only shared memory and skills, attachment boundaries and retired reset commands. Keep expected values independent of production constants. A snapshot or application helper is not part of the default office mount list. Inventorying an office does not authorize its agent to read another office.

This protects examples, not every possible compatibility change. It does not freeze implementation files, prove that every existing database is readable, prohibit additional services or promise to preserve installed packages after a rebuild. The baseline is not a release sign-off. Changes to authentication, scheduling, configuration or data formats still need focused tests and explicit review. A future incompatible change requires a major-version decision, not a routine 2.x test update.

## Migration

No new runtime data or settings. Use the [1.8 upgrade guide](../../src/content/docs/upgrade-2.0.0.md) for existing installations. For future contract changes add a new numbered decision, a changelog entry and upgrade tests before changing the baseline. Include who is affected, alternatives rejected, how to detect impacted installations, the steps to migrate, and any accepted losses. Preserve old decisions and record supersession rather than rewriting history.

## Rollback

Restore the previous application with the matching verified state and workspace backup, never just the binary after a data migration. Preserve new work separately. For a guard-only regression, revert the implementation while retaining the baseline; replacing the guard itself requires the same review record.

## Evidence

An offline 1.8 fixture reproduced Git exit 128 when a linked checkout moved to the new guest path. A repair on a separate copy preserved local HEAD, staged and unstaged changes, untracked and ignored files. Restoring the original pair under its old path reproduced the original results. This is not evidence of successful migration for every deployment. See `src/test/office-preflight.test.ts` and `docs/2.0.md` for scope and remaining gates.

The pre-commit hook checks staged files. CI compares the candidate tree with the base commit and uses the base checker when available. `src/test/contract-change.test.ts` exercises missing, uncommitted, incomplete and complete records and deletion. The guard checks structure, not whether a claim is true or approved. Reviewers must verify the evidence; a protected branch and required CI checks are repository settings, not guarantees made by a script.

## Removal condition

None: retain this baseline while supporting upgrades within 2.x. A successor must identify the supported upgrade path and its replacement tests.
