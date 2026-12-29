---
title: 升級至 2.0 前的檢查
slug: zh-tw/upgrade-2.0.0
description: 辨認正確的舊版遷移、主機歷史切換與回復流程。
---

請先以配對的狀態與工作區副本演練測試版。這份文件不授權正式環境切換或穩定版發布。 [2.0 release gates](https://github.com/geminixiang/mikan/blob/main/docs/2.0.md)

使用 Workspace 或 Sentry 時，請[先升級所有 OpenConnector 工作程序](/zh-tw/sandbox/vault/)，驗證帳號限制生效後再啟用個人存取。

請以[完整升級手冊（英文）](/upgrade-2.0.0/)為準。先確認原始版本，再選擇操作順序：

- **1.8.x**：先用原本的 1.8.x 執行檔完成 [State 遷移](/upgrade-2.0.0/#0-finish-state-migrations-on-18x)。2.0 沒有 `mikan migrate`。
- **2.0 beta.5**：不要套用 1.8.x 遷移。先在成對副本上執行 [Office 預檢](/upgrade-2.0.0/#read-only-path-preflight)。預檢不會移動檔案。

如果 1.8.x 遷移中斷，請將失敗副本另行保留，還原遷移前的配對備份，並在重試前核對及處理已發生的外部影響。已發布的 `0015-host-owned-office-state` 步驟中，如果 `auto-reply.jev` 和 `auto-reply` 都存在，刪除 `auto-reply.jev` 後中斷，重試可能在沒有提示的情況下把 Slack 自動回覆模式從 `jev` 改成 `on`。

如果主要與連結工作樹都已搬移，請只在採用新配置的隔離容器內用副本測試，並明確傳入兩個已核對的路徑：`git -C /workspace/scratch/main worktree repair /workspace/scratch/task`。如果連結工作樹少了 `.git` 指標，請先比對配對的備份，不要根據預檢結果猜測並重建指標。

停掉所有寫入程序，驗證工作區、狀態與設定可以一起還原。處理舊容器和共用帳號後，再按手冊[切換主機聊天紀錄](/upgrade-2.0.0/#host-history-cutover)。回復時使用配對的舊資料和原執行檔；不要用舊版開啟已升級的資料。
