---
title: 将 mikan 接入 GitHub 对话（实验性）
description: 区分 GitHub webhook 适配器和聊天中的 GitHub 访问。
---

要让 mikan 在 Issue 和 PR 中接收提及、指派和审查请求，请按[配置指南（英文）](/github-teammate-guide/)为专用账号配置仓库权限、细粒度 PAT 和 webhook。先在测试仓库验证触发条件和回复身份。

如果只想在自己的私信中使用 `git` 和 `gh`，请查看[个人 GitHub 连接](/zh-cn/oauth/github/)。在 Slack 频道中读取指定仓库也不需要开启这个适配器。不要把机器账号当作请求者的个人身份。
