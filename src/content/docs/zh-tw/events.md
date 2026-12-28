---
title: 事件
description: 透過 event tool 管理的排程 agent 執行之事件格式與處理流程。
---

## 事件檔案放在哪裡

事件紀錄存放在 host 端的 `~/.mikan/conversations/<office-key>/events/`，不在 workspace 內，也不會掛載進任何 sandbox。agent 只能透過 `event` tool 管理事件，而且只能接觸目前 Office 自己的紀錄：其他 Office 的檔名會回報「not found」，`list` 只列出目前 Office 的事件，`create` 不會覆蓋既有檔案。刪除紀錄會立即取消對應的 timer 或 cron。

請僅在升級前使用 1.8.x 版本執行 `mikan migrate`。2.0 已移除此指令。 [1.8.x → 2.0](/upgrade-2.0.0/#0-finish-state-migrations-on-18x)

## 事件類型

### 立即

紀錄一建立就會執行，例如 agent 在回合結束時替自己排的接續工作。

```json
{
  "type": "immediate",
  "platform": "slack",
  "conversationId": "C123",
  "conversationKind": "shared",
  "userId": "U123",
  "text": "New GitHub issue opened"
}
```

### 單次

在指定時間觸發一次。適合提醒事項與未來的 callback。

```json
{
  "type": "one-shot",
  "platform": "slack",
  "conversationId": "C123",
  "conversationKind": "shared",
  "userId": "U123",
  "text": "Remind Mario about dentist",
  "at": "2025-12-15T09:00:00+01:00"
}
```

`at` 必須是以 `Z` 或明確的 `±HH:MM` UTC offset 結尾的 ISO 8601 時間戳記。

### 週期性

依 cron 排程觸發。會持續存在，直到檔案被刪除。

```json
{
  "type": "periodic",
  "platform": "slack",
  "conversationId": "C123",
  "conversationKind": "shared",
  "userId": "U123",
  "text": "Check inbox and summarize",
  "schedule": "0 9 * * 1-5",
  "timezone": "Asia/Taipei"
}
```

Cron 格式：`minute hour day-of-month month day-of-week`

常見排程：

- `0 9 * * *` — 每天 09:00
- `0 9 * * 1-5` — 平日 09:00
- `0 0 1 * *` — 每月第一天午夜

## 路由欄位

每個事件檔案都必須有 `type`、`conversationId` 與 `text`；其餘為選填，而各類型專屬的欄位（`at`、`schedule` + `timezone`）在該類型中則是必填。schema 由 `src/events/index.ts` 擁有——每個讀取者與寫入者都會經過它的 parser 與 builder。

| 欄位               | 說明                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `platform`         | 目標 bot 平台（例如 `slack`）。若省略，當兩個平台共用同一個 raw conversation id 時，這個檔案就會有歧義 |
| `conversationId`   | 要發送到的原始平台頻道或 DM ID——不是 office key                                                        |
| `conversationKind` | `"shared"`（頻道）或 `"direct"`（DM）                                                                  |
| `userId`           | 請求者的平台使用者 ID，不是帳號授權憑證。                                                              |

## Session 綁定

事件內容應自成一體。office 排程器在主工作階段執行立即和單次事件。週期事件每次使用新的工作階段和佇列，但共用 office 的電腦和檔案。`event-run-` 開頭的後綴不是平台討論串。DM 個人排程另行處理。

## Thread 目標

事件會以頂層訊息送達。不應把它們埋在歷史 thread 或回覆串中。

agent 可用的 `event` tool 會自動填入路由欄位。請使用它，不要手寫 JSON。

## 生命週期

- 立即和單次事件在佇列接受時刪除紀錄，不等到回覆送達。入列失敗或結果不明時，先查看日誌並核實結果再決定是否重新排程。
- mikan 停止期間到期的單次事件，會在 mikan 啟動時補觸發，晚到但不會遺失。
- 週期事件紀錄會保留，使用 `event` 工具取消。
