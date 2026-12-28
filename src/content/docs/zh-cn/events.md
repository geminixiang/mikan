---
title: 事件
description: 通过 event tool 管理的调度代理运行的事件格式和处理流程。
---

## 事件文件位于何处

事件记录存放在 host 端的 `~/.mikan/conversations/<office-key>/events/`，不在 workspace 内，也不会挂载进任何 sandbox。agent 只能通过 `event` tool 管理事件，而且只能接触当前 Office 自己的记录：其他 Office 的文件名会返回“not found”，`list` 只列出当前 Office 的事件，`create` 不会覆盖既有文件。删除记录会立即取消对应的 timer 或 cron。

请仅在升级前使用 1.8.x 版本运行 `mikan migrate`。2.0 已移除此命令。 [1.8.x → 2.0](/upgrade-2.0.0/#0-finish-state-migrations-on-18x)

## 事件类型

### 立即

记录一创建就会执行，例如 agent 在回合结束时为自己安排的后续工作。

```json
{
  "type": "immediate",
  "platform": "slack",
  "conversationId": "C123",
  "conversationKind": "shared",
  "userId": "U123",
  "text": "New GitHub issue opened"
}
```

### 单次

在指定时间触发一次。适用于提醒和未来回调。

```json
{
  "type": "one-shot",
  "platform": "slack",
  "conversationId": "C123",
  "conversationKind": "shared",
  "userId": "U123",
  "text": "Remind Mario about dentist",
  "at": "2025-12-15T09:00:00+01:00"
}
```

`at` 必须是以 `Z` 或明确的 `±HH:MM` UTC 偏移量结尾的 ISO 8601 时间戳。

### 周期性

按 cron 计划触发。文件会一直保留，直到被删除。

```json
{
  "type": "periodic",
  "platform": "slack",
  "conversationId": "C123",
  "conversationKind": "shared",
  "userId": "U123",
  "text": "Check inbox and summarize",
  "schedule": "0 9 * * 1-5",
  "timezone": "Asia/Taipei"
}
```

Cron 格式：`minute hour day-of-month month day-of-week`

常见计划：

- `0 9 * * *` — 每天 09:00
- `0 9 * * 1-5` — 工作日 09:00
- `0 0 1 * *` — 每月第一天午夜

## 路由字段

每个事件文件都必须包含 `type`、`conversationId` 和 `text`；其余字段是可选的，而各类型专属字段（`at`、`schedule` + `timezone`）在其自身类型下是必需的。`src/events/index.ts` 拥有该 schema——每个读取方和写入方都经过它的解析器和构建器。

| 字段               | 说明                                                                                |
| ------------------ | ----------------------------------------------------------------------------------- |
| `platform`         | 目标 bot 平台，例如 `slack`。省略它会让文件在两个平台共用同一原始对话 id 时产生歧义 |
| `conversationId`   | 要发送到的原始平台频道或 DM ID——不是 office key                                     |
| `conversationKind` | `"shared"`（频道）或 `"direct"`（DM）                                               |
| `userId`           | 请求者的平台用户 ID，不是账户授权凭据。                                             |

## 会话绑定

事件文本应自成一体。办公室调度器在主会话中运行立即和单次事件。周期事件每次使用新的会话和队列，但共用办公室的电脑和文件。`event-run-` 开头的后缀不代表平台话题。个人私信日程单独处理。

## 话题目标

事件作为顶层消息投递，不应埋在旧话题或回复链中。

代理的 `event` 工具会自动填充路由字段。请使用该工具，而不要手写 JSON。

## 生命周期

- 立即和单次事件在队列接受时删除记录，不等到回复送达。入队失败或结果不明时，先查看日志并核实结果再决定是否重新安排。
- mikan 停止期间到期的单次事件，会在 mikan 启动时补触发，晚到但不会丢失。
- 周期事件记录会保留，使用 `event` 工具取消。

## 防抖

编写发送立即事件的脚本（如电子邮件监视器或 webhook 处理程序）时，请进行防抖。在一个时间窗口内收集事件并发送一个摘要事件，而不是每个项目发送一个事件。
