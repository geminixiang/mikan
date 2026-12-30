---
title: 個人帳號
description: 在 DM 管理個人的 OpenConnector 帳號。
---

個人帳號是選用功能。聊天、工作區檔案與提醒不需要 OpenConnector。 [OpenConnector: `OPENCONNECTOR_ENDPOINT`, `OPENCONNECTOR_ADMIN_TOKEN`, `LINK_URL`](/sandbox/vault/#enable-personal-accounts)

在 Slack 私訊說「幫我登入 Google Cloud」，或說出已設定個人 OAuth 的其他服務名稱，Mikan 就能送出私人登入按鈕。在瀏覽器授權後回到原對話，核對帳號，再確認或取消。按鈕無法確認時，請依私訊指示操作。不要將憑證或登入連結貼到對話中。

登入不等於核准操作。只有符合條件的 GitHub 請求可自動接續。其他服務登入後，請告訴 Mikan 下一步要做什麼。安裝私人依賴仍須另行核准。

例如，請 Mikan 複製私人儲存庫並準備環境。確認 GitHub 帳號後，若專案需要 Artifact Registry 私有套件，Mikan 可以在同一則私訊中提供 Google Cloud 登入按鈕。確認 Cloud 帳號後，請在原處回覆「繼續安裝」。若 Cloud 已連結，Mikan 可以直接提出安裝申請。核准前請核對目錄和套件來源。首次安裝需要乾淨的目標目錄，已有的 `.venv` 或 `node_modules` 請先保留，另行決定如何處理。

不加服務名稱就能查看已在本機設定的 OAuth 服務，不會開始授權。[設定與連結 GitHub（英文）](/sandbox/vault/#configure-a-provider-oauth-app)

在 DM 用 `/pi-login`（Slack）或 `/login`（Discord、Telegram）查看服務，加上服務名稱即可連結。Slack 用 `/pi-login forget <service>`，Discord 和 Telegram 用 `/login forget <service>`，就能停止 Mikan 使用該帳號。帳號連線仍留在團隊的 OpenConnector，需要刪除時可請管理員處理。個人帳號無法使用時，`/login` 會直接說明。登入連結限本人、有效期短，且只能用一次。不要開別人的連結。在瀏覽器授權後回原本的 DM 核對帳號，照收到的指令確認才會啟用；帳號身分不明或不符就不要確認。

如果個人 MCP 操作結束時 Mikan 無法再次核對連結的帳號，就會捨棄結果。操作可能已經生效，請先到該服務確認，再決定是否重試。

主機不會透過檔案或環境變數將連結的權杖交給 sandbox。使用支援 Git 的 OpenConnector 時，連結 [GitHub](/zh-tw/oauth/github/) 後也可在 DM 使用 `git` 和 `gh`。頻道不會沿用此連結。舊 vault 和自訂環境變數不會匯入成個人連線。

個人 vault 首次啟用時會建立簽章 key。請和 `~/.mikan/personal-vault/` 一起備份並限制存取。key 遺失時，mikan 會隔離舊授權並產生新 key；使用者可以在 DM 重新執行 `/login`。

在 Slack 私訊用 `/pi-login google_cloud` 連結並確認帳號後，可問「`projects/acme-lab/locations/us-central1/repositories/tools` 是 npm 還是 Python 套件庫？」請換成實際資源全名。只會查名稱與格式，不會登入 sandbox 的 gcloud 或授權安裝。須有 Google IAM 權限，並由管理員[另行開放查詢](/sandbox/vault/#artifact-registry-in-slack-dms)。

## 安裝私人依賴

Sandbox 回傳 `401` 不代表私訊帳號未連結，在自己電腦登入也不會讓遠端環境取得授權。請在 Slack 私訊中指定專案目錄，請 Mikan 安裝鎖定的依賴。管理員必須在 `extra.garRepositories` 允許該套件庫的完整根網址，只有中繼資料查詢權限並不足夠。

核對專案、帳號、來源和鎖定檔後再批准。安裝器僅支援首次安裝：`uv sync --locked` 只用 wheel，`npm ci` 不執行安裝腳本。不會覆蓋既有的 `.venv` 或 `node_modules`。請使用全新的工作副本，不要為通過檢查而刪除環境。收到確認卡片不代表已安裝，請等待主機回報結果。

按下 **Confirm installation** 後，請在同一則私訊或討論串查看受理通知和後續結果。Slack 的轉圈動畫不代表安裝已開始。確認卡五分鐘後失效。若未收到結果，再次申請前請先檢查專案和原對話。

直接說「幫我把 scratch/demo 的環境裝好」。Mikan 可以從鎖定檔辨識單一私人套件庫，供你核對後批准，不必手動提供網址。主機管理的 Cloud 帳號不會出現在 `gcloud auth list` 或一般 MCP 連線清單。若之前失敗的安裝留下半成品 `.venv`，請先檢查；你可以明確要求把它移到未使用的路徑再安裝。移動後的腳本可能仍指向原路徑。

## Workspace 和 Sentry 帳號驗證

切換帳號後連線 ID 可能不變，因此 Mikan 也會將個人 MCP 授權綁定到已確認的服務供應商帳號 ID。若憑證缺少已驗證的 ID，請在私訊重新登入並確認帳號。若提示需要升級 OpenConnector，請聯絡管理員。

**管理員請先升級 OpenConnector。** 等待工作結束，備份兩個系統，套用 OC 遷移 `0029_expected_accounts.sql`。舊版工作程序可能忽略新版核發的權杖限制，因此請先升級所有 OC 工作程序，再啟動新版 Mikan。帳號 ID 可能是電子郵件地址，請保護 OC 權杖資料庫、管理清單與備份。

檢查 `/openapi.json` 中的 `RuntimeTokenCreateRequest` 和 `RuntimeTokenSummary` 是否都有 `expectedAccounts`。演練時確認核發回應與要求完全一致，並驗證在同一連線 ID 下切換帳號後操作會遭拒絕。其他明確授權的憑證連線仍可用，但綁定帳號的權杖無法使用虛擬 `no_auth` 連線。

啟動時若無法讀取 OpenAPI 或確認兩項結構，Mikan 不會申請個人執行權杖。恢復存取後請重啟 Mikan。若未通過核發前驗證，或已確認遭拒絕的權杖失效，這一輪可繼續聊天，但不使用個人 MCP。Mikan 會記錄警告，不會移除帳號驗證重試。若無法確認權杖已撤銷，這一輪會停止。回復舊版前請等待工作結束，核對並撤銷相關權杖，再還原配對版本和備份。無法執行驗證的版本應讓這些帳號保持中斷連結。

參考 [2.0 個人工作空間與常見問題](/zh-tw/personal-space/)、[設定](/zh-tw/configuration/#mcp-servers) 和 [2.0 升級指南](/upgrade-2.0.0/)。
