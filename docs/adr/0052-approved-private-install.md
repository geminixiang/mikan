---
status: accepted
---

# ADR 0052: Approved Private Installs Run in a Disposable Installer

Date: 2026-12-27

## Decision

In a Slack DM turn the model may call `propose_install` with a package manager (`npm` or `uv`), one relative directory and optionally one Artifact Registry repository root. If omitted, the host identifies a single matching root from the lockfile. The owner sees that exact root on the confirmation card and the host rechecks it before dispatch. Detection does not confer access. It cannot approve. The host reads the manifest and lock without following links, posts a plain-text prompt, and starts at most 1 install when the verified DM owner taps the button within 5 minutes. The approval is bound to team, DM, thread, message, button value, connection, account generation, repository and both SHA-256 digests; it lives in memory and a restart drops it. One office runs 1 install at a time.

This replaces the live-work admission of [ADR 0050](0050-cloud-download-boundary.md). `downloadCloud` accepts only a host-registered install grant pinned to that connection, generation and repository prefix. It serves `.tgz` as `application/octet-stream`, `application/gzip` or `application/x-gzip`, and `.whl` as `application/octet-stream` or `application/zip`; metadata and index requests are refused.

The installer is a separate container from the same image on its own bridge, with the conversation computer's egress policy and no proxy setting. Only the approved host is mapped to the installer's loopback, where a relay over the engine's exec stream terminates TLS with a 1-day certificate for that host whose key stays in host memory. The installer holds no credential. It sees read-only copies of the reviewed manifest and lock, an empty output directory at its final path, and scratch space. Commands are fixed: `npm ci --ignore-scripts --fetch-retries=0` and `uv sync --locked --no-build --no-install-project --no-python-downloads`. `--no-sources` is not used: it invalidates projects that pin a package to an index and makes uv ask the public index for the private name.

For npm the host parses the lock and allows only the approved repository and `registry.npmjs.org`, each with an integrity hash; git, file, link and workspace entries are refused. For automatic source selection the host reads the TOML registry and wheel locations from `uv.lock`. This is not a validation of every download; the controls for uv are the flags above.

Limits: 15 minutes, 64 MiB per artifact, 512 MiB through the relay, 2 GiB or 500,000 entries on disk (measured every 5 seconds and before publishing) and 1 GiB of free space kept. The host publishes by creating the output name with `mkdir`, then renaming the candidate over that placeholder. Only a first install into a missing directory is supported. The installer does not delete or move an existing environment. Moving a partial environment requires the owner’s explicit permission; existing scripts may reference the old absolute path. A failure leaves the workspace unchanged, is reported once as a fixed sentence and is not retried; package-manager output goes to the operator log only.

At startup the host removes labelled installer containers, their bridges and stage directories, and releases a placeholder a crash left behind only if it is still empty with the placeholder mode. pnpm and pip are not supported.

## Compatibility

The tool is offered only in Slack DMs and only when the issuer advertises the binary download route, so installations on stock OpenConnector see no change. The live-work download path of ADR 0050 had 0 product callers. Mikan does not block private-network or metadata addresses for the conversation computer, and the installer's bridge has the same policy, no wider. Block them in the host firewall, for example with a `DOCKER-USER` rule. The daemon must own what container root writes: root with a rootful engine, or a rootless engine. Startup already refuses a non-root daemon on rootful Docker.

## Migration

None for state or settings. The feature needs the download-capable OpenConnector fork with `garRepositories` configured, and each owner signs in with `/pi-login google_cloud` and confirms the account.

## Rollback

Restore the previous build. Published `node_modules` and `.venv` directories stay. With the daemon stopped, `.mikan-install` under the workspace root may be deleted.

## Evidence

Synthetic only: mock Slack, simulated Google OAuth and Artifact Registry behind OpenConnector fork `7b5a2b11`, Docker 29.5.2 on arm64, image `2.0.0-beta.6` (Node 24.24.0, npm 11.21.3, uv 0.9.30). 100 of 100 cold `npm ci` runs passed over direct TLS to the loopback relay with 0 retries. One end-to-end run covers npm and uv installs, forged, expired, replayed and other-user taps, an existing or appearing target, wrong and truncated bodies, account removal during a download, a changed generation, and restart cleanup; it passed 8 of 8 times. On the engine host's own ext4 file system with rootful Docker, a root daemon published `node_modules` and `.venv` that the computer could run, write and delete, removed read-only stage content, and cleaned up after a simulated crash; a non-root daemon was refused by the startup workspace check in 1 of 1 run. No live Slack, Google account or registry was used. x64, Podman and nerdctl are untested.

## Removal condition

Review on 2027-12-31. Remove the installer if 0 installations use the download-capable issuer, or replace the relay if the issuer can scope a credential to 1 install.
