---
title: Telegram 接入
description: 設定 BotFather privacy、long polling、reply-scoped sessions、commands、files 與 回覆格式。
---

## 設定

1. 使用 [@BotFather](https://t.me/BotFather) 建立 bot 並複製 token。
2. 除非其他明確整合需要一般群組訊息，否則保留 BotFather privacy mode。Privacy mode 限制群組訊息送達；使用 `/setprivacy` 停用它也不會讓 mikan 回覆未被明確指向的訊息。
3. 將 bot 加入每個群組，且僅授予讀取與傳送訊息或檔案所需的 group/admin permissions。
4. 設定 token 並啟動 mikan：

```bash
export TELEGRAM_BOT_TOKEN="..."
mikan /path/to/workspace
```

mikan 使用 long polling；不需要公開 Telegram webhook。

## 事件來源與觸發條件

Adapter 處理：

- private、group 與 supergroup 訊息
- `/login`、`/session`、`/stop` 與 `/model`——指令選單是透過 `setMyCommands` 從 `src/adapters/commands/manifest.ts` 註冊的，因此絕不會與共用清單脫節
- replies、photos 與 documents

私人訊息會直接觸發。群組訊息需要指向 bot 的 command、mention 或支援的 reply context。Telegram 必須先將訊息送達 bot；擴大送達範圍不會繞過明確觸發條件。

## Session 規則

群組回覆和論壇主題是同一個聊天室中的分支。

| 情境           | Session identity                   |
| -------------- | ---------------------------------- |
| 私訊或群組頂層 | `chatId`                           |
| 群組回覆       | `chatId:repliedMessageId`          |
| 論壇主題       | `chatId:topic-<message_thread_id>` |

## 回覆與附件

群組回覆使用 Telegram 的格式化訊息呈現 Markdown。長回覆拆分後，每一部分都發到原主題或回覆同一則上層訊息。私訊回覆使用純文字。斷線後，同一個機器人重新連線時可以繼續傳送已規劃的私訊回覆中尚未送出的部分。嘗試傳送但未獲確認的部分不會重送。再次提出請求前，請先檢查聊天紀錄。

收到的 photos 與 documents 會透過 Telegram file API，以其他 adapter 共用的同一個 helper，用 `attachment-<uuid>-<index>-<sanitized-name>` 下載到該對話 office 的 `/workspace` 目錄。Voice、audio、video、stickers 與 polls 等其他 media types 不會當成同等的 inbound attachments 處理。

## Stop 行為

`/stop` 與文字 `stop` 會在一般 trigger decision 前處理。mikan 會先以目前 scoped session 為目標；在群組中，若只有一個目前執行中的 scoped session 且選擇明確，則可 fallback 至該 session。
