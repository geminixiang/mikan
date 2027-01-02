---
title: mikan 架构
description: 了解 mikan 如何连接平台适配器、对话办公室、会话、代理、沙箱、vault 和 Web portal。
---

![mikan 系统架构](../assets/architecture.svg)

图示和下文的托管功能适用于默认 OCI 配置。绑定 [SSH 项目](/zh-cn/sandbox/ssh-projects/)的 Slack 私信仍由主机负责身份验证、会话和投递。Pi Env 在远程计算机上操作文件、执行命令，不挂载主机目录或使用关联账号。

## 从消息到回复

1. [平台适配器](/zh-cn/platform-adapters/)接收 Slack、Discord、Telegram 事件或实验性 GitHub webhook。主机验证来源、发送者和目的地。工作日志单独标识每个请求，不把整个对话当成同一项工作。
2. Runtime 选择 Office，按会话排队。主机只为当前工作绑定获准工具，复制消息不会复制权限。
3. Pi Durable 负责模型与工具执行。Pi Env 在 Office 计算机上操作文件、执行命令。主机通过 OpenConnector 代理[已连接的账号](/zh-cn/sandbox/vault/)，频道不继承成员的个人连接。
4. 回复发回原目的地。模型完成不代表平台已确认收件。写入结果不明时先核对远端状态，不要重发。

## 哪些数据会保留？

每个 Office 有一个主[会话](/zh-cn/sessions/)和一台持久计算机。话题共享文件，不自动同步所有聊天记录。只有经过验证的私信话题能从已确认的回复处分支。[Office 事件](/zh-cn/events/)沿用创建时所在会话的历史和队列，不继承上一位发言者的权限。`start_job` 在临时容器中运行命令。GitHub 代码审查话题沿用该 PR 的会话。

在经过身份验证的 Slack 私信中，`uv` 和 `npm` 直接在存放项目的那台计算机上运行。关联 Google Cloud 以访问 [Artifact Registry](/zh-cn/sandbox/vault/#artifact-registry) 后，只要关联还有效，这台计算机上的所有进程（包括构建钩子和后台进程）都能从管理员允许的仓库读取软件包。Google OAuth 令牌不会传给这台计算机。

单独授权 [Google Cloud MCP](/zh-cn/oauth/google-cloud-sdk/#google-cloud-mcp) 后，智能体处理你在 Slack 私信中发来的实时消息时可使用管理员启用的工具，包括 IAM 允许的写入操作。此授权不会让计算机上的程序登录。

`/workspace` 可读写，不挂载其他 Office。`/shared` 下只提供只读共享记忆和技能。配置、会话记录与托管凭证留在主机上。使用 `mikan office list` 查询 Office，备份时一起保存主机状态和工作文件。

[会话](/zh-cn/sessions/) · [技能](/zh-cn/skills/) · [配置](/zh-cn/configuration/) · [核心接口](/zh-cn/core-interfaces/)
