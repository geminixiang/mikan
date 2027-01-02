---
title: Portal 驗證與 capability 模型
description: mikan admin、login 與 session portal 使用的短期 capability token 權限模型。
---

Admin、登入與 session portal 各有自己的連結。請把每條連結當成秘密。

以下斜線指令以 Discord 和 Telegram 為例。Slack 請用 `/pi-admin`、`/pi-login`、`/pi-compact`、`/pi-desktop` 和 `/pi-session`。

綁定 [SSH 專案](/zh-tw/sandbox/ssh-projects/)的 Slack 私訊中，工作階段檢視為唯讀。管理頁面保留模型設定與工作階段連結，無法存取工作區或技能。不能透過這些入口變更目標或登入遠端電腦。

## Admin portal

在 DM 執行 `/admin`，只能管理該 DM 的設定、本地技能、workspace 預覽和事件。全域設定、技能、模型與安裝層級 MCP 都在 host 上改，詳見[設定](/zh-tw/configuration/)。1.8 的 DM admin 連結能修改全域技能，2.0 已移除這項權限。

## 登入 portal

在 DM 執行 `/login` 查看服務，再用 `/login <service>` 連結。登入連結限本人、有效期短，且只能用一次。不要開別人的連結。若 provider 有回傳帳號身分，連結後可在 DM 確認。個人帳號無法使用時，`/login` 會直接說明。

## Session view

Session 連結可查看指定的對話紀錄，但不會授予個人帳號權限。

請在原本的聊天應用程式中傳送 `/compact`、`/desktop` 和 `/session` 等指令。為避免僅憑連結就能變更工作階段或私訊取得連結的人，Session View 會在執行前拒絕這些指令並保留草稿。仍可在訊息中提及指令，例如「`/compact` 有什麼用途？」

`202` 只表示會話檢視頁面已接受訊息，不代表代理已執行。如果看到「outcome unknown」，請先確認結果，不要重複操作。重新開啟會話不會自動重送訊息。結果未知時，透過同一連結使用同一提交 ID 重試會收到 `409`。新連結顯示相同的對話紀錄，但傳送訊息會視為新請求。
