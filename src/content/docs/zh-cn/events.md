---
title: 事件
description: 通过 event tool 管理的调度代理运行的事件格式和处理流程。
---

告诉 Mikan 要做什么、时间、时区和是否重复。例如：“每周一到周五，台北时间 17:38 在这里提醒我发报告。”要改时间，直接请 Mikan 修改原来的提醒。如果不确定是否保存成功，先请它列出已有事件，避免重复创建。

绑定 [SSH 项目](/zh-cn/sandbox/ssh-projects/)的 Slack 私信不能运行定时任务。请在绑定前取消已有提醒，否则无法启动。

## 事件文件位于何处

事件记录存放在 host 端的 `~/.mikan/conversations/<office-key>/events/`，不在 workspace 内，也不会挂载进任何 sandbox。agent 只能通过 `event` tool 管理事件，而且只能接触当前 Office 自己的记录：其他 Office 的文件名会返回“not found”，`list` 只列出当前 Office 的事件，`create` 不会覆盖既有文件。删除记录会立即取消对应的 timer 或 cron。

请仅在升级前使用 1.8.x 版本运行 `mikan migrate`。2.0 已移除此命令。 [1.8.x → 2.0](/upgrade-2.0.0/#0-finish-state-migrations-on-18x)

## 事件类型

下面是普通 Office 事件文件的示例，不是工具参数。投递目标由主机填写。

### 立即

记录一创建就会入队。例如，代理可以在当前回合结束前安排后续工作。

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
  "thread": "1700000000.000001",
  "text": "Remind the team to post daily updates here.",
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

| 字段               | 说明                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| `platform`         | 目标 bot 平台，例如 `slack`。省略它会让文件在两个平台共用同一原始对话 id 时产生歧义            |
| `conversationId`   | 要发送到的原始平台频道或 DM ID——不是 office key                                                |
| `conversationKind` | `"shared"`（频道）或 `"direct"`（DM）                                                          |
| `thread`           | 讨论串、回复或话题的[会话](/zh-cn/sessions/)后缀（可选）。主机只记录后缀，不写入完整的会话键。 |
| `parentMessageId`  | 回复 Discord 消息时，主机会将后缀存入此字段，而非 `thread`。                                   |
| `userId`           | 请求者的平台用户 ID，不是账户授权凭据。                                                        |

## 会话绑定

Office 的立即、单次和周期事件都在创建时所在的私信、频道、讨论串或话题中与人的消息一起排队，逐个执行并原地回复。会话繁忙时，提醒可能延迟；生成长报告也可能让下一条消息多等一会儿。

事件是系统通知，不以你的名义发言。它会读取会话历史并将结果留在其中，但不会继承上一位发言者的个人工具。命令仍可使用整台计算机已有的权限。

个人定时任务也用同一个 `event` 工具管理。即使在私信中，默认创建的也是 Office 事件。若任务需要你的个人账号，请在已验证身份的私信中说明。Mikan 会用 `personal: true` 创建单次或周期任务。主机会核实所有者身份，并通过个人回合日志投递。用 `update` 修改个人任务时，所有者和投递目标不变，旧版创建的任务也一样。修改 Office 事件不会把它变成个人任务。

修改或取消个人定时任务时，请由本人回到原私信或消息串操作。再次修改前，请先列出任务以取得当前文件名。

## 话题目标

想在哪里收到提醒，就在那里提出请求。主机会自动为 `event` 工具填写投递目标。在别处编辑提醒不会改变投递目标。若要移动，请先取消，再到目标会话重新创建。

没有 `thread` 的旧文件仍投递到顶层。可以用 `history` 查看过去单独运行的周期事件。

## 生命周期

以下规则适用于 Office 事件。对于个人周期任务，Mikan 会在重启后通知你停机期间错过的次数，不会补跑。

- 立即和单次事件在队列接受时删除记录，不等到回复送达。入队失败或结果不明时，先查看日志并核实结果再决定是否重新安排。
- mikan 停止期间到期的单次事件，会在 mikan 启动时补触发，晚到但不会丢失。
- 周期事件记录会保留，使用 `event` 工具取消。

## 防抖

编写发送立即事件的脚本（如电子邮件监视器或 webhook 处理程序）时，请进行防抖。在一个时间窗口内收集事件并发送一个摘要事件，而不是每个项目发送一个事件。
