---
title: GitHub
---

DM で OpenConnector に個人アカウントを連携します。`/login` で使えるサービスを確認してください。

自分の DM で `/login github`（Slack では `/pi-login github`）を送り、アカウントを確認します。次のメッセージから、その DM の `git` と `gh` は HTTPS 経由であなたとして動作し、新しい commit にはあなたの GitHub 名と noreply アドレスが使われます。SSH 形式の GitHub remote は HTTPS に切り替わります。sandbox 側の設定は不要です。token は host に残り、GitHub へのリクエストに host が付加します。チャンネルに DM の連携は引き継がれません。共有コンピューターで別途ログインすると、他の人もそのアカウントを使えます。

operator は [Git over HTTPS](https://github.com/geminixiang/mikan/blob/main/docs/testing/github-computer.md) に対応した OpenConnector を使う必要があります。対応していない場合、GitHub アクションは使えますが `git` と `gh` は使えません。Git LFS、release ファイルのアップロード、128 MiB を超える送信、1 GiB を超える受信には対応していません。GitHub adapter のホスト認証とは別です。

[個人アカウント](/ja/sandbox/vault/)と[2.0 アップグレード](/upgrade-2.0.0/)を参照してください。
