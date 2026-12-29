---
title: Telegram 适配器
description: 配置 BotFather 隐私、long polling、回复范围会话、命令、文件和 回复格式。
---

## 设置

1. 使用 [@BotFather](https://t.me/BotFather) 创建 bot 并复制其 token。
2. 决定 bot 是否必须接收普通群组消息。BotFather 隐私模式通常将群组投递限制为命令、提及和对 bot 的回复。只有群组范围的自动回复规则需要更广泛的输入时，才使用 `/setprivacy` 禁用隐私模式。
3. 将 bot 添加到每个群组，并只授予读取和发送消息或文件所需的群组/管理员权限。
4. 设置 token 并启动 mikan：

```bash
export TELEGRAM_BOT_TOKEN="..."
mikan /path/to/workspace
```

mikan 使用 long polling；不需要公开 Telegram webhook。

## 事件来源和触发方式

适配器处理：

- 私聊、群组和超级群组消息
- `/login`、`/session`、`/stop` 和 `/model`——命令菜单通过 `setMyCommands` 从 `src/adapters/commands/manifest.ts` 注册，因此绝不会与共享清单产生偏离
- 回复、照片和文档

私聊消息会直接触发。群组消息需要命令、提及、回复上下文或匹配的自动回复策略。Telegram 必须先将消息投递给 bot；隐私模式可能会阻止自动回复规则看到普通群组流量。

## 会话规则

群组回复和论坛话题是同一聊天中的分支。

| 场景           | 会话身份                           |
| -------------- | ---------------------------------- |
| 私聊或群组顶层 | `chatId`                           |
| 群组回复       | `chatId:repliedMessageId`          |
| 论坛话题       | `chatId:topic-<message_thread_id>` |

## 回复和附件

群组回复使用 Telegram 富文本消息呈现 Markdown。长回复拆分后，每一部分都发到原话题或回复同一条父消息。私聊回复使用纯文本。断线后，同一个机器人重新连接时可以继续发送已规划的私聊回复中尚未发送的部分。尝试发送但未获确认的部分不会重发。再次提出请求前，请先检查聊天记录。

入站照片和文档通过 Telegram 文件 API，以 `attachment-<uuid>-<index>-<sanitized-name>` 的形式下载到该对话办公室的 `/workspace` 目录，使用的是与其他适配器相同的共享辅助函数。语音、音频、视频、贴纸和 poll 等其他媒体类型不会作为等效入站附件处理。

## 停止行为

`/stop` 和文本 `stop` 会在正常触发判断前处理。mikan 首先以当前限定范围的会话为目标；在群组中，如果只有一个当前运行的限定范围会话，也可以明确回退到该会话。
