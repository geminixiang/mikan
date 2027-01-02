---
title: Portal 認証と capability モデル
description: mikan admin、login、session portal が使う短期 capability token の権限モデル。
---

Admin、login、session の portal は別のリンクを使います。リンクは他人に渡さないでください。

以下のスラッシュコマンドは Discord と Telegram の例です。Slack では `/pi-admin`、`/pi-login`、`/pi-compact`、`/pi-desktop`、`/pi-session` を使います。

[SSH プロジェクト](/ja/sandbox/ssh-projects/)を設定した Slack DM では Session View は読み取り専用です。管理画面でモデル設定とセッションリンクは利用できますが、ワークスペースやスキルにはアクセスできません。ポータルから接続先の変更やログインはできません。

## Admin portal

DM で `/admin` を実行すると、その DM の設定、ローカルスキル、workspace のプレビュー、イベントだけを管理できます。全体設定、スキル、モデル、MCP はホストで編集してください。[設定](/ja/configuration/) を参照してください。1.8 では DM の admin リンクから全体のスキルを変更できましたが、2.0 ではできません。

## Login portal

DM で `/login` を実行して対象サービスを確認し、`/login <service>` で接続します。リンクは本人専用で、有効期限が短く、1 回だけ使えます。他人のリンクは開かないでください。プロバイダーからアカウント情報が返れば、接続後に DM で確認できます。個人アカウントを利用できない場合も `/login` に表示されます。

## Session view

Session リンクは対象の履歴を表示します。個人アカウントを使う権限はありません。

`/compact`、`/desktop`、`/session` などのコマンドは元のチャットアプリで送信してください。リンクだけでセッションを変更したり、リンクを発行した人に非公開の返信を送ったりしないように、Session View は実行前にコマンドを拒否し、下書きを残します。「`/compact` は何をするの？」のような質問は送信できます。

`202` はメッセージの受け付けを示すだけで、実行の確認ではありません。「outcome unknown」と表示されたら、操作を繰り返す前に結果を確認してください。セッションを開き直しても自動で再送されません。結果が不明な間は、同じリンクから同じ送信 ID で再試行すると `409` が返ります。新しいリンクでは同じ履歴が表示されますが、送信は新しいリクエストになります。
