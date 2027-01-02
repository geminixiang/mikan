---
title: 個人帳號
description: 在 DM 管理個人的 OpenConnector 帳號。
---

以下連結步驟不適用於綁定 [SSH 專案](/zh-tw/sandbox/ssh-projects/)的 Slack 私訊。請使用遠端電腦上的帳號。`/pi-login forget <service>` 只解除受管理帳號的連結。

個人帳號是選用功能。聊天、工作區檔案與提醒不需要 OpenConnector。 [OpenConnector: `OPENCONNECTOR_ENDPOINT`, `OPENCONNECTOR_ADMIN_TOKEN`, `LINK_URL`](/sandbox/vault/#enable-personal-accounts)

在 Slack 私訊說「幫我登入 GitHub」，或說出已設定個人 OAuth 的其他服務名稱，Mikan 就能送出私人登入按鈕。在瀏覽器授權後回到原對話，核對帳號，再確認或取消。按鈕無法確認時，請依私訊指示操作。不要將憑證或登入連結貼到對話中。

若 Sentry 提供數字使用者 ID，請核對後再確認。只有一個已確認的 Workspace 或 Sentry 帳號時，可省略連線名稱；有多個候選項時請明確指定。登入期間個人工具可能暫停，登入逾期後其他已確認的服務可繼續使用，逾期帳號不會被啟用。管理員提供的連線若沒有已簽署的別名，即使名稱是 `default` 也要明確指定。

只有符合條件的 GitHub 請求可以自動接續。例如，請 Mikan 複製私人儲存庫並準備環境。確認 GitHub 帳號後，Mikan 可以複製儲存庫，並提示你登入 Google Cloud 以取得[私人套件](#artifact-registry)。請先了解私訊電腦的讀取權限，再確認 Cloud 帳號，然後在同一討論串回覆「繼續設定環境」。Mikan 不會再次複製儲存庫。

不加服務名稱就能查看已在本機設定的 OAuth 服務，不會開始授權。[設定與連結 GitHub（英文）](/sandbox/vault/#configure-a-provider-oauth-app)

在 DM 用 `/pi-login`（Slack）或 `/login`（Discord、Telegram）查看服務，加上服務名稱即可連結。Slack 用 `/pi-login forget <service>`，Discord 和 Telegram 用 `/login forget <service>`，就能停止 Mikan 使用該帳號。帳號連線仍留在團隊的 OpenConnector，需要刪除時可請管理員處理。個人帳號無法使用時，`/login` 會直接說明。登入連結限本人、有效期短，且只能用一次。不要開別人的連結。在瀏覽器授權後回原本的 DM 核對帳號，照收到的指令確認才會啟用；帳號身分不明或不符就不要確認。

如果個人 MCP 操作結束時 Mikan 無法再次核對連結的帳號，就會捨棄結果。操作可能已經生效，請先到該服務確認，再決定是否重試。

主機不會透過檔案或環境變數將連結的權杖交給 sandbox。使用支援 Git 的 OpenConnector 時，連結 [GitHub](/zh-tw/oauth/github/) 後也可在 DM 使用 `git` 和 `gh`。頻道不會沿用此連結。舊 vault 和自訂環境變數不會匯入成個人連線。

個人 vault 首次啟用時會建立簽章 key。請和 `~/.mikan/personal-vault/` 一起備份並限制存取。key 遺失時，mikan 會隔離舊授權並產生新 key；使用者可以在 DM 重新執行 `/login`。

## Google Cloud MCP

若要讓代理程式使用 Cloud 工具，請另外登入 [Google Cloud MCP](/zh-tw/oauth/google-cloud-sdk/#google-cloud-mcp)。僅限處理你在 Slack 私訊中傳來的即時訊息，可能包含寫入操作。此連線須驗證帳號，與套件權限無關。

## Artifact Registry

如果專案已設定 Google Artifact Registry，就可以在 Slack 個人私訊中直接使用 `uv` 或 `npm`，不必連結 GitHub。

**確認前請注意**：連結 Google Cloud 期間，私訊電腦上的所有程序都能從管理員明確允許且你的帳號有權存取的套件庫讀取套件，包括其他專案、建置掛鉤、安裝指令碼和背景程序。安裝時不會逐次要求核准。頻道不會取得這項權限，Google OAuth 權杖也不會傳給 sandbox。

### 安裝私人依賴

1. 在已驗證身分的 Slack 個人私訊中說「幫我登入 Google Cloud」，或傳送 `/pi-login google_cloud`。在瀏覽器授權後，回到原私訊核對並確認帳號。如果你在安裝還須逐次核准時就已連結，請傳送 `/pi-login google_cloud` 並重新確認。
2. 在同一討論串回覆專案目錄和要執行的操作。確認帳號後即可讀取套件，但先前的請求不會自動接續。
   - **Python：**「在 `scratch/demo` 先執行 `uv lock`，再執行 `uv sync --locked --extra web --group dev`。」請換成專案實際使用的選用相依套件和相依群組名稱。可以在既有的 `.venv` 中反覆同步。
   - **npm：**「在 `scratch/app` 執行 `npm install`。」若想依鎖定檔全新安裝，改用 `npm ci`。它會先刪除既有的 `node_modules`。

OpenConnector 支援讀取 Python 的 simple 索引和 wheel，以及 npm 的套件中繼資料和 tarball。不支援 Python 原始碼發行套件，也不保證能讀取獨立的 `.whl.metadata` 檔案。

光看 `401` 無法判斷帳號是否已連結。請檢查 `/pi-login` 的結果、專案設定的套件庫網址和你的套件庫權限。

連結不會登入 `gcloud`，不會建立 Application Default Credentials，也不提供一般的 Cloud 存取權限。如果要用自己的憑證直接登入同一主機名稱下的套件庫，**請先傳送 `/pi-login forget google_cloud` 解除連結**。此後無法再透過 Mikan 讀取新內容，但已下載的檔案和快取不會清除。

### 查詢套件庫格式

可以問「`projects/acme-lab/locations/us-central1/repositories/tools` 是 npm 還是 Python 套件庫？」請提供資源全名，使用標準專案 ID，不要使用專案編號或含網域的 ID。這項查詢只會傳回套件庫的名稱和格式。

[管理員設定（英文）](/sandbox/vault/#operator-setup)：`google_cloud` 的 `extra.garRepositories`（讀取套件）和 `extra.garReadRepositories`（查詢套件庫名稱和格式）互相獨立。在各清單中每行填入一個確切的套件庫 HTTPS 根網址，結尾不加 `/` 或 `/simple`。留空即停用對應操作。使用者還須具備對應的 Google IAM 權限。

## Workspace 和 Sentry 帳號驗證

切換帳號後連線 ID 可能不變，因此 Mikan 也會將個人 MCP 授權綁定到已確認的服務供應商帳號 ID。若憑證缺少已驗證的 ID，請在私訊重新登入並確認帳號。若提示需要升級 OpenConnector，請聯絡管理員。

**管理員請先升級 OpenConnector。** 等待工作結束，備份兩個系統，套用 OC 遷移 `0029_expected_accounts.sql`。舊版工作程序可能忽略新版核發的權杖限制，因此請先升級所有 OC 工作程序，再啟動新版 Mikan。帳號 ID 可能是電子郵件地址，請保護 OC 權杖資料庫、管理清單與備份。

檢查 `/openapi.json` 中的 `RuntimeTokenCreateRequest` 和 `RuntimeTokenSummary` 是否都有 `expectedAccounts`。演練時確認核發回應與要求完全一致，並驗證在同一連線 ID 下切換帳號後操作會遭拒絕。其他明確授權的憑證連線仍可用，但綁定帳號的權杖無法使用虛擬 `no_auth` 連線。

啟動時若無法讀取 OpenAPI 或確認兩項結構，Mikan 不會申請個人執行權杖。恢復存取後請重啟 Mikan。若未通過核發前驗證，或已確認遭拒絕的權杖失效，這一輪可繼續聊天，但不使用個人 MCP。Mikan 會記錄警告，不會移除帳號驗證重試。若無法確認權杖已撤銷，這一輪會停止。回復舊版前請等待工作結束，核對並撤銷相關權杖，再還原配對版本和備份。無法執行驗證的版本應讓這些帳號保持中斷連結。

參考 [2.0 個人工作空間與常見問題](/zh-tw/personal-space/)、[設定](/zh-tw/configuration/#mcp-servers) 和 [2.0 升級指南](/upgrade-2.0.0/)。
