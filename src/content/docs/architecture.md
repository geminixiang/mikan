---
title: mikan architecture
description: Learn how mikan connects platform adapters, conversation offices, sessions, agent, sandbox, vault, and web portals.
---

![mikan system architecture](./assets/architecture.svg)

The diagram and managed features below describe the OCI default. For a Slack DM bound to an [SSH project](/sandbox/ssh-projects/), the host keeps identity checks, sessions and delivery. Pi Env runs file and shell tools on the remote computer without host mounts or linked accounts.

## From a message to a reply

1. A [platform adapter](/platform-adapters/) receives a Slack, Discord or Telegram event, or an experimental GitHub webhook. The host verifies the sender, installation and route. The journal identifies the work independently of the conversation.
2. The runtime selects the Office and queues the turn by session. The host binds authorized tools to this turn. Copying the text cannot grant access.
3. Pi Durable runs the model and tools. Pi Env performs file and shell operations on the Office computer. For a [linked account](/sandbox/vault/), the host brokers access through OpenConnector. Channels never inherit a member’s linked account.
4. The adapter delivers to the original destination. Model completion and platform acknowledgement are separate. Check the remote result. Never repeat a write while its outcome is unknown.

## What persists?

Each Office has a main [session](/sessions/) and one managed computer. Threads share files, not automatic transcript updates. Only a verified DM thread can fork at a confirmed reply. [Office events](/events/) share the history and queue of the session that created them, not the permissions of the last speaker. `start_job` runs commands in disposable containers. GitHub review threads stay in the pull request session.

In a verified Slack DM, `uv` and `npm` run on the same persistent computer as your project. While Google Cloud is linked for [Artifact Registry](/sandbox/vault/#artifact-registry-in-slack-dms), every process there, including build hooks and background processes, can read packages from operator-approved repositories. The computer never receives your Google OAuth tokens.

With separate [Google Cloud MCP](/oauth/google-cloud-sdk/#google-cloud-mcp) consent, the agent can use operator-enabled tools in your live Slack DM, including writes allowed by IAM. This does not sign in programs on the computer.

The writable folder is `/workspace`. Other Offices are not mounted. Only shared memory and skills are visible under `/shared`, read-only. Settings, transcripts and managed credentials stay on the host. Use `mikan office list` to identify an Office; back up its files and host state together.

[Sessions](/sessions/) · [Skills](/skills/) · [Office settings](/configuration/) · [Interfaces](/core-interfaces/)
