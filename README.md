<p align="center">
  <img src="src/content/docs/assets/mikan-hero.png" alt="mikan — your team's AI coding agent, in chat" width="100%">
</p>

# <img src="src/content/docs/assets/mikan-logo.png" alt="" width="44" align="top"> @geminixiang/mikan

[![npm version](https://img.shields.io/npm/v/@geminixiang/mikan.svg)](https://www.npmjs.com/package/@geminixiang/mikan)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Self-hosted AI coding agent that works in your team's chat.

- **Personal space in DMs** — a direct conversation has its own workspace, sandbox, and memory. Link a personal account in your DM; channels do not get your linked credentials.
- **Where your team already talks** — Slack, Telegram, Discord, and GitHub (experimental).
- **Real tools, contained** — commands run in an OCI sandbox. Supported personal account actions go through OpenConnector.

## Architecture

mikan keeps the chat record, agent session, and execution runtime separate:

[![mikan architecture — runtime ownership, pi-durable sessions, authorized execution, and response delivery](src/content/docs/assets/architecture.png)](docs/architecture.html)

[Download the HTML/SVG source](docs/architecture.html) to view the full architecture diagram locally.

- **Conversation office** is the unit everything else hangs off: one conversation's working area plus its own sandbox runtime. An office is identified by its platform and raw conversation id, and its directory is named by an office key (`v1-<platform>-<readable-id>-<hash>`), so two platforms can never collide on the same raw id.
- **Chat / conversation data** is the platform-facing record: `log.jsonl`, attachments, and conversation files.
- **Session orchestration** turns platform events into agent runs, handles top-level/thread scopes, and persists agent sessions in one host-only SQLite `sessions.db` per office under the State dir.
- **mikan agent harness** (`src/harness/`, built on pi-durable and pi-ai) owns run preparation, authorized prompts/tools, response presentation, and native Pi session integration. Pi handles the model/tool loop, persistence, compaction, retries, and cancellation.
- **Sandbox runtime** runs tool commands in managed containers.
- **Vault** binds personal OpenConnector connections to the DM owner without exposing linked tokens as sandbox environment variables or files.

## Features

- **Multi-platform** — Slack, Telegram, Discord, and GitHub (experimental) adapters
- **Concurrent conversations** — Slack threads, Discord replies/threads, and Telegram reply chains run as independent sessions
- **Conversation offices** — one office directory and one sandbox runtime per conversation, with public/private visibility derived from the platform conversation type
- **Sandbox execution** — one managed container per conversation office, on nerdctl, Podman, or Docker
- **Personal accounts** — run `/login` in your DM to link a supported account when OpenConnector is configured
- **Web session viewer** — read-only web view of the current session via `session` / `/session`
- **Persistent memory** — workspace-level and per-office `MEMORY.md`
- **Skills** — drop CLI tools into `skills/`
- **Events** — the agent schedules one-shot or recurring runs with its `event` tool
- **Multi-provider** — any provider/model supported by `pi-ai`

## Quick Start

You need Node.js 24.15 or later and a container engine: nerdctl, Podman, or Docker.

```bash
npm i -g @geminixiang/mikan pm2
mikan onboard                                  # pick a chat platform, a model, and a sandbox image
pm2 start ~/.mikan/ecosystem.config.cjs && pm2 save
```

That's it: `@mention` the bot in a channel or send it a DM. mikan pulls the sandbox image when it starts, and pulls the matching image again after each upgrade; the recommended image is about 900 MB, so the first start takes a few minutes. Run `pm2 startup` once if mikan should start on boot.

OpenConnector is optional. Chat, workspace files and reminders work without it. To link accounts in DMs, see [Personal accounts](src/content/docs/sandbox/vault.md).

Everything lives in `~/.mikan`: `settings.json` for behavior (model, sandbox limits, reply modes), `mikan.env` for secrets and platform tokens, and `ecosystem.config.cjs` for process supervision. To add another platform later, put its tokens in `mikan.env` and run `pm2 reload ~/.mikan/ecosystem.config.cjs` so pm2 rereads the file; `mikan env` lists every variable mikan reads.

For 2.0, run `mikan migrate` on 1.8.x before upgrading. Follow the [2.0 upgrade guide](src/content/docs/upgrade-2.0.0.md) before installing or starting 2.0.

## Platforms

- **Slack** — create a Socket Mode app using [src/content/docs/slack-bot-minimal-guide.md](src/content/docs/slack-bot-minimal-guide.md). The bot responds when `@mentioned` in channels and to all DMs.
- **Telegram** — create a bot via [@BotFather](https://t.me/BotFather). The bot responds to private messages, `@mention`, and reply chains in groups.
- **Discord** — create an application in the [Discord Developer Portal](https://discord.com/developers/applications), enable **Message Content Intent**, and invite it with message/file permissions.
- **GitHub (experimental)** — bind a regular GitHub account with a fine-grained PAT, point an organization webhook at `<LINK_URL>/github/webhook`, and list the repositories mikan answers in. People mention, assign, and request reviews from it like a teammate; one issue or PR is one conversation. See [src/content/docs/platform-adapters/github.md](src/content/docs/platform-adapters/github.md).

Slack threads, Discord replies/threads, and Telegram reply chains are mapped to independent session scopes. See [src/content/docs/sessions.mdx](src/content/docs/sessions.mdx).

## Sandbox

mikan runs tools in the `oci` sandbox and enforces office visibility. `mikan onboard` sets it up.

`host` (run directly on the machine) and `container:<name>` (one shared, existing container) were removed in 1.6.0; `oci` is the only sandbox, and mikan uses it when no `--sandbox` flag is given.

Other conversations can read eligible public workspaces through read-only snapshots under `/workspace/public/`. Snapshots are taken when work starts; later edits appear only to new work. Private offices are not shared.

For routing, mounts, vault behavior, and managed container details, see [src/content/docs/sandbox.mdx](src/content/docs/sandbox.mdx).

## Chat commands

| Command                                          | Purpose                                                |
| ------------------------------------------------ | ------------------------------------------------------ |
| `/login` / `/pi-login`                           | Link a personal account from your DM                   |
| `session` / `/session`                           | Open a read-only web view of the current session       |
| `/new` / `/pi-new`                               | Reset the current session                              |
| `/compact` / `/pi-compact`                       | Summarize older messages to free up context            |
| `/model` / `/pi-model provider/model[:thinking]` | Switch the LLM for the current conversation            |
| `/pi-auto-reply <on\|off\|jev>`                  | Set mention-free replies for the current Slack channel |
| `/admin` / `/pi-admin`                           | Manage only the current DM                             |
| `stop` / `/stop`                                 | Stop the current run (works on every platform)         |

`session` is the only command accepted without a leading slash. See [src/content/docs/commands.mdx](src/content/docs/commands.mdx) for the full command reference and web session viewer setup.

## More docs

- [Configuration](src/content/docs/configuration.md)
- [Events](src/content/docs/events.md)
- [Skills](src/content/docs/skills.md)
- [Deployment](src/content/docs/deployment.mdx)
- [Development](src/content/docs/development.md)
- [Sandbox](src/content/docs/sandbox.mdx)

## Development

```bash
npm install && npm run build
npm run dev
npm test
npm run lint
npm run fmt:check
npm run build
```

See [src/content/docs/development.md](src/content/docs/development.md) for E2E tests.

## Contributing

PRs welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup, commit style, and the testing checklist. Bug reports and feature requests go through the GitHub issue templates.

## License

MIT — see [LICENSE](LICENSE).
