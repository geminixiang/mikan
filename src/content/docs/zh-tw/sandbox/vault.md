---
title: 個人帳號
description: 在 DM 管理個人的 OpenConnector 帳號。
---

個人帳號是選用功能。聊天、工作區檔案與提醒不需要 OpenConnector。 [OpenConnector: `OPENCONNECTOR_ENDPOINT`, `OPENCONNECTOR_ADMIN_TOKEN`, `LINK_URL`](/sandbox/vault/#enable-personal-accounts)

不加服務名稱就能查看已在本機設定的 OAuth 服務，不會開始授權。[設定與連結 GitHub（英文）](/sandbox/vault/#configure-a-provider-oauth-app)

在 DM 用 `/pi-login`（Slack）或 `/login`（Discord、Telegram）查看服務，加上服務名稱即可連結。Slack 用 `/pi-login forget <service>`，Discord 和 Telegram 用 `/login forget <service>`，就能停止 Mikan 使用該帳號。帳號連線仍留在團隊的 OpenConnector，需要刪除時可請管理員處理。個人帳號無法使用時，`/login` 會直接說明。登入連結限本人、有效期短，且只能用一次。不要開別人的連結。在瀏覽器授權後回原本的 DM 核對帳號，照收到的指令確認才會啟用；帳號身分不明或不符就不要確認。

如果個人 MCP 操作結束時 Mikan 無法再次核對連結的帳號，就會捨棄結果。操作可能已經生效，請先到該服務確認，再決定是否重試。

主機不會透過檔案或環境變數將連結的權杖交給 sandbox。使用支援 Git 的 OpenConnector 時，連結 [GitHub](/zh-tw/oauth/github/) 後也可在 DM 使用 `git` 和 `gh`。頻道不會沿用此連結。舊 vault 和自訂環境變數不會匯入成個人連線。

個人 vault 首次啟用時會建立簽章 key。請和 `~/.mikan/personal-vault/` 一起備份並限制存取。key 遺失時，mikan 會隔離舊授權並產生新 key；使用者可以在 DM 重新執行 `/login`。

在 Slack 私訊用 `/pi-login google_cloud` 連結並確認帳號後，可問「`projects/acme-lab/locations/us-central1/repositories/tools` 是 npm 還是 Python 套件庫？」請換成實際資源全名。只會查名稱與格式，不會登入 sandbox 的 gcloud 或授權安裝。須有 Google IAM 權限，並由管理員[另行開放查詢](/sandbox/vault/#artifact-registry-in-slack-dms)。

## Workspace 和 Sentry 帳號驗證

切換帳號後連線 ID 可能不變，因此 Mikan 也會將個人 MCP 授權綁定到已確認的服務供應商帳號 ID。若憑證缺少已驗證的 ID，請在私訊重新登入並確認帳號。若提示需要升級 OpenConnector，請聯絡管理員。

**管理員請先升級 OpenConnector。** 等待工作結束，備份兩個系統，套用 OC 遷移 `0029_expected_accounts.sql`。舊版工作程序可能忽略新版核發的權杖限制，因此請先升級所有 OC 工作程序，再啟動新版 Mikan。帳號 ID 可能是電子郵件地址，請保護 OC 權杖資料庫、管理清單與備份。

檢查 `/openapi.json` 中的 `RuntimeTokenCreateRequest` 和 `RuntimeTokenSummary` 是否都有 `expectedAccounts`。演練時確認核發回應與要求完全一致，並驗證在同一連線 ID 下切換帳號後操作會遭拒絕。其他明確授權的憑證連線仍可用，但綁定帳號的權杖無法使用虛擬 `no_auth` 連線。

啟動時若無法讀取 OpenAPI 或確認兩項結構，Mikan 不會申請個人執行權杖。恢復存取後請重啟 Mikan。若未通過核發前驗證，或已確認遭拒絕的權杖失效，這一輪可繼續聊天，但不使用個人 MCP。Mikan 會記錄警告，不會移除帳號驗證重試。若無法確認權杖已撤銷，這一輪會停止。回復舊版前請等待工作結束，核對並撤銷相關權杖，再還原配對版本和備份。無法執行驗證的版本應讓這些帳號保持中斷連結。

參考 [2.0 個人工作空間與常見問題](/zh-tw/personal-space/)、[設定](/zh-tw/configuration/#mcp-servers) 和 [2.0 升級指南](/upgrade-2.0.0/)。
