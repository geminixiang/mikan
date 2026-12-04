# src/sandbox

This directory defines sandbox configuration, the execution environments tools run in, managed container lifecycle, and shared sandbox utilities.

## Contracts

- Managed image containers (`provisioner.ts`) are disposable (ADR 0014): only the bind mounts from the office projection and vault outlive them. A container with mount or network drift, or a stopped one whose image differs from the local tag's image ID, is replaced with `rm -f` and `run`. A running container is never replaced for an image change. `prepareImage` pulls the configured image once per process, at daemon start; `--sandbox=oci` means the image published for this mikan version (ADR 0023). Whenever it replaces a container whose image differs from the configured one, whatever the drift reason, the provisioner runs `rmi` without force on the old container's published reference, or on its image ID only when that image has no name left, because Docker deletes an image by ID even while one name still points to it. Engines refuse `rmi` while any container uses the image. nerdctl cannot remove by image ID, which costs nothing because a tag that moves on containerd leaves no unnamed image behind.
- `provision`, `stop`, and `remove` are serialized per key.
- A container runs with `--cap-drop ALL`, so its root can use a mount only as the owner of the host path. That holds when mikan runs as root, on a rootless engine (the user running mikan is the container's root), and on macOS engines whose VM shares files without ownership; it fails for an unprivileged user on a rootful engine. `provision` therefore checks every mount of a container it creates (`test -w`, or `test -r` for a read-only mount), removes the container when one fails, and throws an error that names the mount and both ways out. Without the check the first sign was `EACCES` on each file operation in the office.
- A backend is accepted by its contract, not its technology: per-office environment isolation, adjustable resource limits, a persistent workspace and vault, and a workspace mounted from the host on the same machine, on Linux and macOS ([ADR 0022](../../docs/adr/0022-sandbox-contract-not-a-container-engine.md)). Today it is the docker command set, run by the first of `nerdctl`, `podman`, and `docker` whose `info` succeeds, detected once per process unless `CONTAINER_ENGINE` pins one (`engine.ts`). Containers belong to the engine that created them, so a host whose detected engine changes gets new containers and leaves the old ones behind. The provisioner uses only queries the three answer alike: `ps`/`network ls` name filters for existence, `.Mounts` for binds, mikan's `mikan.network` and `mikan.image-id` labels for network and image drift, and `--cpu-period`/`--cpu-quota` for CPU limits, because nerdctl ignores `update --cpus`, Podman reports binds with mount options and its network mode as `bridge`, and nerdctl reports `.Image` as a name. `src/test/container-provisioner-engine.test.ts` runs the provisioner against whichever engine is configured.
- The office desktop (ADR 0025) is the image's `mikan-desktop` script, the in-container contract: `start` runs headless Sway with wayvnc on `127.0.0.1:6080` and returns once both are up, serialized with `flock` so concurrent viewers cannot start two sessions, and restarting only wayvnc while Sway lives so open windows survive, and `connect` bridges stdio to wayvnc. `desktop.ts` runs it from the host with `<engine> exec` and a 20-second timeout, never through pi-env, because the pi-env daemon kills the process groups it starts when its connection ends. An image without the script answers `executable file not found` on stdout or stderr depending on the engine, which `start` reports as `outdated-image`. A connected viewer `retain`s its container so `stopIdle` skips it; the release counts as use.
- `exec(containerKey, command)` runs a command in an office's container with `<engine> exec` and neither provisions nor starts it, so it fails on a stopped container. The background job watcher (`src/events/jobs.ts`, ADR 0033) uses it to kill a job's process group at the job's limit, and `retain`s the container while a job runs.
- A sandbox reaches tools only as Pi's `ExecutionEnv` (`@earendil-works/pi-durable/env`): pi-env's `RemoteExecutionEnv` (`@earendil-works/pi-env`) talking to Pi's `pi-env` daemon inside the office's container, which the harness resolver provisions first. A new backend implements `ExecutionEnv` and passes `registerEnvConformance`, as `src/test/container-execution-env.test.ts` does, instead of adding a mikan-specific interface.
- `createContainerExecutionEnv` (`container.ts`) keeps one pi-env connection per container for the whole process: `<engine> exec -i <container> /tmp/mikan-pi-env-<sha>`. The engine is detected on first connection, not when an environment is created. Before each connection it readies the container and copies the packaged Linux daemon for the container's architecture to that path if it is missing, so a replaced or restarted container gets it again. Each run's environment readies its container once, through the resolver's provisioning, so drift is checked per run, and marks every operation as use for idle stopping. Its `id` is `container:<name>`, so Pi's edit and write queues serialize changes to one file across runs that share a container.
- The daemon runs each command in its own process group, kills it on abort, timeout, or `cleanup()`, and kills every group it started when its connection ends, so a crashed or stopped mikan leaves no command running. Docker and Podman end the connection as soon as mikan's `exec` client dies; native nerdctl keeps the stream open, so there the daemon's 30-second ping timeout ends it. A daemon killed with `SIGKILL` inside the container, for example by the agent, cannot kill its groups; their commands run until they exit or the container stops. The agent can replace the daemon file in its own container, which gives it nothing it could not already run there; the host only parses the daemon's framed replies.

## Host / sandbox path boundary

The mikan process (LLM calls, session
persistence, platform bots) runs on the **host**, while
agent tool commands execute inside a per-conversation **container**.

Host paths that belong to one conversation are keyed by its **office key**
(`v1-<platform>-<readable>-<16 hex>`, see `src/office/README.md`), not by the
raw platform conversation id — the same segment names the directory on the
host and inside the guest. Everything on disk belongs to exactly one of three
trust classes:

### Host-only — under the state dir (`~/.mikan`), never mounted

| Path                                       | Contents                                                                                                                                  |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `settings.json`                            | global settings                                                                                                                           |
| `conversations/<office key>/settings.json` | conversation settings (model, visibility override, …)                                                                                     |
| `models.json`                              | model catalog                                                                                                                             |
| `vaults/…`                                 | credentials; the conversation vault key is the office key. The legacy `vaults/extensions/` namespace remains reserved but is never loaded |
| `office-registry.json`                     | the durable office journal (raw id ↔ office key; office keys are not reversible)                                                          |

Rules enforced in code:

- Conversation settings are read from the state dir only. They historically
  lived at `<office dir>/settings.json` — which is bind-mounted rw — so a
  sandboxed agent could widen its own visibility and remount the whole
  workspace. `mikan migrate` moves 0.5.3 files out
  (`0003-conversation-settings`), and `conversationSettingsPath(office)` never
  reads the mounted location; malformed settings throw rather than falling
  back to a mounted copy.
- Startup refuses a working directory that
  contains `~/.mikan` (`assertStateDirOutsideWorkspace`).
- Multi-instance hosts run each instance as its own user, because the state
  dir is that user's `~/.mikan`; conversation settings, auth, and vaults are
  keyed per state dir.

### Workspace mounts

Every office receives the same mount shape (ADR 0008), resolved in one place
(`resolveWorkspaceProjection`, `src/office/README.md`); only the read-only
flags depend on the office's visibility:

| Mount                                            | Purpose                                                | Public office    | Private office   |
| ------------------------------------------------ | ------------------------------------------------------ | ---------------- | ---------------- |
| `<office key>/` → `/workspace/<office key>`      | sessions, attachments, scratch, office skills          | rw               | rw               |
| `MEMORY.md` → `/workspace/MEMORY.md`             | agent-maintained workspace memory                      | rw               | ro               |
| `skills/` → `/workspace/skills`                  | agent-creatable workspace skills                       | rw               | ro               |
| `<other key>/` → `/workspace/public/<other key>` | every other public office; the only cross-office reach | ro               | ro               |
| vault mounts                                     | per-user credential injection                          | when provisioned | when provisioned |

Visibility follows the Slack conversation type: public channels are public;
private channels, DMs, group DMs, externally shared channels, and unknown kinds
are private. An operator may narrow a public channel with Admin. Nothing mounts the workspace root; offices
still declaring the retired `full` door policy get the same shape.

Changing the policy changes the container's desired mounts, which reads as
drift: the provisioner recreates the container with the new binds while
keeping its writable layer, so installed packages survive the switch. The
same translation carries containers across the raw-id → office-key rename.
The recreate log names the first drift found: `binds`, `mount-content`, or
`network`.

Guest paths (`/workspace`, `/workspace/public`, `/root`) come from
`layout.ts`.

Consequences to keep in mind:

- **Session files are agent-writable.** A corrupted session header makes
  `SessionStore.open` throw instead of silently starting a fresh session
  (which would erase history on the next append); `/new` recovers.
- **The events dir is a workspace-level scheduling bus — by design.** It is
  host-only per office (`conversations/<office key>/events/`) and never
  mounted; the `event` tool is the only agent path and reaches only the
  current office. Event text is agent-visible and must never contain secrets.
- **Background job files are agent-writable.** `<office dir>/.jobs/<id>/` holds a job's `log`, `pid`, and `exit`. The host reads only `exit`, without following links and with a byte bound, and routes a job's notice from its host-only record (`conversations/<office key>/jobs.json`), never from these files.
- **No host decision reads the office directory** (ADR 0016 rule 4). A file there named `auto-reply`, a line in `log.jsonl`, or the log's existence changes nothing the host decides; the host reads its own records under the office's State dir and the Pi session.

### Paths in prompts and tool output

The model only ever sees **runtime** paths under `/workspace`; the host only
ever touches **host** paths. `createMountedRuntimePathContext` (`utils.ts`)
translates between them for skill locations and upload paths.

### File transport

Every file operation and command is a request on the container's pi-env connection, so it costs one round trip on a pipe that stays open instead of starting a process. File contents and command output travel as framed bytes, never through shell arguments. Results follow Pi's `NodeExecutionEnv` on Linux, which is what the conformance suite checks, including `watch`. String commands run in the guest's `bash` when it has one, else `sh`; output past the spill thresholds is kept in a file under the guest's temp directory. Credentials reach commands as the environment's `shellEnv` in the request, never in argv or a host file.
