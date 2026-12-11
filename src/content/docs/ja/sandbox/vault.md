---
title: Vault
description: mikan が credentials を保存し、各 run に送信者本人のログインだけを渡す仕組み。
---

## State directory と vault の場所

state directory のデフォルトは次のとおりです：

```text
~/.mikan/
```

重要な内容：

```text
~/.mikan/
├── settings.json
├── conversations/
│   └── <office-key>/
│       └── settings.json
└── vaults/
    ├── <office-key>/          # ある人の credentials（その人の DM office）
    └── extensions/            # legacy reserved namespace。load/mount されない
```

グローバル設定ファイルは `~/.mikan/settings.json` にあります。Conversation overrides は host-only の `~/.mikan/conversations/<office-key>/settings.json` にあります。従来の `<working-directory>/<conversationId>/settings.json` は一度移行され、その後は無視されます。conversation directory は sandbox に読み書き可能で mount されるため、settings は意図的にその外側に置かれています。

起動時、mikan は world-writable または現在のユーザー所有でない `~/.mikan` の使用を拒否します。新しく作成される state/vault directories と credential files には private modes が使われますが、既存の group/world-readable state directory は自動的には制限されません。`chmod 0700 ~/.mikan` を使用してください。

## すべての credentials に 1 つのルール

credentials は送信者に従います（[ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-credentials-follow-the-sender.md)）。mikan はキーをサービスごとに 1 つの表でまとめます：GitHub、Google Workspace CLI、Google Cloud SDK、Sentry、OpenAI、Anthropic、Gemini、OpenRouter、Vercel、Cloudflare。その他のキーはそれぞれ独立したサービスです。自分のメッセージで run が始まり、ボットとの DM で `/login` によりそのサービスを連携している場合、run は**自分の credential** を受け取ります。そうでなければそのサービスには**何も渡らず**、agent はボットに `/login <service>` を DM するよう案内します。ログインは DM の vault に署名付きマーカーとともに保存され、ボットとの DM ができた後は DM、チャンネル、スレッドのどこでも使われます。

共有やデプロイ全体の credentials はありません。session リンク、ボタン、スラッシュコマンド、スケジュール、イベント、バックグラウンドジョブ、アプリが投稿した Slack メッセージ、履歴から応答したメッセージには credentials が一切渡りません。会話自身の vault は何も提供しません。チーム全体で使う連携は vault キーではなく MCP サーバーか OpenConnector に置きます。

vault には `env` ファイル（`KEY=value`）と、ファイル型の credentials のファイル（`gws.json`、`gcloud-adc.json`）があります。run ごとに mikan はあなたの env 値を渡し、あなたのファイルを `/run/mikan/credentials/<run>/` にコピーして、そのサービスの env キー（例：`GOOGLE_APPLICATION_CREDENTIALS`）をそこに向けます。ファイルは run の終了時に削除されます。vault ディレクトリはマウントされません。

自分の credentials を使う run は、あなたとこの会話専用の sandbox コンテナで実行されるため、他の人のプロセス（バックグラウンドジョブを含む）からは読めません。ただしこのコンテナも会話の共有 workspace で動きます。ここで他の人が書いたスクリプト、ビルドファイル、skill が、あなたの credentials を持ったままそこで実行されることがあります。自分の credentials は、それを預けてもよいメンバーのいる会話でだけ使ってください。ボットとの DM では workspace に書き込むのはあなただけです。バックグラウンドジョブは会話のコンテナで credentials なしに実行されるので、自分として行う作業は通常の run で行ってください。ジョブを止めるには `touch <job dir>/stop` を実行します。

プラットフォームの bot token などの daemon の秘密は sandbox に入りません。自分の credential は `/login forget <service>` で削除し、提供元で mikan のアクセスを取り消してください。

office key はプラットフォーム名と、そのプラットフォームの生の会話 id をまとめてハッシュして作るため、生の id が同じ 2 つのプラットフォームが互いの credentials を解決することはありません。

## `/pi-login`

DM / private message で次を実行します：

```text
/pi-login
```

`/login` も同じコマンドとして受け付けられます。Slack には `/pi-` 綴りが登録されています。

mikan はあなた自身の credentials 用に 15 分間有効な onboarding link を生成します。Web ページでは表にあるサービスの API キーやその他任意のキーを保存でき、GitHub・Google Cloud SDK・Google Workspace CLI でサインインできます。`/login forget <service または KEY>` で削除できます。

このコマンドは DM / private messages でのみ使用でき、共有チャンネル内の他人が credential onboarding link を取得することを防ぎます。この link は bearer capability であり、credential の書き込みまたは OAuth callback が完了した時点で消費されます。[Portal 認証と capability モデル](/ja/portal-auth-model/) を参照してください。

## link server の有効化

本番デプロイでは公開 URL を設定します：

```bash
export LINK_URL="https://mikan.example.com"
```

`LINK_PORT` が未設定の場合、`LINK_URL` が存在すると mikan はデフォルトで port `8181` を使用します。

明示的に指定することもできます：

```bash
export LINK_PORT=8181
```

ローカルテストだけなら、次だけを設定しても構いません：

```bash
export LINK_PORT=8181
```

このとき `/login` link は次を使用します：

```text
http://localhost:8181
```

OAuth callback URL は次のとおりです：

```text
<LINK_URL>/oauth/callback
```
