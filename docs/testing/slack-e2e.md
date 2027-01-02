# Slack E2E 診斷與執行守則

Slack E2E 使用真實 Slack App。先取得專案擁有者與操作者同意，並使用專用 QA App、workspace 和 channel。不要把憑證放進 shell history、repo 或測試紀錄。

## 執行前：確認唯一的 Socket Mode client

同一 Slack App 有多個 Socket Mode clients 時，每個 event 只會送到其中一個。另一個 daemon 可能吃掉所有 retries，也可能代答，讓測試誤判為通過。CI 與手動測試都要先確認本機、其他個人電腦及伺服器沒有同時使用該 QA App：

```bash
pm2 list
pgrep -f 'dist/main.js|mikan'
```

若本機 PM2 的 `mikan` 使用同一個 QA App，取得操作者同意後才執行 `pm2 stop mikan`；測完如要執行 `pm2 start mikan`，同樣先取得同意。

## 本地執行

設定目錄預設是 `~/.mikan`，可透過 `SLACK_QA_CONFIG_DIR` 指向專用目錄。`mikan.env`（0600）需提供 `SLACK_APP_TOKEN`、`SLACK_BOT_TOKEN`、`SLACK_QA_USER_TOKEN` 及所選模型需要的環境變數。腳本會在向 Slack 驗證身分前讀取同目錄的 `settings.json` 與 `models.json`（若存在）。

本機腳本和 daemon 用相同的規則讀取 `mikan.env`。請寫 `KEY=value`，不要加 `export`，腳本會忽略 `export` 開頭的設定。與 daemon 的 `--env-file` 不同，本機 QA 以檔案為優先，同名的 shell 環境變數不會覆蓋檔案中的值。以下範例假設 `mikan.env` 未設定 `SLACK_QA_CHANNEL_ID`，執行前請確認實際使用的 App、帳號與頻道。

```bash
SLACK_QA_CHANNEL_ID=C_YOUR_QA_CHANNEL npm run test:e2e:slack:local
```

單一案例可傳檔案 filter：

```bash
SLACK_QA_CHANNEL_ID=C_YOUR_QA_CHANNEL npm run test:e2e:slack:local -- e2e/slack/thread-stop.e2e.ts
```

腳本會 build、驗證 bot 與測試使用者在同一個 Slack workspace 且身分不同，再讓 `onboard` 建立暫存 state 和 workspace。QA daemon 和測試會使用同一組目錄，不會修改來源目錄的 `settings.json`。從 `onboard` 開始，子程序不會沿用 Sentry、OTLP 遙測、非 Slack 聊天平台或連結伺服器的啟用設定。

需要 nerdctl、Podman 或 Docker；本機沒有 sandbox image 時會拉取。若 QA daemon 提早退出，腳本會中止測試並回報失敗。正常結束時會停止 QA daemon，保留私有的 `daemon.log` 與 `tests.log`，路徑會印在終端。

若是連到自行啟動的 QA daemon（不是上述腳本），將 `SLACK_QA_WORKING_DIR` 指向該 daemon 的 workspace，並讓測試使用相同的 `HOME` 以找到 state。事件案例透過 `event` 工具排程，不直接寫檔。

## 判斷 event 由誰處理

1. 用該次嘗試的完整 marker（例如 `QA_DELIVERY_*`，含 retry nonce）查測試 daemon 的 `conversations/<officeKey>/log.jsonl`。Slack 的 `bot_id`／`app_id` 只能辨認 App，不能辨認 daemon。
2. 若 intake log 沒有 marker，先查其他 client 的 log 與相同 marker，不要先增加模型 timeout。在另一個 daemon 找到同一個 marker，才能確認是它收到了 event。
3. 若 intake 有紀錄但 run 沒啟動，查 trigger、queue 和 session routing。若 run 已啟動但回覆不符，再查模型延遲、指令或回覆呈現。

本機 event delivery 檢查使用短而固定的 timeout；`SLACK_QA_TIMEOUT_MS` 是等模型回覆用的，不能拿來延長 delivery retries。Vitest 外層 timeout 須涵蓋所有合法的 retries 和等待時間，讓 helper 先報出具體錯誤。某個本地模型通過並不代表 CI 上的模型也通過。
