---
title: GitHub OAuth setup
description: Create a GitHub OAuth App so mikan /login can store and inject GitHub credentials.
sidebar:
  order: 1
  label: GitHub
---

## 1. Create a GitHub OAuth App

In GitHub, go to:

```text
Settings → Developer settings → OAuth Apps → New OAuth App
```

Fill in:

- Application name: for example `mikan`
- Homepage URL: your `LINK_URL`
- Authorization callback URL: `<LINK_URL>/oauth/callback`

Example:

```text
LINK_URL=https://mikan.example.com
Callback URL=https://mikan.example.com/oauth/callback
```

## 2. Set environment variables

```bash
export LINK_URL="https://mikan.example.com"
export GITHUB_OAUTH_CLIENT_ID="<client-id>"
export GITHUB_OAUTH_CLIENT_SECRET="<client-secret>"
```

If `LINK_PORT` is not set, mikan listens on `8181` by default when `LINK_URL` exists.

## 3. Start mikan

```bash
mikan --sandbox=oci:mikan-sandbox:tools /path/to/workspace
```

Or:

```bash
mikan --sandbox=oci:ubuntu:24.04 /path/to/workspace
```

## 4. Use `/login`

In a DM with the bot, type:

```text
/login
```

Open the link returned by mikan and choose GitHub OAuth.

After success, mikan writes the token into the corresponding vault's `env`, including:

```text
GITHUB_OAUTH_ACCESS_TOKEN
GH_TOKEN
```

mikan injects these env vars into later tool runs.

These are the credentials of the person who logged in, and they are meant to reach the sandbox — the agent runs `gh` and `git` as that person. Note that this is separate from mikan's own GitHub App identity used by the [GitHub adapter](/platform-adapters/github/), whose tokens stay host-side and never enter a runtime.

A GitHub account you link through GitHub OAuth in a DM follows your own messages: when you ask mikan with a message in a DM, a channel, or a thread, `gh` and `git` use your token, as long as the bot already has a DM with you (on Discord, one it has seen since it last started; message it in DM again if your channel runs fall back). Session links, buttons, and slash commands never use it. Every other run gets only the deployment's shared GitHub token (the `sandbox.defaultSharedVault` profile), which is usually read-only, or none. The login page stores GitHub tokens no other way: it refuses pasted GitHub tokens and GitHub sign-in for any vault but your own DM, and `/login copy` skips GitHub keys. No other key from your DM vault leaves it. Runs without a human sender, such as scheduled events and background-job notices, never use your login. To unlink, send `/login forget github` in the DM, then revoke mikan under GitHub Settings → Applications. Logins made before this behavior existed stop working until you run `/login` again. See [ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-github-credentials-follow-the-sender.md).

## Scopes

Default GitHub OAuth scopes:

```text
repo read:user user:email read:org gist
```

Override them with an environment variable:

```bash
export GITHUB_OAUTH_SCOPES="repo read:user user:email read:org gist workflow"
```

Only add scopes you actually need. Higher-privilege scopes increase risk if credentials leak.
