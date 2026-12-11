---
title: Vault
description: How mikan stores credentials and gives each run the shared profile overlaid by the sender's own credentials.
---

## State directory and vault location

The state directory is:

```text
~/.mikan/
```

Important contents include:

```text
~/.mikan/
├── settings.json
├── conversations/
│   └── <office-key>/
│       └── settings.json
└── vaults/
    ├── <office-key>/          # a person's credentials, in their DM office
    ├── shared/<name>/         # shared profiles, edited only on the host
    └── extensions/           # legacy reserved namespace; never loaded or mounted
```

The global settings file is at `~/.mikan/settings.json`. Conversation overrides are host-only at `~/.mikan/conversations/<office-key>/settings.json`. A legacy `<working-directory>/<conversationId>/settings.json` is migrated once, then ignored — conversation directories are mounted read-write into the sandbox, so settings deliberately live outside them.

At startup, mikan refuses a `~/.mikan` that is world-writable or not owned by the current user. Newly created state/vault directories and credential files use private modes, but an existing group/world-readable state directory is not automatically tightened; use `chmod 0700 ~/.mikan`.

## One rule for every credential

Credentials follow the sender ([ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-credentials-follow-the-sender.md)). mikan groups keys by service in one table: GitHub, Google Workspace CLI, Google Cloud SDK, Sentry, OpenAI, Anthropic, Gemini, OpenRouter, Vercel, and Cloudflare. Any other key is a service of its own. For every service, a run gets exactly one source:

1. **Your own credential**, when your own message started the run and you linked that service with `/login` in a direct message to the bot. It is stored in your DM's vault with a signed marker, and it applies in DMs, channels, and threads once the bot has a DM with you.
2. **The shared profile**, otherwise: the profile named by `sandbox.defaultSharedVault` under `vaults/shared/`. Operators edit it on the host and keep it least-privilege. Open-trigger surfaces never get it.
3. **Nothing**, otherwise.

Session links, buttons, slash commands, schedules, job notices, app-posted Slack messages, and messages answered from history use only the shared profile. A conversation's own vault supplies nothing.

A vault holds an `env` file (`KEY=value`) and, for file credentials, their files (`gws.json`, `gcloud-adc.json`). For a run, mikan passes the selected env values and copies the selected files into the sandbox, pointing the service's env keys (for example `GOOGLE_APPLICATION_CREDENTIALS`) at them: your own files under `/run/mikan/credentials/<run>/`, removed when the run ends, and shared files under `/run/mikan/credentials/shared/`, kept in step with the shared profile. Vault directories are never mounted.

A run that uses your own credentials runs in a sandbox container for you and this conversation, so other people's processes, including their background jobs, cannot read them. That container still works in the conversation's shared workspace: a script, build file, or skill that someone else here wrote can run in it with your credentials. Use your own credentials in a conversation only with people you would trust with them; in your DM with the bot, only you write the workspace. Background jobs always run in the conversation's container with the shared credentials, read when the job starts, so work that must act as you belongs in a normal run. Stop a job with `touch <job dir>/stop`.

Platform bot tokens and other daemon secrets never reach the sandbox. A conversation's sandbox is shared by everyone who talks there, so a credential in a run's environment is visible to that run's tools: keep shared credentials least-privilege, and remove your own with `/login forget <service>` plus revoking mikan's access at the source.

The office key is derived by hashing the platform name together with the platform's raw conversation id, so two platforms that share a raw id cannot resolve each other's credentials.

## `/pi-login`

In a DM / private message, run:

```text
/pi-login
```

`/login` is accepted as the same command; Slack registers the `/pi-` spelling.

mikan creates a 15-minute onboarding link to your own credentials. In the web page you can store API keys for the listed services or any other key, and sign in with GitHub, Google Cloud SDK, or Google Workspace CLI. `/login forget <service or KEY>` removes one again.

The command only works in DMs / private messages so other people in shared channels cannot obtain a credential onboarding link. The link is a bearer capability and is consumed once a credential write or OAuth callback completes — see [Portal auth and capability model](/portal-auth-model/).

## Enable the link server

For production deployments, set the public URL:

```bash
export LINK_URL="https://mikan.example.com"
```

If `LINK_PORT` is not set, mikan defaults to port `8181` when `LINK_URL` exists.

You can also set it explicitly:

```bash
export LINK_PORT=8181
```

For local testing, you can set only:

```bash
export LINK_PORT=8181
```

The `/login` link will then use:

```text
http://localhost:8181
```

OAuth callback URL is:

```text
<LINK_URL>/oauth/callback
```
