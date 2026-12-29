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

參考 [2.0 個人工作空間與常見問題](/zh-tw/personal-space/)、[設定](/zh-tw/configuration/#mcp-servers) 和 [2.0 升級指南](/upgrade-2.0.0/)。
