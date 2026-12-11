---
title: Vault
description: mikan 如何儲存憑證，並讓每次 run 取得共享 profile，再疊上發送者自己的憑證。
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
    ├── shared/<name>/         # 共享 profiles，只在 host 上編輯
    └── extensions/            # 舊版保留 namespace；不會載入或掛載
```

全域設定檔位於 `~/.mikan/settings.json`。Conversation overrides 是僅限 host 的 `~/.mikan/conversations/<office-key>/settings.json`。舊版 `<working-directory>/<conversationId>/settings.json` 會移轉一次，之後忽略——conversation 目錄會以可讀寫的方式掛進 sandbox，所以設定是刻意放在它們之外的。

啟動時，mikan 會拒絕 world-writable 或不由目前使用者擁有的 `~/.mikan`。新建立的 state/vault directories 與 credential files 使用 private modes，但既有、group/world-readable 的 state directory 不會自動收緊權限；請執行 `chmod 0700 ~/.mikan`。

## 所有憑證都遵守同一條規則

憑證跟著發送者（[ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-credentials-follow-the-sender.md)）。mikan 用一張表依服務分組 key：GitHub、Google Workspace CLI、Google Cloud SDK、Sentry、OpenAI、Anthropic、Gemini、OpenRouter、Vercel、Cloudflare。其他任何 key 自成一個服務。對每個服務，一次 run 只會有一個來源：

1. **你自己的憑證**：當這次 run 由你自己的訊息啟動，且你已在和 bot 的私訊中用 `/login` 連結該服務。它存在你私訊的 vault，附有簽章標記；只要 bot 已有和你的私訊，在私訊、頻道與討論串都適用。
2. **共享 profile**：否則使用 `sandbox.defaultSharedVault` 指定、位於 `vaults/shared/` 的 profile。由 operator 在 host 上編輯，並維持最小權限。open-trigger 介面永遠拿不到它。
3. **沒有**：其他情況。

Session 連結、按鈕、slash command、排程、背景工作通知、透過 app 發的 Slack 訊息，以及從歷史補答的訊息，只會使用共享 profile。對話自己的 vault 不提供任何憑證。

Vault 含一個 `env` 檔（`KEY=value`），檔案型憑證則另有檔案（`gws.json`、`gcloud-adc.json`）。每次 run，mikan 傳入選定的 env 值，把選定的檔案複製進 sandbox，並讓該服務的 env key（例如 `GOOGLE_APPLICATION_CREDENTIALS`）指向它們：你自己的檔案放在 `/run/mikan/credentials/<run>/`，run 結束時刪除；共享檔案放在 `/run/mikan/credentials/shared/`，與共享設定檔保持一致。Vault 目錄永遠不會被掛載。

使用你自己憑證的 run 會在專屬於你與這個對話的 sandbox container 裡執行，其他人的程序（包括他們的背景工作）讀不到這些憑證。但這個 container 仍在對話共用的 workspace 中工作：這裡其他人寫的 script、build 檔或 skill 可能會帶著你的憑證在其中執行。只在你願意把憑證託付給成員的對話中使用自己的憑證；在你與機器人的私訊裡，只有你會寫入 workspace。背景工作一律在對話的 container 中、用工作啟動時讀到的共享憑證執行，所以必須以你身分進行的工作請在一般 run 中完成。要停止工作，請執行 `touch <job dir>/stop`。

平台 bot token 與其他 daemon 秘密永遠不會進到 sandbox。對話的 sandbox 由所有在那裡說話的人共用，所以 run 環境裡的憑證對該 run 的工具可見：共享憑證請維持最小權限；要移除自己的憑證，使用 `/login forget <service>`，並到來源端撤銷 mikan 的存取權。

Office key 是把平台名稱和平台原始 conversation id 一起雜湊得出，因此兩個平台即使原始 id 相同也無法讀到彼此的憑證。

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
