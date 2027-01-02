---
title: Telegram adapter
description: Configure BotFather privacy, long polling, reply-scoped sessions, commands, files, and reply formats.
---

## Setup

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Keep BotFather privacy mode enabled unless another explicit integration needs ordinary group messages. Privacy mode limits group delivery; disabling it with `/setprivacy` does not make mikan respond to unaddressed messages.
3. Add the bot to each group and grant only the group/admin permissions needed to read and send messages or files.
4. Set the token and start mikan:

```bash
export TELEGRAM_BOT_TOKEN="..."
mikan /path/to/workspace
```

mikan uses long polling; no public Telegram webhook is required.

## Event sources and triggers

The adapter handles:

- private, group, and supergroup messages
- `/login`, `/session`, `/desktop`, `/model`, `/stop`, `/compact`, `/admin` — the command menu is registered from `src/adapters/commands/manifest.ts` through `setMyCommands`, so it never drifts from the shared inventory
- replies, photos, and documents

Private messages trigger directly. For ordinary group messages, mention the bot with `@username`, even in replies and topics. A reply alone does not trigger a run.

## Session rules

Group replies and forum topics use separate sessions without inheriting the main transcript.

| Scenario                        | Session identity                   |
| ------------------------------- | ---------------------------------- |
| Private chat or group top level | `chatId`                           |
| Group reply                     | `chatId:repliedMessageId`          |
| Forum topic                     | `chatId:topic-<message_thread_id>` |

In a private topic, a live DM request and its suggested replies use the topic session. Ordinary controls and older buttons without a topic identifier still use the main chat session. Both reply in the original topic. Tapping a suggestion does not grant personal account access.

## Replies and attachments

In groups, mikan sends Markdown as Telegram rich messages. Each part of a long reply stays in the original topic or replies to the same parent message. Private answers use plain text. After a disconnect, the same bot can resume unsent parts of a planned private answer. If a send was attempted but not confirmed, mikan does not resend it. Check the chat before repeating the request.

Inbound photos and documents are downloaded through Telegram's file API into the conversation office's `/workspace` directory as `attachment-<uuid>-<index>-<sanitized-name>`, through the same shared helper the other adapters use. Other media types such as voice, audio, video, stickers, and polls are not handled as equivalent inbound attachments.

## Stop behavior

`/stop` and text `stop` are handled before the normal trigger decision. mikan first targets the current scoped session; in a group, it can fall back to the only currently running scoped session when that choice is unambiguous.
