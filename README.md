<p align="center">
  <img src="src/content/docs/assets/mikan-hero.png" alt="mikan — your team's AI coding agent, in chat" width="100%">
</p>

# <img src="src/content/docs/assets/mikan-logo.png" alt="" width="44" align="top"> @geminixiang/mikan

[![npm version](https://img.shields.io/npm/v/@geminixiang/mikan.svg)](https://www.npmjs.com/package/@geminixiang/mikan)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Self-hosted AI coding agent that works in your team's chat.

- **Your computer and account in DMs** — a direct conversation has its own workspace, sandbox, and memory. Link a personal account in your DM; channels do not get your linked credentials.
- **Shared computers in channels** — by default, a channel reads through access an operator bound to it, such as a read-only GitHub App. In Slack, work that needs your GitHub account can continue in your DM after you press **Start** there. You choose whether to post the resulting pull request back.
- **Where your team already talks** — Slack, Telegram, Discord, and GitHub (experimental).
- **Real tools, contained** — commands run in an OCI sandbox. Supported personal account actions go through OpenConnector.

## Architecture

mikan keeps the chat record, agent session, and execution runtime separate:

[![mikan architecture — runtime ownership, pi-durable sessions, authorized execution, and response delivery](src/content/docs/assets/architecture.svg)](docs/architecture.md)

See the [architecture overview](docs/architecture.md) for data flow and isolation boundaries.

- **Conversation office** is the unit everything else hangs off: one conversation's working area plus its own sandbox runtime. An office is identified by its platform and raw conversation id, and its directory is named by an office key (`v1-<platform>-<readable-id>-<hash>`), so two platforms can never collide on the same raw id.
- **Chat history** is host-only: `conversations/<officeKey>/log.jsonl` next to `sessions.db` under the state directory. Attachments and work files stay in the sandbox. [Move legacy logs offline before upgrading](src/content/docs/upgrade-2.0.0.md#host-history-cutover).
- **Session orchestration** turns platform events into agent runs, handles top-level/thread scopes, and persists agent sessions in one host-only SQLite `sessions.db` per office under the State dir.
- **mikan agent harness** (`src/harness/`, built on pi-durable and pi-ai) owns run preparation, authorized prompts/tools, response presentation, and native Pi session integration. Pi handles the model/tool loop, persistence, compaction, retries, and cancellation.
- **Sandbox runtime** runs tool commands in managed containers.
- **Vault** binds personal OpenConnector connections to the DM owner without exposing linked tokens as sandbox environment variables or files.

Run `mikan office storage` as the local installation owner to see which conversations have the largest chat and session files. It reads the registry and file metadata, not message bodies or SQLite contents. `mikan office list` maps office keys back to platform IDs.

For session IDs, creation times and verified fork relationships run `mikan office sessions <office-key>` or omit the key for all registered conversations. Unlike `storage`, this takes temporary private copies of complete databases, one at a time. Use a trusted host temp directory with free space. It does not start a harness, run recovery or print transcripts.

## Features

- **Multi-platform** — Slack, Telegram, Discord, and GitHub (experimental) adapters
- **Concurrent conversations** — Slack threads, Discord replies/threads, and Telegram reply chains have their own context within the same office
- **Conversation offices** — one office directory and one sandbox runtime per conversation
- **Execution** — managed containers on nerdctl, Podman or Docker by default; optionally [use an existing project over SSH in a Slack DM](src/content/docs/sandbox/ssh-projects.md) without Radius or a synchronized checkout
- **Personal accounts** — run `/pi-login` in Slack or `/login` elsewhere in your DM to link a supported account when OpenConnector is configured
- **Web session viewer** — inspect the bound session and, where enabled, send a message without inheriting the link issuer’s personal accounts
- **Persistent memory** — workspace-level and per-office `MEMORY.md`
- **Skills** — add `SKILL.md` instructions and optional scripts under `skills/`
- **Events** — ask for an immediate follow-up, one-time reminder or recurring report in the [same conversation or thread](src/content/docs/events.md)
- **Multi-provider** — any provider/model supported by `pi-ai`

## Quick Start

For a new installation, you need `Node.js >=24.15.0` and Docker, Podman or nerdctl. On Linux use a rootless engine under your account. [OpenConnector](https://geminixiang.github.io/sandbox/vault/) and [PM2](https://geminixiang.github.io/deployment/) are optional.

Follow the [version-matched quickstart](https://geminixiang.github.io/quickstart/). Get a chat bot token and model key first, then run `mikan onboard` in a terminal. Use the start command it prints on every restart. With the recommended image:

```bash
mikan --env-file ~/.mikan/mikan.env --sandbox=oci
```

Wait for the workspace write/read check and bot startup, then send a DM.

Upgrading from 1.8? Run `mikan migrate` on 1.8.x and follow the [upgrade guide](https://geminixiang.github.io/upgrade-2.0.0/) before installing or starting 2.0.

## Platforms

- **Slack** — create a Socket Mode app using [src/content/docs/slack-bot-minimal-guide.md](src/content/docs/slack-bot-minimal-guide.md). The bot responds when `@mentioned` in channels and to all DMs.
- **Telegram** — create a bot via [@BotFather](https://t.me/BotFather). The bot responds to private messages, `@mention`, and reply chains in groups.
- **Discord** — create an application in the [Discord Developer Portal](https://discord.com/developers/applications), enable **Message Content Intent**, and invite it with message/file permissions.
- **GitHub (experimental)** — bind a regular GitHub account with a fine-grained PAT, point an organization webhook at `<LINK_URL>/github/webhook`, and list the repositories mikan answers in. People mention, assign, and request reviews from it like a teammate; one issue or PR is one conversation. See [src/content/docs/platform-adapters/github.md](src/content/docs/platform-adapters/github.md).

Each conversation keeps its main session. Threads and replies are side branches, not new computers. See [src/content/docs/sessions.mdx](src/content/docs/sessions.mdx).

## Sandbox

mikan runs tools in the `oci` sandbox and keeps each conversation's files separate. `mikan onboard` sets it up.

`oci` is the only sandbox and the default when no `--sandbox` flag is given.

On managed computers, tools start in `/workspace`, the writable directory for this conversation and its threads. Shared memory and skills are mounted read-only at `/shared/MEMORY.md` and `/shared/skills/`. Conversations cannot read each other's files; attach a file to share it.

For routing, mounts, vault behavior, and managed container details, see [src/content/docs/sandbox.mdx](src/content/docs/sandbox.mdx).

## Conversation continuity

One platform conversation has one active main session and one managed computer. Threads branch the conversation, not the filesystem. Only a DM thread under a verified, confirmed reply can inherit Pi context up to that answer. Other chat threads use their own history. GitHub review threads stay in the pull request session. Separate DMs, channels and platforms stay separate. Host-authorized mount or access changes may require replacing a container; running processes are not guaranteed to survive replacement.

Mikan no longer drops eligible chat history by age or message count. Pi Durable compacts the model context automatically; use `/compact` (`/pi-compact` in Slack) to request a summary. This does not erase the transcript. Existing reset boundaries are honored.

If you tested cross-platform computer linking, see [the upgrade notes](src/content/docs/upgrade-2.0.0.md) before updating. Personal service login is unrelated.

## Chat commands

| Command                                          | Purpose                                                   |
| ------------------------------------------------ | --------------------------------------------------------- |
| `/login` / `/pi-login`                           | Link a personal account in your DM (`/pi-login` in Slack) |
| `session` / `/session`                           | Open the current session; keep the link private           |
| `/compact` / `/pi-compact`                       | Summarize older messages to free up context               |
| `/model` / `/pi-model provider/model[:thinking]` | Switch the LLM for the current conversation               |
| `/pi-auto-reply <on\|off\|jev>`                  | Set mention-free replies for the current Slack channel    |
| `/admin` / `/pi-admin`                           | Manage only the current DM                                |
| `stop` / `/stop`                                 | Stop the current run (works on every platform)            |

`session` and `stop` also work without a leading slash. See [src/content/docs/commands.mdx](src/content/docs/commands.mdx) for the full command reference and web session viewer setup.

## More docs

- [Configuration](src/content/docs/configuration.md)
- [Events](src/content/docs/events.md)
- [Skills](src/content/docs/skills.md)
- [Deployment](src/content/docs/deployment.mdx)
- [Development](src/content/docs/development.md)
- [Sandbox](src/content/docs/sandbox.mdx)

## Contributing

PRs welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup, commit style, and the testing checklist. Bug reports and feature requests go through the GitHub issue templates.

## License

MIT — see [LICENSE](LICENSE).
