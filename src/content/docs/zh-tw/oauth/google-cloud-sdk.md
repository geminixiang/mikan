---
title: Google Cloud
---

在自己的 Slack 私訊中請 Mikan 連結 Google Cloud，或傳送 `/pi-login google_cloud`。確認前，請核對帳號並了解 [Artifact Registry 的存取範圍](/zh-tw/sandbox/vault/#artifact-registry)。連結期間，**這台私訊電腦上的所有程序**都能從管理員允許的套件庫讀取套件，無須逐次核准安裝。

此連結不提供一般的 Cloud 存取權限，不會登入 `gcloud` 或設定 Application Default Credentials。傳送 `/pi-login forget google_cloud` 可停止新的讀取。已下載的檔案和快取可能仍會保留。

這項連結不能查詢 Cloud Logging、Cloud Run 服務設定或 IAM 政策。MCP 搜尋結果為空是正常的，不能據此判斷 IAM 權限。

參考[個人帳號](/zh-tw/sandbox/vault/)和 [2.0 升級指南](/upgrade-2.0.0/)。
