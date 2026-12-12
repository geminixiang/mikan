---
title: Portal 認証と capability モデル
description: mikan admin、login、session portal が使う短期 capability token の権限モデル。
---

Admin、login、session の portal は別のリンクを使います。リンクは他人に渡さないでください。

## Admin portal

DM で `/admin` を実行すると、その DM の設定、ローカルスキル、workspace のプレビュー、イベントだけを管理できます。全体設定、スキル、モデル、MCP はホストで編集してください。[設定](/ja/configuration/) を参照してください。1.8 では DM の admin リンクから全体のスキルを変更できましたが、2.0 ではできません。

## Login portal

DM で `/login` を実行して対象サービスを確認し、`/login <service>` で接続します。リンクは本人専用で、有効期限が短く、1 回だけ使えます。他人のリンクは開かないでください。プロバイダーからアカウント情報が返れば、接続後に DM で確認できます。個人アカウントを利用できない場合も `/login` に表示されます。

## Session view

Session リンクは対象の履歴を表示します。個人アカウントを使う権限はありません。
