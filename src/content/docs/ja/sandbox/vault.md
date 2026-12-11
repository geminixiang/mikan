---
title: Vault
description: mikan が credentials を保存し、各 run に共有 profile と送信者自身の credentials を重ねて渡す仕組み。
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
    ├── shared/<name>/         # 共有 profiles（host 上でのみ編集）
    └── extensions/            # legacy reserved namespace。load/mount されない
```

グローバル設定ファイルは `~/.mikan/settings.json` にあります。Conversation overrides は host-only の `~/.mikan/conversations/<office-key>/settings.json` にあります。従来の `<working-directory>/<conversationId>/settings.json` は一度移行され、その後は無視されます。conversation directory は sandbox に読み書き可能で mount されるため、settings は意図的にその外側に置かれています。

起動時、mikan は world-writable または現在のユーザー所有でない `~/.mikan` の使用を拒否します。新しく作成される state/vault directories と credential files には private modes が使われますが、既存の group/world-readable state directory は自動的には制限されません。`chmod 0700 ~/.mikan` を使用してください。

## すべての credentials に 1 つのルール

credentials は送信者に従います（[ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-credentials-follow-the-sender.md)）。mikan はキーをサービスごとに 1 つの表でまとめます：GitHub、Google Workspace CLI、Google Cloud SDK、Sentry、OpenAI、Anthropic、Gemini、OpenRouter、Vercel、Cloudflare。それ以外のキーはそれぞれ独立したサービスです。各サービスについて、run の供給元は 1 つだけです：

1. **あなた自身の credential**：run があなた自身のメッセージで始まり、bot との DM で `/login` によりそのサービスをリンク済みの場合。署名付きマーカーとともにあなたの DM の vault に保存され、bot があなたとの DM を把握していれば DM・チャンネル・スレッドで使われます。
2. **共有 profile**：それ以外では `sandbox.defaultSharedVault` が指す `vaults/shared/` の profile。operator が host 上で編集し、最小権限に保ちます。open-trigger の面には渡りません。
3. **なし**：それ以外。

セッションリンク、ボタン、スラッシュコマンド、スケジュール、バックグラウンドジョブの通知、app 経由で投稿された Slack メッセージ、履歴から応答したメッセージは共有 profile だけを使います。会話自身の vault は何も供給しません。

vault には `env` ファイル（`KEY=value`）と、ファイル型の credentials のファイル（`gws.json`、`gcloud-adc.json`）があります。run ごとに mikan は選ばれた env 値を渡し、選ばれたファイルを sandbox にコピーして、そのサービスの env キー（例：`GOOGLE_APPLICATION_CREDENTIALS`）をそこに向けます。自分のファイルは `/run/mikan/credentials/<run>/` に置かれ run の終了時に削除され、共有ファイルは `/run/mikan/credentials/shared/` に置かれ共有プロファイルと同期されます。vault ディレクトリはマウントされません。

自分の credentials を使う run は、あなたとこの会話専用の sandbox コンテナで実行されるため、他の人のプロセス（バックグラウンドジョブを含む）からは読めません。ただしこのコンテナも会話の共有 workspace で動きます。ここで他の人が書いたスクリプト、ビルドファイル、skill が、あなたの credentials を持ったままそこで実行されることがあります。自分の credentials は、それを預けてもよいメンバーのいる会話でだけ使ってください。ボットとの DM では workspace に書き込むのはあなただけです。バックグラウンドジョブは常に会話のコンテナで、ジョブ開始時に読んだ共有 credentials で実行されるので、自分として行う作業は通常の run で行ってください。ジョブを止めるには `touch <job dir>/stop` を実行します。

プラットフォームの bot token などの daemon の秘密は sandbox に入りません。会話の sandbox はそこで話す全員で共有されるため、run の環境にある credential はその run のツールから見えます。共有 credentials は最小権限に保ち、自分の credential は `/login forget <service>` と提供元でのアクセス取り消しで削除してください。

office key はプラットフォーム名と生の conversation id をまとめてハッシュしたものなので、生の id が同じでも 2 つのプラットフォームが互いの credentials を読むことはありません。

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
