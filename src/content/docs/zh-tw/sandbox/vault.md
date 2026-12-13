---
title: 個人帳號
description: 在 DM 管理個人的 OpenConnector 帳號。
---

個人帳號是選用功能。聊天、工作區檔案與提醒不需要 OpenConnector。 [OpenConnector: `OPENCONNECTOR_ENDPOINT`, `OPENCONNECTOR_ADMIN_TOKEN`, `LINK_URL`](/sandbox/vault/#enable-personal-accounts)

在 DM 用 `/login` 查看服務、`/login <service>` 連結、`/login forget <service>` 解除連結。個人帳號無法使用時，`/login` 會直接說明。登入連結限本人、有效期短，且只能用一次。不要開別人的連結。在瀏覽器授權後回原本的 DM 核對帳號，照收到的指令確認才會啟用；帳號身分不明或不符就不要確認。

個人帳號只用於該 DM 支援的 OpenConnector 操作，不會用於頻道。已連結的 token 不會透過環境變數或檔案交給 sandbox，也不會幫 CLI 登入。舊 vault 和自訂環境變數不會匯入成個人連線。

個人 vault 首次啟用時會建立簽章 key。請和 `~/.mikan/personal-vault/` 一起備份並限制存取。key 遺失時，mikan 會隔離舊授權並產生新 key；使用者可以在 DM 重新執行 `/login`。

參考 [2.0 個人工作空間與常見問題](/zh-tw/personal-space/)、[設定](/zh-tw/configuration/#mcp-servers) 和 [2.0 升級指南](/upgrade-2.0.0/)。
