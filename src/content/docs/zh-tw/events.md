---
title: 事件
description: 透過 event tool 管理的排程 agent 執行之事件格式與處理流程。
---

告訴 Mikan 要做什麼、時間、時區和是否重複。例如：「每週一到週五，台北時間 17:38 在這裡提醒我寄報告。」要改時間，直接請 Mikan 修改原本的提醒。如果不確定有沒有存好，先請它列出現有事件，避免重複建立。

綁定 [SSH 專案](/zh-tw/sandbox/ssh-projects/)的 Slack 私訊無法執行排程。請在綁定前取消既有提醒，否則無法啟動。

## 事件檔案放在哪裡

事件紀錄存放在 host 端的 `~/.mikan/conversations/<office-key>/events/`，不在 workspace 內，也不會掛載進任何 sandbox。agent 只能透過 `event` tool 管理事件，而且只能接觸目前 Office 自己的紀錄：其他 Office 的檔名會回報「not found」，`list` 只列出目前 Office 的事件，`create` 不會覆蓋既有檔案。刪除紀錄會立即取消對應的 timer 或 cron。

請僅在升級前使用 1.8.x 版本執行 `mikan migrate`。2.0 已移除此指令。 [1.8.x → 2.0](/upgrade-2.0.0/#0-finish-state-migrations-on-18x)

## 事件類型

以下是一般 Office 事件檔案的範例，不是工具參數。傳送目標由主機填入。

### 立即

紀錄一建立就會排入佇列。例如，代理可以在當前回合結束前安排後續工作。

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
  "thread": "1700000000.000001",
  "text": "Remind the team to post daily updates here.",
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

| 欄位               | 說明                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `platform`         | 目標 bot 平台（例如 `slack`）。若省略，當兩個平台共用同一個 raw conversation id 時，這個檔案就會有歧義     |
| `conversationId`   | 要發送到的原始平台頻道或 DM ID——不是 office key                                                            |
| `conversationKind` | `"shared"`（頻道）或 `"direct"`（DM）                                                                      |
| `thread`           | 討論串、回覆或主題的[工作階段](/zh-tw/sessions/)後綴（選填）。主機只記錄後綴，不寫入完整的工作階段識別碼。 |
| `parentMessageId`  | 回覆 Discord 訊息時，主機會將後綴存入此欄位，而非 `thread`。                                               |
| `userId`           | 請求者的平台使用者 ID，不是帳號授權憑證。                                                                  |

## Session 綁定

Office 的立即、單次和週期事件都會在建立時所在的私訊、頻道、討論串或主題中，與使用者的訊息一起排隊，逐一執行並在原處回覆。工作階段忙碌時，提醒可能延遲；產生長篇報告也可能讓下一則訊息多等一會兒。

事件是系統通知，不會以你的名義發言。它會讀取工作階段歷史並將結果留在其中，但不會繼承上一位發言者的個人工具。指令仍可使用整台電腦已有的權限。

個人排程也用同一個 `event` 工具管理。即使在私訊中，預設建立的也是 Office 事件。若任務需要你的個人帳號，請在已驗證身分的私訊中說明。Mikan 會用 `personal: true` 建立單次或週期任務。主機會核對擁有者身分，並透過個人回合日誌傳送。用 `update` 修改個人排程時，擁有者和傳送目標不變，舊版建立的排程也一樣。修改 Office 事件不會把它變成個人排程。

修改或取消個人排程時，請由本人回到原本的私訊或討論串操作。再次修改前，先列出排程以取得目前的檔名。

## 討論串目標

想在哪裡收到提醒，就在那裡提出要求。主機會自動為 `event` 工具填入傳送目標。在別處編輯提醒不會改變傳送目標。若要移動，請先取消，再到目標工作階段重新建立。

沒有 `thread` 的舊檔案仍會送到頂層。可以用 `history` 查看過去單獨執行的週期事件。

## 生命週期

以下規則適用於 Office 事件。對於個人週期排程，Mikan 會在重新啟動後通知你停機期間錯過的次數，不會補跑。

- 立即和單次事件在佇列接受時刪除紀錄，不等到回覆送達。入列失敗或結果不明時，先查看日誌並核實結果再決定是否重新排程。
- mikan 停止期間到期的單次事件，會在 mikan 啟動時補觸發，晚到但不會遺失。
- 週期事件紀錄會保留，使用 `event` 工具取消。
