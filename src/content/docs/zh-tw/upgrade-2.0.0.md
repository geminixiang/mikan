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

啟動還原副本前，請在已停止的原環境和副本各執行一次 `mikan office preflight`。`personal-schedule-unmatched` 表示複製後檔案與登記不符，個人排程不會按原登記觸發；`schedule-replay-risk` 表示待處理的通知和複製的檔案可能導致重複執行。請和原使用者核對目的地、傳送與外部操作結果，切換時只由本人在私訊重建確定遺失的未來任務。不要重試結果未知的操作。已刪除的檔案和已接收的通知需另行核對。

如果 1.8.x 遷移中斷，請將失敗副本另行保留，還原遷移前的配對備份，並在重試前核對及處理已發生的外部影響。已發布的 `0015-host-owned-office-state` 步驟中，如果 `auto-reply.jev` 和 `auto-reply` 都存在，刪除 `auto-reply.jev` 後中斷，重試可能在沒有提示的情況下把 Slack 自動回覆模式從 `jev` 改成 `on`。

如果主要與連結工作樹都已搬移，請只在採用新配置的隔離容器內用副本測試，並明確傳入兩個已核對的路徑：`git -C /workspace/scratch/main worktree repair /workspace/scratch/task`。如果連結工作樹少了 `.git` 指標，請先比對配對的備份，不要根據預檢結果猜測並重建指標。

[Office 事件](/zh-tw/events/)現在會讀取建立時所在工作階段的歷史。Slack 的 Metabase 報告若沿用舊雜湊，仍會執行，但無法存取 Metabase，頂層報告也不例外。請使用新版程式執行 `mikan office schedules`，逐一核對目標與內容後再核准 v2 雜湊。舊版會忽略 `thread`，可能把回覆送到頂層。降級前請停用討論串和主題中的計時器，等待已排入佇列的工作完成。

停掉所有寫入程序，驗證工作區、狀態與設定可以一起還原。處理舊容器和共用帳號後，再按手冊[切換主機聊天紀錄](/upgrade-2.0.0/#host-history-cutover)。回復時使用配對的舊資料和原執行檔；不要用舊版開啟已升級的資料。

## 從較早的 2.0 測試版升級

停止寫入，將狀態、工作區、設定與 OpenConnector 一起備份。首次啟動時，舊版留下、無法確認是否已送達的啟動失敗通知不會重送。看到 `Setup notice unconfirmed` 時，請查閱原對話與實際執行結果。沒看到通知不代表工作沒開始，請勿為了驗證而重送請求。

若 Slack 辦公室因無法續接中斷工作而暫停，請先排除綁定問題，再於 24 小時的復原期限內重新啟動 mikan。舊版程式開啟升級後的日誌可能重送通知。回復前請核對已執行的外部操作，再一併還原升級前的備份與程式版本。
