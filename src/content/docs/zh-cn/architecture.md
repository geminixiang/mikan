---
title: mikan 架构
description: 了解 mikan 如何连接平台适配器、对话办公室、会话、代理、沙箱、vault 和 Web portal。
---

![mikan 系统架构](../assets/architecture.svg)

## 从消息到回复

1. [平台适配器](/zh-cn/platform-adapters/)接收 Slack、Discord、Telegram 事件或实验性 GitHub webhook。主机验证来源、发送者和目的地。工作日志单独标识每个请求，不把整个对话当成同一项工作。
2. Runtime 选择 Office，按会话排队。主机只为当前工作绑定获准工具，复制消息不会复制权限。
3. Pi Durable 负责模型与工具执行。Pi Env 在 Office 计算机上操作文件、执行命令。主机通过 OpenConnector 代理[已连接的账号](/zh-cn/sandbox/vault/)，频道不继承成员的个人连接。
4. 回复发回原目的地。模型完成不代表平台已确认收件。写入结果不明时先核对远端状态，不要重发。

## 哪些数据会保留？

每个 Office 有一个主[会话](/zh-cn/sessions/)和一台持久计算机。话题共享文件，不自动同步所有聊天记录。只有经过验证的私信话题能从已确认的回复处分支。每次非个人周期[通知](/zh-cn/events/)使用新会话。后台任务与批准的私有依赖安装使用临时容器。 GitHub 代码审查话题沿用该 PR 的会话。

`/workspace` 可读写，不挂载其他 Office。`/shared` 下只提供只读共享记忆和技能。配置、会话记录与托管凭证留在主机上。使用 `mikan office list` 查询 Office，备份时一起保存主机状态和工作文件。

[会话](/zh-cn/sessions/) · [技能](/zh-cn/skills/) · [配置](/zh-cn/configuration/) · [核心接口](/zh-cn/core-interfaces/)
