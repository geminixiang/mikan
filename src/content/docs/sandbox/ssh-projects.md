---
title: SSH projects for Slack DMs
description: Bind a verified Slack DM to an existing project on its owner's computer.
---

Use this when the project should stay on the owner's machine. Pi Env runs file and shell tools there over SSH. The [sessions](/sessions/) stay on the mikan host. There is no workspace mount or sync, enrollment service or relay. Keep the [OCI engine](/sandbox/oci/) installed: unbound conversations still use it. This is not a `--sandbox` option.

## Before changing a binding

Before adding, changing or removing a project, pause intake, cancel the DM's schedules, drain jobs and confirm no work or deliveries remain unfinished. Stop the daemon and back up state, workspace and any paired connector together. Back up the remote project separately. A switch does not move files or reset history.

## Prepare SSH

1. Use a dedicated, least-privileged account for this owner on a reachable POSIX machine. Never share it with a team or another user. Allow the bundled `pi-env` helper to install and run. **`cwd` is a starting directory, not a security boundary.** The agent can use everything the account can access, including native logins.
2. The daemon needs OpenSSH and a dedicated private key usable without prompts. Keep the key on the host. No user SSH config, agent or forwarding is used. Independently verify the server key and put exactly one literal entry in a separate `knownHostsFile`, e.g. `acme-dev ssh-ed25519 <verified-public-key>`. The first field must match `hostKeyAlias`.
3. Use canonical absolute paths to operator-owned files in protected directories outside the workspace and temporary credentials. Use mode `0600`, no links. Never paste private keys in chat or JSON.

## Bind the DM

Create `ssh-projects.json` in the installation's state directory (normally `~/.mikan/`), owned by the daemon user, mode `0600`. Replace all examples. `office` is the raw Slack DM ID from `mikan office list`, not the Office key. Verify the owner's Slack `user` and workspace ID (`installation`). `target.user` is the remote OS account. Set `cwd` to an existing absolute directory there.

```json
{
  "projects": [
    {
      "office": "D0123456789",
      "user": "U0123456789",
      "installation": "T0123456789",
      "cwd": "/home/dev/app",
      "target": {
        "host": "dev.example.com",
        "port": 22,
        "user": "dev",
        "identityFile": "/home/mikan/.ssh/acme_dev",
        "knownHostsFile": "/home/mikan/.ssh/acme_dev_hosts",
        "hostKeyAlias": "acme-dev"
      }
    }
  ]
}
```

Restart normally. The host reads the file once at startup. One target covers the entire DM, including threads. Neither messages nor the model can select it. Omit the file to leave SSH projects disabled. Invalid configuration blocks startup.

## Use and recovery

- Only a new plain message from the verified Slack DM owner can start work. Ask them to request `pwd`. The host checks the sender and installation at run time. For a channel handoff, the owner's **Start** in the DM counts as their message. Share the PR link manually.
- `file_share` uploads don't start work, even with a caption. Put the file in the project and send its path as text. Files admitted with an eligible plain message get temporary remote copies. After interruption, check for leftover `mikan-input-*` directories; requests with files or incomplete inputs are not replayed after restart.
- Use native accounts, not OpenConnector. `/pi-login forget <service>` still works; new links aren't available. Session View is read-only. Admin retains model settings and session links, not files or skills. No desktop, managed tools or credentials, sandbox limits, image generation, jobs, schedules, project skill discovery or MCP.
- If SSH fails, check the binding, key, reachability and directory. No local or OCI fallback. Recovery checks the original binding revision, including the host key. If unfinished work blocks startup, restore the original verified binding and resolve that work first. Never bypass the journal or repeat an uncertain write. Check remote effects and deliveries before restoring matched backups and binaries; never downgrade in place.
