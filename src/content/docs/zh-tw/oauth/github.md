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
GITHUB_TOKEN
```

mikan 會在後續工具執行時注入這些 env。

這些是登入者本人的憑證，而且它們本來就該進到 sandbox——agent 是以那個人的身分執行 `gh` 與 `git`。請注意這與 [GitHub 接入](/zh-tw/platform-adapters/github/)所使用的 mikan 自身 GitHub App 身分是分開的；後者的 token 只留在 host 端，絕不會進入 runtime。

你的 GitHub 登入和其他所有憑證遵守同一條規則（[ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-credentials-follow-the-sender.md)）：當你自己的訊息啟動 run，不論在私訊、頻道或討論串，`gh` 與 `git` 都用你的 token，前提是 bot 已有和你的私訊（Discord 上指它上次啟動後看過的私訊；頻道裡退回共享時，再私訊 bot 一次）。Session 連結、按鈕、slash command，以及不是由你自己訊息啟動的 run，拿到共享 profile 的 GitHub 項目（由 operator 維持最小權限）或什麼都沒有。在登入頁貼上 GitHub token 也一樣。要取消連結，在私訊中送出 `/login forget github`，再到 GitHub Settings → Applications 撤銷 mikan。此版本之前的登入要重新執行 `/login` 才會生效。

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
