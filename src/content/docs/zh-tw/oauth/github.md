---
title: GitHub
---

在 DM 透過 OpenConnector 連結帳號。執行 `/login` 查看可用服務。

在自己的 DM 傳送 `/login github`（Slack 用 `/pi-login github`）並確認帳號。從下一則訊息開始，這個 DM 裡的 `git` 和 `gh` 就會以你的身分透過 HTTPS 運作，新的 commit 也會使用你的 GitHub 名稱和 noreply 信箱。SSH 格式的 GitHub remote 會自動改走 HTTPS。Sandbox 內不需要任何設定：token 留在主機，由主機加到送往 GitHub 的請求。頻道不會沿用 DM 的登入。在共用電腦上另行登入後，其他人也能使用該帳號。

管理員需要使用支援 [Git over HTTPS](https://github.com/geminixiang/mikan/blob/main/docs/testing/github-computer.md) 的 OpenConnector。沒有的話，已連結的帳號仍可使用 GitHub 操作，但不能用 `git` 或 `gh`。不支援 Git LFS、release 檔案上傳，以及超過 128 MiB 的上傳或 1 GiB 的下載。GitHub adapter 的 host 身分是另一回事。

參考[個人帳號](/zh-tw/sandbox/vault/)和 [2.0 升級指南](/upgrade-2.0.0/)。
