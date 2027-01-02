---
title: mikan 架構
description: 了解 mikan 的平台接入、conversation office、工作階段、agent、sandbox、vault 與 web portal 如何串接。
---

![mikan 系統架構](../assets/architecture.svg)

圖示與下文的受管理功能適用於預設 OCI 設定。綁定 [SSH 專案](/zh-tw/sandbox/ssh-projects/)的 Slack 私訊仍由主機負責身分驗證、工作階段和傳送訊息。Pi Env 在遠端電腦上操作檔案、執行命令，不掛載主機目錄或使用已連結的帳號。

## 從訊息到回覆

1. [平台接入層](/zh-tw/platform-adapters/)接收 Slack、Discord、Telegram 事件或實驗性的 GitHub webhook。主機核對來源、發送者與目的地。工作日誌分別識別每次請求，不把整段對話當成同一份工作。
2. Runtime 選定 Office，按工作階段排隊。工具由主機為當次工作授權，複製訊息不會複製權限。
3. Pi Durable 負責模型與工具執行。Pi Env 在 Office 電腦上操作檔案及執行命令。[連結帳號](/zh-tw/sandbox/vault/)由主機透過 OpenConnector 代理，頻道不會沿用成員的個人連線。
4. 回覆送回原目的地。模型完成不代表平台已確認收件。寫入結果不明時，先核對遠端狀態，不要重送。

## 什麼會保留？

每個 Office 有一個主要[工作階段](/zh-tw/sessions/)與一台持續使用的電腦。討論串共用檔案，不自動同步所有對話。只有經驗證的私訊討論串可以從已確認的回覆分支。[Office 事件](/zh-tw/events/)沿用建立時所在工作階段的歷史與佇列，不會繼承上一位發言者的權限。`start_job` 在拋棄式容器中執行命令。GitHub 程式碼審查討論串沿用該 PR 的工作階段。

在已驗證身分的 Slack 私訊中，`uv` 和 `npm` 直接在存放專案的那台電腦上執行。連結 Google Cloud 以存取 [Artifact Registry](/zh-tw/sandbox/vault/#artifact-registry) 後，只要連結仍有效，這台電腦上的所有程序（包括建置掛鉤和背景程序）都能從管理員允許的套件庫讀取套件。Google OAuth 權杖不會傳給這台電腦。

另外授權 [Google Cloud MCP](/zh-tw/oauth/google-cloud-sdk/#google-cloud-mcp) 後，代理程式處理你在 Slack 私訊中傳來的即時訊息時可使用管理員啟用的工具，包括 IAM 允許的寫入操作。此授權不會讓電腦上的程式登入。

`/workspace` 可讀寫，不掛載其他 Office。`/shared` 下只提供唯讀共用記憶與技能。設定、工作階段紀錄與受管理的憑證保留在主機。使用 `mikan office list` 查詢 Office，備份時一起保存主機狀態與工作檔案。

[工作階段](/zh-tw/sessions/) · [技能](/zh-tw/skills/) · [設定](/zh-tw/configuration/) · [核心介面](/zh-tw/core-interfaces/)
