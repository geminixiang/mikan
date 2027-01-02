---
title: mikan アーキテクチャ
description: mikan のプラットフォーム接続、conversation office、セッション、agent、sandbox、vault、web portal がどう連携するかを説明します。
---

![mikan システムアーキテクチャ](../assets/architecture.svg)

図と以下の管理機能は既定の OCI 構成を示します。[SSH プロジェクト](/ja/sandbox/ssh-projects/)を設定した Slack DM でも本人確認、セッション、配信はホストが担当します。Pi Env はホストのマウントや連携アカウントなしで接続先のファイル操作とコマンド実行を行います。

## メッセージが届いてから返信するまで

1. [アダプター](/ja/platform-adapters/)が Slack、Discord、Telegram のイベント、または実験的な GitHub webhook を受け取ります。ホストは送信者、インストール先、送信先を検証し、会話とは別に各依頼を記録します。
2. ランタイムは Office を選び、セッションごとに処理を並べます。ツールの権限はその実行だけに付与され、メッセージをコピーしても移りません。
3. Pi Durable がモデルとツールの実行を、Pi Env が Office のコンピューターでのファイル操作とコマンド実行を担当します。ホストは OpenConnector 経由で[連携アカウント](/ja/sandbox/vault/)にアクセスします。チャンネルはメンバーの個人接続を引き継ぎません。
4. 返信は元の送信先に届きます。モデルの完了と配信確認は別です。書き込みの結果が不明な場合は再送せず、先に相手側の状態を確認します。

## 何が残るか

Office ごとにメインの[セッション](/ja/sessions/)と永続的なコンピューターがあります。スレッドはファイルを共有しますが、会話全体は同期しません。確認済みの返信から分岐できるのは検証済み DM のスレッドだけです。[Office のイベント](/ja/events/)は作成元のセッションの履歴とキューを使いますが、直前の発言者の権限は引き継ぎません。`start_job` は使い捨てコンテナでコマンドを実行します。GitHub のレビューのスレッドは、そのプルリクエストと同じセッションを使います。

本人確認済みの Slack DM では、`uv` と `npm` はプロジェクトを置いているコンピューターで動きます。[Artifact Registry](/ja/sandbox/vault/#artifact-registry) 用に Google Cloud を連携している間は、ビルドフックやバックグラウンドプロセスを含む、そのコンピューター上の全プロセスが管理者の許可したリポジトリからパッケージを読み取れます。Google の OAuth トークンはこのコンピューターには渡されません。

[Google Cloud MCP](/ja/oauth/google-cloud-sdk/#google-cloud-mcp) に別途同意すると、Slack DM で本人から届いたメッセージへの応答時に、エージェントが管理者の許可したツールを使えます。IAM が許す書き込みも可能です。コンピューター上のプログラムにはログインしません。

`/workspace` は読み書き可能です。他の Office はマウントしません。`/shared` の共有メモリとスキルは読み取り専用です。設定、セッション記録、管理対象の認証情報はホストに置きます。`mikan office list` で Office を確認し、作業ファイルとホストの状態を一緒にバックアップしてください。

[セッション](/ja/sessions/) · [スキル](/ja/skills/) · [設定](/ja/configuration/) · [インターフェース](/ja/core-interfaces/)
