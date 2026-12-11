---
title: Vault
description: mikan 如何儲存憑證，並只讓每次 run 取得發送者自己的登入。
---

## State directory 與 vault 位置

state directory 是：

```text
~/.mikan/
```

其中重要內容包含：

```text
~/.mikan/
├── settings.json
├── conversations/
│   └── <office-key>/
│       └── settings.json
└── vaults/
    ├── <office-key>/          # 一個人的憑證，放在他的私訊 office
    └── extensions/            # 舊版保留 namespace；不會載入或掛載
```

全域設定檔位於 `~/.mikan/settings.json`。Conversation overrides 是僅限 host 的 `~/.mikan/conversations/<office-key>/settings.json`。舊版 `<working-directory>/<conversationId>/settings.json` 會移轉一次，之後忽略——conversation 目錄會以可讀寫的方式掛進 sandbox，所以設定是刻意放在它們之外的。

啟動時，mikan 會拒絕 world-writable 或不由目前使用者擁有的 `~/.mikan`。新建立的 state/vault directories 與 credential files 使用 private modes，但既有、group/world-readable 的 state directory 不會自動收緊權限；請執行 `chmod 0700 ~/.mikan`。

## 所有憑證都遵守同一條規則

憑證跟著發送者走（[ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-credentials-follow-the-sender.md)）。mikan 用一張表依服務分組 key：GitHub、Google Workspace CLI、Google Cloud SDK、Sentry、OpenAI、Anthropic、Gemini、OpenRouter、Vercel 與 Cloudflare。其他 key 各自算一個服務。當 run 是由你自己的訊息啟動，且你已在與機器人的私訊中用 `/login` 連結該服務時，run 會拿到**你自己的憑證**；否則該服務**什麼都拿不到**，agent 會請你私訊機器人 `/login <service>`。你的登入存在你私訊的 vault 中並附有簽章標記，機器人與你有私訊之後，它在私訊、頻道與討論串中都適用。

沒有共享或全部署共用的憑證。Session 連結、按鈕、slash command、排程、事件、背景工作、app 發出的 Slack 訊息，以及從歷史紀錄回答的訊息，都完全拿不到憑證。對話自己的 vault 不提供任何東西。全團隊共用的整合應放在 MCP server 或 OpenConnector，而不是 vault key。

Vault 含一個 `env` 檔（`KEY=value`），檔案型憑證則另有檔案（`gws.json`、`gcloud-adc.json`）。每次 run，mikan 傳入你的 env 值，並把你的檔案複製到 `/run/mikan/credentials/<run>/`，讓該服務的 env key（例如 `GOOGLE_APPLICATION_CREDENTIALS`）指向它們。run 結束時這些檔案會被刪除。Vault 目錄永遠不會被掛載。

使用你自己憑證的 run 會在專屬於你與這個對話的 sandbox container 裡執行，其他人的程序（包括背景工作）讀不到這些憑證。但這個 container 仍在對話共用的 workspace 中工作：這裡其他人寫的 script、build 檔或 skill 可能會帶著你的憑證在其中執行。只在你願意把憑證託付給成員的對話中使用自己的憑證；在你與機器人的私訊裡，只有你會寫入 workspace。背景工作在對話的 container 中、不帶任何憑證執行，所以必須以你身分進行的工作請在一般 run 中完成。要停止工作，請執行 `touch <job dir>/stop`。

平台 bot token 與其他 daemon 秘密永遠不會進到 sandbox。要移除自己的憑證，請用 `/login forget <service>`，並在來源端撤銷 mikan 的存取權。

office key 由平台名稱與平台原始對話 id 一起雜湊產生，因此兩個平台即使原始 id 相同，也無法解析到彼此的憑證。

## `/pi-login`

使用者在 DM / 私訊中執行：

```text
/pi-login
```

`/login` 也會被接受為同一個指令；Slack 註冊的是 `/pi-` 這種寫法。

mikan 會產生一個 15 分鐘有效、連到你自己憑證的 onboarding link。你可以在網頁中儲存表中服務的 API key 或任何其他 key，也可以用 GitHub、Google Cloud SDK 或 Google Workspace CLI 登入。`/login forget <service 或 KEY>` 可再移除。

這個指令只能在 DM / 私訊使用，避免共享頻道中的其他人取得 credential onboarding link。該連結是一個 bearer capability，在憑證寫入或 OAuth callback 完成後就會被消耗掉——見 [Portal 驗證與 capability 模型](/zh-tw/portal-auth-model/)。

## 啟用 link server

正式部署時，設定公開 URL：

```bash
export LINK_URL="https://mikan.example.com"
```

若沒有設定 `LINK_PORT`，mikan 會在 `LINK_URL` 存在時預設使用 port `8181`。

也可以明確指定：

```bash
export LINK_PORT=8181
```

若只是本機測試，也可以只設：

```bash
export LINK_PORT=8181
```

此時 `/login` link 會使用：

```text
http://localhost:8181
```

OAuth callback URL 是：

```text
<LINK_URL>/oauth/callback
```
