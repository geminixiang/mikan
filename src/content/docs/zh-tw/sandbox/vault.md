---
title: 個人帳號
description: 在 DM 管理個人的 OpenConnector 帳號。
---

在 DM 用 `/login` 查看服務、`/login <service>` 連結、`/login forget <service>` 解除連結。個人帳號無法使用時，`/login` 會直接說明。登入連結限本人、有效期短，且只能用一次。不要開別人的連結。若 provider 有回傳帳號身分，連結後可在 DM 確認。

個人帳號只用於該 DM 支援的 OpenConnector 操作，不會用於頻道。已連結的 token 不會透過環境變數或檔案交給 sandbox，也不會幫 CLI 登入。舊 vault 和自訂環境變數不會匯入成個人連線。

個人 vault 首次啟用時會建立簽章 key。請和 `~/.mikan/personal-vault/` 一起備份並限制存取。key 遺失時，mikan 會隔離舊授權並產生新 key；使用者可以在 DM 重新執行 `/login`。

參考[設定](/zh-tw/configuration/#mcp-servers)和 [2.0 升級指南](/upgrade-2.0.0/)。
