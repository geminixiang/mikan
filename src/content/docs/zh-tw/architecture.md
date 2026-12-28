---
title: mikan 架構
description: 了解 mikan 的平台接入、conversation office、工作階段、agent、sandbox、vault 與 web portal 如何串接。
---

![mikan 系統架構](../assets/architecture.svg)

## 從訊息到回覆

1. [平台接入層](/zh-tw/platform-adapters/)接收 Slack、Discord、Telegram 事件或實驗性的 GitHub webhook。主機核對來源、發送者與目的地。工作日誌分別識別每次請求，不把整段對話當成同一份工作。
2. Runtime 選定 Office，按工作階段排隊。工具由主機為當次工作授權，複製訊息不會複製權限。
3. Pi Durable 負責模型與工具執行。Pi Env 在 Office 電腦上操作檔案及執行命令。[連結帳號](/zh-tw/sandbox/vault/)由主機透過 OpenConnector 代理，頻道不會沿用成員的個人連線。
4. 回覆送回原目的地。模型完成不代表平台已確認收件。寫入結果不明時，先核對遠端狀態，不要重送。

## 什麼會保留？

每個 Office 有一個主要[工作階段](/zh-tw/sessions/)與一台持續使用的電腦。討論串共用檔案，不自動同步所有對話。只有經驗證的私訊討論串可以從已確認的回覆分支。非個人週期[通知](/zh-tw/events/)每次使用新的工作階段。背景工作與經核准的私有依賴安裝使用拋棄式容器。 GitHub 程式碼審查討論串沿用該 PR 的工作階段。

`/workspace` 可讀寫，不掛載其他 Office。`/shared` 下只提供唯讀共用記憶與技能。設定、工作階段紀錄與受管理的憑證保留在主機。使用 `mikan office list` 查詢 Office，備份時一起保存主機狀態與工作檔案。

[工作階段](/zh-tw/sessions/) · [技能](/zh-tw/skills/) · [設定](/zh-tw/configuration/) · [核心介面](/zh-tw/core-interfaces/)
