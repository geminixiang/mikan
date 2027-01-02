---
title: Telegram 接続
description: BotFather privacy、long polling、reply-scoped sessions、commands、files、返信形式 を設定します。
---

## セットアップ

1. [@BotFather](https://t.me/BotFather) で bot を作成し、token をコピーします。
2. 別の明示的な連携が通常の group messages を必要としない限り、BotFather privacy mode を有効にしておいてください。`/setprivacy` で無効にして配信範囲を広げても、mikan は宛先になっていないメッセージには返信しません。
3. bot を各 group に追加し、messages または files の読み取りと送信に必要な group/admin permissions だけを付与します。
4. token を設定し、mikan を起動します：

```bash
export TELEGRAM_BOT_TOKEN="..."
mikan /path/to/workspace
```

mikan は long polling を使用します。公開 Telegram webhook は不要です。

## イベントソースと trigger

Adapter は次を処理します：

- private、group、supergroup messages
- `/login`、`/session`、`/desktop`、`/model`、`/stop`、`/compact`、`/admin` — command menu は `setMyCommands` を通じて `src/adapters/commands/manifest.ts` から登録されるため、共通インベントリからずれることはありません
- replies、photos、documents

プライベートメッセージには直接応答します。グループの通常メッセージでは、返信やトピック内でも `@ユーザー名` で bot をメンションしてください。返信するだけでは起動しません。

## Session ルール

グループの返信やフォーラムのトピックは独立したセッションを使い、メインセッションの履歴を引き継ぎません。

| 状況                                     | Session identity                   |
| ---------------------------------------- | ---------------------------------- |
| 個人チャットまたはグループのトップレベル | `chatId`                           |
| グループでの返信                         | `chatId:repliedMessageId`          |
| フォーラムのトピック                     | `chatId:topic-<message_thread_id>` |

個人チャットのトピックでは、通常の DM 処理で受けた依頼とその返信候補はトピックのセッションを使います。操作コマンドやトピック識別子のない旧ボタンは引き続きメインのセッションを使います。どちらも元のトピックに返信します。返信候補を選んでも個人アカウントへのアクセス権は付与されません。

## 返信と添付ファイル

グループでは Markdown を Telegram のリッチメッセージとして送信します。長い返信を分割しても、各部分は元のトピック内か、同じ親メッセージへの返信として送られます。個人チャットの回答はプレーンテキストです。切断後に同じボットが再接続すると、分割済みの個人宛て回答の未送信部分から再開できます。送信を試みて結果を確認できなかった部分は再送しません。再度依頼する前にチャットを確認してください。

受信した photos と documents は、他の adapter と同じ共通ヘルパーを通じて、Telegram file API 経由で conversation office の `/workspace` directory に `attachment-<uuid>-<index>-<sanitized-name>` としてダウンロードされます。voice、audio、video、stickers、polls などの他の media types は、同等の inbound attachments として処理されません。

## Stop 動作

`/stop` とテキスト `stop` は通常の trigger 判定より先に処理されます。mikan はまず現在の scoped session を対象とし、group では対象が明確な場合に限り、唯一実行中の scoped session へ fallback できます。
