---
status: accepted
---

# Versioned state migrations and disposable sandbox containers

The daemon refuses unmigrated state rather than silently converting it on startup. For the 2.0 cutover, run `mikan migrate` **on 1.8.x** and follow the [upgrade guide](../../src/content/docs/upgrade-2.0.0.md) before installing 2.0. The 2.0 daemon verifies the released migration records in `<state-dir>/migrations.json`; it has no legacy migration runner. Sandbox containers are disposable: the workspace and host state persist independently of them.

## Context

Between 0.5.3 and the 1.0.0 prereleases, legacy state was converted in four different ways:

- at daemon startup (office directories, vault keys, host state directories, container bind mounts);
- lazily on first read (conversation `settings.json`);
- by separate subcommands that each required a stopped daemon (`sessions migrate`, `office migrate-events`, `office migrate-openconnector`, `office migrate-door-policy`, `sandbox migrate`);
- by leaving old containers in place and snapshotting them into `mikan-migrate:` images.

Running a real 0.5.3 install and upgrading it showed what this cost:

- The vault key migration looked for a key format that 0.5.3 never wrote, so 0.5.3 conversation credentials were silently left behind.
- Workspace events and v3 sessions were not converted unless the operator knew to run the matching subcommand.
- The container layout migration recreated 0.5.3 containers from snapshots under their old names, next to the new office-keyed containers.

A production survey of 54 sandbox containers found that `/root` held caches, vault mount points, and CLI token caches, and nothing else. Keeping those environments across image upgrades required home volumes, snapshot images, per-container diffs, and upgrade downtime of about 97 seconds per container.

## Considered Options

- **Numbered legacy migrations run only by `mikan migrate` on 1.x (chosen)**: one place owns every legacy format, the order is fixed, and a run can be previewed with `--dry-run`.
- **Run pending migrations automatically at startup**: convenient, but moving files on an unattended restart is the behavior that hid the failures above.
- **Keep per-format subcommands**: each operator has to know which ones apply to their install.

For containers:

- **Disposable containers (chosen)**: a stopped container whose image or mounts no longer match is replaced; the workspace and host state survive.
- **Home volumes that keep `/root`**: preserve caches, at the cost of migration code, snapshot images, and downtime.

## Consequences

- Released migration steps are append-only: never renumber, reorder or edit them. The [startup check](../../src/env-manifest.ts) and [state tests](../../src/test/state-migrated.test.ts) cover the 1.8.x records and the fresh 2.0 onboarding baseline.
- There is no per-office home volume. Packages installed outside the workspace disappear when the container is replaced. The system prompt tells the agent to keep durable files in the workspace.
