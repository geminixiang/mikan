---
title: 設定
description: 設定啟動流程、全域與對話設定、平台憑證、sandbox 限制及環境變數。
---

## 首次設定

mikan 在正常啟動前需要全域設定檔。請先建立並檢查一次，再以 workspace 啟動 mikan：

```bash
mikan onboard
mikan --env-file ~/.mikan/mikan.env --sandbox=oci
```

state 目錄和 workspace 根目錄必須由 daemon 使用者擁有，且不得讓群組或其他使用者寫入。

## 設定位置

| 範圍 | 路徑                                               | 用途                   |
| ---- | -------------------------------------------------- | ---------------------- |
| 全域 | `~/.mikan/settings.json`                           | 每個對話都需要的預設值 |
| 對話 | `~/.mikan/conversations/<officeKey>/settings.json` | 單一對話的部分覆寫     |

全域設定、技能、模型和安裝層級 MCP 都在 host 上改。DM 裡的 `/admin` 只能管理該 DM。

若要將某個 Slack 私訊綁定到 [SSH 專案](/zh-tw/sandbox/ssh-projects/)，請使用主機上的選用檔案 `~/.mikan/ssh-projects.json`（權限 `0600`），而非 `settings.json` 或 `--sandbox`。變更後需重新啟動。

### Office key

每個對話都是一個 _office_，由它的平台加上該平台的原始 conversation id 來識別。儲存路徑使用由兩者推導出的 office key——`v1-<platform>-<readable-id>-<hash>`，例如 `v1-slack-c0aaaaaa1-1f4b9c0d2e3a5b7c`——因此就算兩個平台剛好共用同一個 raw conversation id，也絕不可能定址到對方的檔案、設定或憑證。同一個 key 也用來命名該 office 在 workspace 中的目錄及其 state directory。

Office key 無法反推回原始平台 id，因此 host 會在 `~/.mikan/office-registry.json` 保留一份 registry，記錄每個 office 的平台與 conversation id。可用 `mikan office list` 讀取。

## 產生的設定

`mikan onboard` 會建立：

```json
{
  "llm": {
    "provider": "anthropic",
    "model": "claude-sonnet-4-6",
    "thinkingLevel": "off"
  },
  "slack": {
    "replyMode": "top-level"
  },
  "sandbox": {
    "cpus": "0.5",
    "memory": "1g"
  }
}
```

## 設定欄位

以下是 onboarding 產生的值。解析後的全域設定必須包含 `llm.provider`、`llm.model` 與 `llm.thinkingLevel`；其他欄位可省略。

| 欄位                | Onboarding 值              | 說明                                                                                      |
| ------------------- | -------------------------- | ----------------------------------------------------------------------------------------- |
| `llm.provider`      | `anthropic`                | 主要 AI 供應商                                                                            |
| `llm.model`         | `claude-sonnet-4-6`        | 主要模型名稱                                                                              |
| `llm.thinkingLevel` | `off`                      | `off`、`minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`                               |
| `sandbox.cpus`      | `0.5`                      | mikan 管理的容器的 CPU 上限                                                               |
| `sandbox.memory`    | `1g`                       | mikan 管理的容器的記憶體上限                                                              |
| `github.*`          | 選擇 GitHub 時寫入 `repos` | GitHub adapter 要回應哪裡、誰可以觸發；見 [GitHub](/zh-tw/platform-adapters/github/#設定) |
| `slack.replyMode`   | `top-level`                | Slack 回應模式：`top-level` 或 `thread`                                                   |

`/pi-model` 會寫入部分對話覆寫。

Slack auto-reply 可透過 `/pi-auto-reply on|off|jev` 修改，並以 `slack.autoReply`（`on` 或 `jev`）保存在 `~/.mikan/conversations/<office-key>/` 下該 conversation 的 `settings.json`；`off` 會移除它。這個 key 只從 conversation 的設定讀取，不會從全域設定檔讀取，conversation office 裡名為 `auto-reply` 的檔案沒有任何作用：`on` 會回應該 channel 中每則未明確 address mikan 的 human message，`jev` 則由 Jev 逐則判斷訊息是否在對 mikan 說話。已退役的 `autoReply` 與 `llm.autoReply` JSON 設定會被忽略，daemon 啟動時會列出它們，方便刪除。

任何對話都不能讀取其他對話的工作檔。要分享檔案，請貼到另一個對話。

已退役的分享與 door policy 設定（`office.visibility`、`sandbox.workspace.doorPolicy`、`layout`、`visibility`，以及舊版 `sandbox.image.workspaceMount`）不再有作用。

## Jev

Jev 是 auto-reply 的 `jev` 模式以及 `jev` 工具使用的判斷模型。mikan 會使用下列 pi-ai 內建 Jev model 中，第一個 provider 有 key 的：`openrouter/~typesafe/jev-latest`（`OPENROUTER_API_KEY`）、`typesafe/jev-latest`（`TYPESAFE_API_KEY`）、`vercel-ai-gateway/typesafe-ai/jev`、`cloudflare-workers-ai/typesafe/jev`、`opencode/jev-1.13`。都沒有時，這些功能回到沒有 Jev 時的行為。

要讓 Jev 經由支援 System One 協定的 proxy，就像 Pi 設定 proxy 一樣，在 `models.json` 只給內建 provider 設定 `baseUrl` 和 `apiKey`。內建 model 會保留，mikan 用該 key 送到 proxy：

```json
{
  "providers": {
    "typesafe": { "baseUrl": "https://llm-gateway.example.com/v1", "apiKey": "<gateway key>" }
  }
}
```

## Skills

`skills` 規則使用相對於各自 `skills/` 的路徑。`!pattern` 以 glob 排除，`+path` 精確恢復，`-path` 精確排除（包括已恢復的路徑）。本地技能只用對話規則；共用技能使用最後一條符合的對話規則，沒有符合時才用全域規則。

```json
{ "skills": ["!acme-skills/vendors/**", "+acme-skills/vendors/google-genai"] }
```

## MCP servers

在 host 的 `settings.json` 中，以 `mcpServers` 設定無憑證的 server。含有結構化憑證欄位，或在 env 值、命令參數、URL 路徑等位置有明顯 token 格式的項目不會連線。通過檢查也不能存放憑證。舊的對話層級項目會保留，但不會連線。個人存取透過 OpenConnector 和 DM 裡的 `/login`。已連結的 token 不會透過環境變數或檔案交給 sandbox。

```json
{
  "mcpServers": {
    "acme-docs": { "url": "https://mcp.example.com/mcp" }
  }
}
```

## 平台憑證

正常 bot 模式至少需要一組完整的平台憑證：

| 平台     | 必要環境變數                                                                                       | 選用變數             |
| -------- | -------------------------------------------------------------------------------------------------- | -------------------- |
| Slack    | `SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN`                                                               | —                    |
| Telegram | `TELEGRAM_BOT_TOKEN`                                                                               | —                    |
| Discord  | `DISCORD_BOT_TOKEN`                                                                                | —                    |
| GitHub   | `GITHUB_AGENT_TOKEN`、`GITHUB_WEBHOOK_SECRET`、`LINK_PORT`，以及 `settings.json` 的 `github.repos` | 其他 `github.*` 設定 |

各平台的設定與權限請參閱[平台接入](/zh-tw/platform-adapters/)。

## CLI 參考

| 指令或選項                                     | 用途                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------- |
| `mikan onboard`                                | 建立必要的全域設定檔                                                |
| `mikan [--sandbox=<spec>] [working-directory]` | 啟動已設定的平台 bot；working directory 預設為 `~/.mikan/workspace` |
| `--env-file <path>`                            | 載入已儲存的環境變數，不覆寫現有值                                  |
| `--sandbox=oci \| oci:<image>`                 | 選擇沙盒映像。預設的 `oci` 使用與已安裝的 mikan 版本對應的發布映像  |
| `mikan env`                                    | 顯示完整的環境變數清單，以及目前已設定的項目                        |
| `mikan --version`                              | 顯示已安裝版本                                                      |
| `mikan --help`                                 | 顯示 CLI 用法與平台 token 摘要                                      |
| `mikan office list`                            | 列出每個 office key 及其平台與 conversation id                      |
| `mikan office preflight <workspace>`           | 升級或還原前離線檢查舊路徑和還原排程的風險                          |
| `mikan office storage`                         | 依歷史檔案大小列出已登記的對話，由大到小，單位為位元組              |
| `mikan office sessions [office-key]`           | 列出指定對話或全部已登記對話的 Session 與分支關係                   |
| `mikan office schedules [office-key]`          | 列出週期排程與供操作者核准的定義雜湊                                |

**`mikan office storage`**

由本機安裝的擁有者執行。統計主機上的 `log.jsonl`、`sessions.db` 及 `-wal`、`-shm`、`-journal` 三種附屬檔案的合計，不開啟 SQLite，也不讀聊天內容。`-` 表示缺檔，`0` 表示零位元組，`?` 表示無法檢查。無法檢查的對話不計入總量，指令回傳 1。這是逐檔觀測的檔案長度，不是實占磁碟、備份快照、Session 數量或資料庫健檢。不含工作目錄、舊版聊天檔和未登記的目錄。

**`mikan office sessions`**

使用 `mikan office list` 的完整識別碼。本機擁有者可查看建立時間（UTC）、ID、已記錄的父工作階段與分岔點。不顯示正文或執行狀態，不根據討論串名稱猜測父子關係。指令逐一將完整資料庫和 WAL 複製至主機私有暫存目錄，檢查檔案變動，只用 Pi 開啟副本。請預留最大資料庫、WAL 和 SQLite 作業空間。正常完成或遇錯會移除副本，強制終止後請檢查是否殘留 `mikan-sessions-*` 目錄。來源有變動、不安全或不相容時標示 `unavailable` 並回傳 1。不是跨對話一致快照或原子備份。

升級前，請在 1.8.x 執行 `mikan migrate`。詳見 [2.0 升級指南](/upgrade-2.0.0/)。

## Observability：OTLP、Sentry 與 Phoenix

mikan 只擁有一條 OpenTelemetry traces/metrics pipeline，並以標準 OTLP HTTP/protobuf 匯出。只有明確設定 OTLP endpoint 且 `OTEL_SDK_DISABLED` 不是 `true` 時才啟用；零設定維持 no-op。Collector 可用 `OTEL_EXPORTER_OTLP_ENDPOINT`，或分別設定 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` 與 `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`。base endpoint 會附加 `/v1/traces`、`/v1/metrics`，per-signal endpoint 則必須包含完整路徑。認證應放在對應的 `*_HEADERS`，不要放進 URL。

本機 [Arize Phoenix](https://github.com/Arize-ai/phoenix) 可設定 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:6006/v1/traces`。Phoenix 接收 traces，不提供 OTLP metrics ingestion；metrics 請送至 Collector 或其他 backend。mikan 在同一組 spans 上輸出不含內容的標準 GenAI attributes 與最小 OpenInference projection，保留 provider、model、token counts、duration、status、session attribution 與 tool name，不建立重複 spans。

`SENTRY_DSN` 啟用 Sentry issue reporting，並把錯誤連到目前的 OpenTelemetry trace；Sentry 不會建立第二條 application trace/metric pipeline。同一份 traces 若要同時送到 Phoenix 與 Sentry，請由 OpenTelemetry Collector fan-out。Sentry direct OTLP 目前支援 traces/logs，不支援 OTLP metrics。

只支援 `http/protobuf`；`OTEL_TRACES_EXPORTER=none`、`OTEL_METRICS_EXPORTER=none` 可個別關閉 signal。mikan 不會輸出 prompts、completions、訊息文字、tool arguments/results、檔案內容、credentials、tokens 或絕對路徑；但會輸出 model ID、token/cost 總量、耗時、payload 大小、tool 類別，以及 retry/compaction/budget 次數等無內容的操作 metadata。平台 conversation、session、message、thread 與 user identifiers 會以 raw operational ID 匯出，讓 trace 能直接對應來源；human-readable username、channel name 與 workspace name 仍不會輸出。resource attributes 採 allowlist，請勿在 `OTEL_RESOURCE_ATTRIBUTES` 放 secrets 或 paths。shutdown 會先 drain conversation work，再 flush/shutdown OTLP，最後 close Sentry。

## 環境變數別名

透過 mikan 設定 helper 讀取的環境變數也接受 `MIKAN_` 前綴。例如，`MIKAN_SLACK_APP_TOKEN` 與 `MIKAN_LINK_URL` 分別是 `SLACK_APP_TOKEN` 與 `LINK_URL` 的 fallback；未加前綴的值優先。

daemon 的完整環境介面在原始碼樹中以 manifest 宣告；`mikan env` 會印出依平台與功能分組、帶註解的清單，並附上每個變數目前的狀態，讓你不必讀程式碼就能稽核一份部署。

mikan 會將日誌寫到 stdout/stderr。請使用 PM2、systemd、Docker 或 hosting platform 導向並保留日誌。
