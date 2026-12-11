---
title: GitHub OAuth 設定
description: 建立 GitHub OAuth App，讓 mikan 的 /login 儲存並注入 GitHub credentials。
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

範例：

```text
LINK_URL=https://mikan.example.com
Callback URL=https://mikan.example.com/oauth/callback
```

## 2. 設定環境變數

```bash
export LINK_URL="https://mikan.example.com"
export GITHUB_OAUTH_CLIENT_ID="<client-id>"
export GITHUB_OAUTH_CLIENT_SECRET="<client-secret>"
```

如果沒有設定 `LINK_PORT`，mikan 會在 `LINK_URL` 存在時預設監聽 `8181`。

## 3. 啟動 mikan

```bash
mikan --sandbox=oci:mikan-sandbox:tools /path/to/workspace
```

或：

```bash
mikan --sandbox=oci:ubuntu:24.04 /path/to/workspace
```

## 4. 使用 `/login`

在與 bot 的私訊中輸入：

```text
/login
```

打開 mikan 回傳的 link，選擇 GitHub OAuth。

成功後，mikan 會把 token 寫入對應 vault 的 `env`，包含：

```text
GITHUB_OAUTH_ACCESS_TOKEN
GH_TOKEN
```

mikan 會在後續工具執行時注入這些 env。

這些是登入者本人的憑證，而且它們本來就該進到 sandbox——agent 是以那個人的身分執行 `gh` 與 `git`。請注意這與 [GitHub 接入](/zh-tw/platform-adapters/github/)所使用的 mikan 自身 GitHub App 身分是分開的；後者的 token 只留在 host 端，絕不會進入 runtime。

你在私訊中透過 GitHub OAuth 連結的 GitHub 帳號會跟著你自己的訊息：你在私訊、頻道或討論串用訊息請 mikan 做事時，`gh` 與 `git` 會用你的 token，前提是 bot 已經有和你的私訊（Discord 上是指它上次啟動後看過的私訊；如果頻道裡退回共享 token，再私訊 bot 一次即可）。Session 連結、按鈕與 slash command 絕不使用它。其他 run 只會拿到部署的共享 GitHub token（`sandbox.defaultSharedVault` profile，通常是唯讀），或完全沒有。登入頁不會用其他方式儲存 GitHub token：它拒絕貼上的 GitHub token，也拒絕替你自己私訊以外的 vault 做 GitHub 登入；`/login copy` 會略過 GitHub key。你私訊 vault 裡的其他 key 不會被帶出去。沒有真人發送者的 run（例如排程事件與背景工作通知）絕不會使用你的登入。要取消連結，在私訊中送出 `/login forget github`，再到 GitHub Settings → Applications 撤銷 mikan。這個行為出現之前的登入會失效，要重新執行 `/login`。見 [ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-github-credentials-follow-the-sender.md)。

## Scopes

預設 GitHub OAuth scopes：

```text
repo read:user user:email read:org gist
```

可用環境變數覆蓋：

```bash
export GITHUB_OAUTH_SCOPES="repo read:user user:email read:org gist workflow"
```

請只加入你真的需要的 scopes。較高權限 scopes 會增加 credential 外洩時的風險。
