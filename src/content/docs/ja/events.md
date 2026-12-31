---
title: イベント
description: event tool で管理するスケジュール済み agent 実行のイベント形式と処理フロー。
---

## イベントファイルの置き場所

イベントレコードは host 側の `~/.mikan/conversations/<office-key>/events/` に保存され、workspace 内には置かれず、どの sandbox にもマウントされません。agent は `event` tool だけでイベントを管理でき、到達できるのは現在の Office 自身のレコードのみです。他の Office のファイル名は「not found」になり、`list` は現在の Office のイベントだけを返し、`create` は既存ファイルを上書きしません。レコードを削除すると対応する timer や cron が即座に取り消されます。

`mikan migrate` はアップグレード前に 1.8.x のバイナリでのみ実行します。2.0 では使えません。 [1.8.x → 2.0](/upgrade-2.0.0/#0-finish-state-migrations-on-18x)

## イベントタイプ

### 即時

レコードを作成するとすぐにキューに入ります。たとえば、エージェントが現在のターンを終える前に次の作業を予約できます。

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

### 単発

指定時刻に一度だけ起動します。リマインダーや将来の callback に適しています。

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

`at` は `Z` または明示的な `±HH:MM` UTC offset で終わる ISO 8601 タイムスタンプでなければなりません。

### 定期

cron スケジュールに従って起動します。ファイルが削除されるまで残り続けます。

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

Cron 形式: `minute hour day-of-month month day-of-week`

よく使うスケジュール:

- `0 9 * * *` — 毎日 09:00
- `0 9 * * 1-5` — 平日 09:00
- `0 0 1 * *` — 毎月 1 日の午前 0 時

## ルーティングフィールド

`type`、`conversationId`、`text` はすべてのイベントファイルで必須です。その他は任意で、タイプ固有のフィールド（`at`、`schedule` + `timezone`）はそのタイプでのみ必須です。schema を所有するのは `src/events/index.ts` であり、すべての reader と writer はその parser と builder を経由します。

| フィールド         | 説明                                                                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `platform`         | 対象 bot プラットフォーム（例: `slack`）。省略すると、生の conversation id を共有する 2 つのプラットフォームがある場合に曖昧になります |
| `conversationId`   | 送信先の生のプラットフォームチャンネルまたは DM ID。office key ではありません                                                          |
| `conversationKind` | `"shared"`（チャンネル）または `"direct"`（DM）                                                                                        |
| `thread`           | スレッド、返信、トピックを表す[セッション](/ja/sessions/)の接尾辞（任意）。ホストはキー全体ではなく接尾辞だけを記録します。            |
| `parentMessageId`  | Discord のメッセージへの返信では、ホストが `thread` の代わりにここに接尾辞を保存します。                                               |
| `userId`           | 依頼者のプラットフォーム ID。アカウント権限の証明にはなりません。                                                                      |

## Session バインディング

Office の即時・単発・定期イベントは、作成した DM、チャンネル、スレッド、トピックで人のメッセージと同じキューに入ります。1 ターンずつ実行し、同じ場所に返信します。処理中の作業でリマインダーが遅れたり、長いレポートで次の質問への回答が遅れたりすることがあります。

イベントは依頼者の発言ではなくシステム通知です。セッションの履歴を参照し、結果もそこに残しますが、直前の発言者の個人用ツールは引き継ぎません。コマンドはコンピューター全体に付与された権限を引き続き使えます。個人用の DM スケジュールは別に処理します。

## スレッドの指定

返信が欲しいスレッドでリマインダーを依頼してください。ホストが `event` ツールの送信先を自動で設定します。別の場所で編集しても送信先は変わりません。移動するには、先に取り消してから移動先で作り直します。

`thread` のない既存のファイルは引き続きトップレベルが送信先です。以前の定期実行は `history` で確認できます。

## ライフサイクル

- 即時・単発イベントの記録は返信時ではなく、キューが受け付けた時点で削除されます。受付に失敗した場合や結果が不明な場合は再登録する前にログと実行結果を確認してください。
- mikan が停止している間に時刻を過ぎた単発イベントは、起動時に遅れて実行されます。
- 定期イベントは `event` ツールで取り消すまで残ります。
