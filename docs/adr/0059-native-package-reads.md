---
status: accepted
---

# Let native package managers use the linked Slack DM computer

2026-12-30. Replaces the disposable installer (0052). Extends [host downloads](0050-cloud-download-boundary.md).

## Decision

A reviewed first install protected the target directory and excluded build scripts. It could not maintain an existing environment or install the project itself. Adding more flags to a host installer would duplicate the package manager and still leave the next sync unsupported.

Use the same division of responsibility as [personal Git](0043-login-gives-git-in-dm.md). In a verified personal Slack DM the owner confirms the Google Cloud identity and computer-wide access once. Any process there, including project hooks and background commands, can read packages within the exact operator-configured download roots while linked. Threads share the computer. No per-install approval. No team, channel or general Cloud grant. The operator controls the repository list and the provider controls access. [Repository descriptions](0056-personal-repository-reads.md) are independent.

The host binds the relay to the verified peer, projection, container instance and account generation. In the guest, managed hostnames route to a loopback listener; Pi commands get public trust material. The TLS key and OAuth credentials stay with the host and connector. Do not forward caller credentials or silently substitute a different account. Unlink before using an independent native identity on the same registry host. Changes to configured roots are discovered on provision and OC checks the allowlist per request. Repository changes on the same hosts keep the existing TLS listener. When the managed hostname set changes, or the relay restarts, restart long-lived clients that cached the old trust bundle.

Use the project's own commands, lock and test instructions. Mikan no longer stages or publishes environments. Native tools can run scripts, update an existing environment or leave partial state on failure. Unlink retires the grant, not previously downloaded files, caches or independent sign-ins.

## Compatibility

The host installer tool and approval buttons are retired. Slack Cloud links made before computer consent keep their metadata access but cannot grant native reads. Other services and platforms do not gain access. The paired connector must check the account, restrict downloads to configured repositories and return the verified index media type. The supported formats are Python simple indexes and wheels, npm package metadata and tarballs, not arbitrary artifacts, source distributions, range requests or separate wheel metadata files.

## Migration

Drain any pending installations, preserve the paired host state and upgrade the connector before Mikan. Configure exact HTTPS roots under the local Google Cloud client's `extra.garRepositories`. Ask the owner to link Google Cloud again in the original DM to enable this access. Do not delete the checkout, cache or virtual environment. Keep startup cleanup for interrupted installs from earlier betas.

## Rollback

Stop new work, let package operations settle, unlink the managed Cloud account and close active relays. Preserve new workspace changes and reconcile credential leases. Use a compatible earlier pair and reconnect under its policy. Do not replay approvals or assume that reverting code restores the environment.

## Evidence

One real project had 74 installed distributions after the fixed command but failed during test collection. The disposable command excluded the project and omitted optional dependencies; this did not establish the cause of every collection error. The [native test](../../e2e/private-install.e2e.ts) uses a personal DM fixture, Docker and OpenConnector with synthetic upstream packages. It exercises cold resolution, repeat sync with extras and groups, a Python test, npm install and ci, and unlink. This does not establish live registry or project compatibility.

## Removal condition

Review by 2027-06-30. Remove legacy cleanup after 0 supported upgrades can leave disposable stages. Replace the relay if native host-authenticated repository access supports the same account isolation, revocation and original URLs without guest credentials.
