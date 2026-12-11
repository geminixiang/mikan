---
title: GitHub OAuth 设定
description: 建立 GitHub OAuth App，让 mikan 的 /login 储存并注入 GitHub credentials。
sidebar:
  order: 1
  label: GitHub
---

## 1. 建立 GitHub OAuth App

到 GitHub：

```text
Settings → Developer settings → OAuth Apps → New OAuth App
```

填入：

- Application name：例如 `mikan`
- Homepage URL：你的 `LINK_URL`
- Authorization callback URL：`<LINK_URL>/oauth/callback`

范例：

```text
LINK_URL=https://mikan.example.com
Callback URL=https://mikan.example.com/oauth/callback
```

## 2. 设定环境变数

```bash
export LINK_URL="https://mikan.example.com"
export GITHUB_OAUTH_CLIENT_ID="<client-id>"
export GITHUB_OAUTH_CLIENT_SECRET="<client-secret>"
```

如果没有设定 `LINK_PORT`，mikan 会在 `LINK_URL` 存在时预设监听 `8181`。

## 3. 启动 mikan

```bash
mikan --sandbox=oci:mikan-sandbox:tools /path/to/workspace
```

或：

```bash
mikan --sandbox=oci:ubuntu:24.04 /path/to/workspace
```

## 4. 使用 `/login`

在与 bot 的私讯中输入：

```text
/login
```

打开 mikan 回传的 link，选择 GitHub OAuth。

成功后，mikan 会把 token 写入对应 vault 的 `env`，包含：

```text
GITHUB_OAUTH_ACCESS_TOKEN
GH_TOKEN
GITHUB_TOKEN
```

mikan 会把这些 env 注入后续的工具执行。

这些是登录者本人的 credentials，它们本就应该进入 sandbox——agent 以该身份运行 `gh` 和 `git`。请注意，这与 [GitHub 接入层](/zh-cn/platform-adapters/github/)所使用的 mikan 自身 GitHub App 身份是分开的，后者的 token 保留在主机侧，绝不进入 runtime。

你的 GitHub 登录和其他所有凭证遵守同一条规则（[ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-credentials-follow-the-sender.md)）：当你自己的消息启动 run，无论在私信、频道还是话题中，`gh` 和 `git` 都使用你的 token，前提是机器人已经与你有私信（在 Discord 上须是它上次启动后见过的私信；如果频道 run 没有 token，请再私信它一次）。Session 链接、按钮、slash command、定时任务、后台任务，以及不是由你自己消息启动的 run，都得不到 GitHub token。在登录页粘贴的 GitHub token 也一样。要解除关联，请在私信中发送 `/login forget github`，再到 GitHub Settings → Applications 撤销 mikan。本版本之前的登录在你重新运行 `/login` 之前都不会生效。

## Scopes

预设 GitHub OAuth scopes：

```text
repo read:user user:email read:org gist
```

可用环境变数覆盖：

```bash
export GITHUB_OAUTH_SCOPES="repo read:user user:email read:org gist workflow"
```

请只加入你真的需要的 scopes。较高权限 scopes 会增加 credential 外泄时的风险。
