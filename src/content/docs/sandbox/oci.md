---
title: OCI sandbox
description: Managed OCI containers and helper verification.
---

```bash
# Run mikan with managed per-conversation containers from the image
# published for this mikan version (ghcr.io/geminixiang/mikan-sandbox:<version>);
# mikan pulls it on start
mikan --sandbox=oci

# Or any other image
mikan --sandbox=oci:docker.io/library/debian:trixie-slim
```

If you want to customize the image yourself, you can also build locally:

```bash
docker build -f deploy/docker/mikan-sandbox.Dockerfile -t mikan-sandbox:latest .
mikan --sandbox=oci:mikan-sandbox:latest
```

This mode was called `image:<image>` before; that spelling still works and logs a deprecation warning until the next major release.

Tools run in managed OCI containers. Linked personal credentials do not enter the sandbox as environment variables or files. See [Personal accounts](/sandbox/vault/).

Managed containers mount the host’s packaged OCI helper read-only. mikan verifies the helper and the engine instance before connecting, and sends the connection secret through stdin, not argv. An existing container without the expected bind cannot start the helper. For a 1.8.x upgrade, [remove the old managed containers](/upgrade-2.0.0/#2-verify-the-old-engine-has-no-managed-containers).

## Container engine

mikan drives containers through the docker command set, which nerdctl (containerd), Podman, and Docker all accept. You do not choose the engine: mikan uses the first of `nerdctl`, `podman`, and `docker` whose `info` succeeds, and logs the choice at startup. Replace `docker` with that engine in the commands on this page. Containers belong to the engine that created them, so a host that starts another engine later (for example a Podman machine at login) gets new containers, and the old engine's containers stay behind; set `CONTAINER_ENGINE` in `~/.mikan/mikan.env` to pin one. Rootless Podman works when the host delegates the cgroup CPU and memory controllers to the user, which Podman machine on macOS does.

On macOS every engine runs Linux in a VM, and a bind mount reaches the container only from a folder the VM shares; keep the workspace and `~/.mikan` under your home directory.

### Sandbox bridge capacity

Reserve a private IPv4 range that does not overlap LAN, VPN, or engine routes. `SANDBOX_NETWORK_POOL` defaults to `10.240.0.0/16` (4,096 isolated `/28` bridges); a smaller aligned RFC1918 range down to `/28` is supported. Set it before starting mikan. Changing it affects new bridges, not existing containers. If the pool fills, choose a larger non-overlapping range; do not prune a shared engine or restart it to expand its default pools.

A persistent office and its desktop share one computer. Each distinct snapshot projection uses its own computer and bridge; projected jobs have no bridge. Idle stop preserves the persistent computer's writable layer and bridge. Stopping a disposable snapshot removes its container and bridge; keep files you need in the mounted workspace. Same-key replacement can reuse the bridge, not the retired computer’s personal listener.

Startup removes unused bridges labelled for this workspace and leaves other workspaces and unlabelled networks alone. Legacy mikan bridges without a workspace label are not swept by name. During migration, inventory them with `docker network ls --filter label=mikan.managed=true --filter label=mikan.sandbox=image`. Inspect each candidate's network ID, labels, attached endpoints and corresponding container (including stopped containers); leave it alone if ownership or use is unclear.

### Who has to run mikan

The sandbox container has no Linux capabilities, so its root can use an office directory only as that directory's owner. On Linux this means one of:

- mikan runs as root with Docker or nerdctl, or
- mikan runs as any user with a rootless engine such as Podman, which maps that user to the container's root.

An unprivileged user on rootful Docker does not work: mikan removes the container it just created and reports that the sandbox cannot write the office. On macOS the engine's VM shares files without ownership, so any user works. On Linux, mikan also logs at startup how many conversation directories another user owns, with the first five paths and the `chown` that fixes them; a state directory from an older daemon that ran as another user produces exactly this.

## Upgrading the sandbox image

Bind-mounted workspace files outlive a managed container; files elsewhere in the container do not.

1. Upgrade mikan and restart it. On start mikan pulls its image in the background: with
   `--sandbox=oci`, the image published for the new mikan version; with `oci:<image>`, the same
   reference again, so a moved tag such as `:latest` is refreshed. A failed pull logs a warning and
   offices keep the local image.
2. A running container is never interrupted. Once a container has been stopped for idleness, the
   next message replaces it from the new image (`docker rm` + `docker run`).
3. When the last container on an older published image is replaced, mikan removes that image. An
   image you built or tagged yourself is left alone.

Rollback: run the previous mikan version (or pass `--sandbox=oci:<image>` with the previous image)
and let containers be replaced again.

## Mounts and the conversation office

The writable working directory is `/workspace`. Installation-wide `/shared/MEMORY.md` and `/shared/skills/` are read-only. Other eligible public workspaces appear as read-only snapshots under `/shared/public/<office-key>`; new work sees later changes. Private workspaces are not shared.

## Container resource limits

In `settings.json`, you can configure CPU and memory limits for each managed container:

```json
{
  "sandbox": {
    "cpus": "0.5",
    "memory": "512m"
  }
}
```

| Field            | Description                            | Example values   |
| ---------------- | -------------------------------------- | ---------------- |
| `sandbox.cpus`   | CPU core limit (floating-point string) | `"0.5"`, `"2"`   |
| `sandbox.memory` | Memory limit (Docker memory format)    | `"512m"`, `"2g"` |

- when creating a new container, limits are added directly to `docker run`
- running containers receive new limits immediately through `docker update` on the next provision, without recreation
- the agent can use the built-in `sandbox` tool to inspect or temporarily set the current conversation's CPU / memory limit; these overrides are also cleared when the container stops
