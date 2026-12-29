---
title: 2.0 へのアップグレード前の確認
slug: ja/upgrade-2.0.0
description: 旧バージョンの移行、ホストへの履歴移動と復元手順を選びます。
---

状態とワークスペースのコピーを一組としてベータ版でリハーサルします。本番切り替えや安定版の公開を許可するものではありません。 [2.0 release gates](https://github.com/geminixiang/mikan/blob/main/docs/2.0.md)

Workspace または Sentry を使う場合は、[OpenConnector の全ワーカーを先に更新](/ja/sandbox/vault/)し、アカウントの確認が機能することを検証してください。

[完全な手順書（英語）](/upgrade-2.0.0/)に従ってください。最初に現在のバージョンを確認します。

- **1.8.x** では元の 1.8.x バイナリで[状態の移行](/upgrade-2.0.0/#0-finish-state-migrations-on-18x)を完了します。2.0 に `mikan migrate` はありません。
- **2.0 beta.5** には 1.8.x の移行を適用しません。一組のバックアップのコピーに対して [Office の事前確認](/upgrade-2.0.0/#read-only-path-preflight)を実行します。ファイルは移動しません。

1.8.x の移行が途中で止まった場合は、失敗したデータを別に保存して移行前の一組のバックアップを復元し、外部に生じた影響を確認・調整してから再試行します。公開済みの手順 `0015-host-owned-office-state` で `auto-reply.jev` と `auto-reply` が両方あるとき、`auto-reply.jev` の削除後に中断すると、再試行で Slack の自動応答設定が通知なく `jev` から `on` に変わることがあります。

メインとリンク先の作業ツリーが両方とも移動した場合は、隔離した新レイアウトのゲスト内でコピーを使い、確認済みの両方のパスを `git -C /workspace/scratch/main worktree repair /workspace/scratch/task` のように明示します。リンク先の `.git` が欠けている場合は、推測で作り直さず、修復する前に対応するバックアップと照合してください。

書き込みをすべて停止し、ワークスペース、状態、設定を一緒に復元できることを確認します。旧コンテナと共有アカウントを整理し、[チャット履歴をホストに移します](/upgrade-2.0.0/#host-history-cutover)。ロールバックでは元のバイナリと対応するバックアップを使い、更新済みのデータを旧版で開かないでください。
