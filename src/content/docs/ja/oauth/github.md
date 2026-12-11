---
title: GitHub OAuth の設定
description: GitHub OAuth App を作成し、mikan の /login が GitHub 認証情報を保存および注入できるようにします。
sidebar:
  order: 1
  label: GitHub
---

## 1. GitHub OAuth App の作成

GitHub にアクセスします：

```text
Settings → Developer settings → OAuth Apps → New OAuth App
```

以下を入力します：

- Application name：例 `mikan`
- Homepage URL：お使いの `LINK_URL`
- Authorization callback URL：`<LINK_URL>/oauth/callback`

例：

```text
LINK_URL=https://mikan.example.com
Callback URL=https://mikan.example.com/oauth/callback
```

## 2. 環境変数の設定

```bash
export LINK_URL="https://mikan.example.com"
export GITHUB_OAUTH_CLIENT_ID="<client-id>"
export GITHUB_OAUTH_CLIENT_SECRET="<client-secret>"
```

`LINK_PORT` が設定されていない場合、`LINK_URL` が存在していれば、mikan はデフォルトで `8181` ポートをリスンします。

## 3. mikan の起動

```bash
mikan --sandbox=oci:mikan-sandbox:tools /path/to/workspace
```

または：

```bash
mikan --sandbox=oci:ubuntu:24.04 /path/to/workspace
```

## 4. `/login` の使用

ボットとの DM（ダイレクトメッセージ）で以下を入力します：

```text
/login
```

mikan から返されたリンクを開き、GitHub OAuth を選択します。

成功すると、mikan は対応する vault の `env` にトークンを書き込みます。これには以下が含まれます：

```text
GITHUB_OAUTH_ACCESS_TOKEN
GH_TOKEN
```

その後のツール実行時に、これらの環境変数が注入されます。

これらはログインした本人の認証情報であり、sandbox に届くことが意図されています。エージェントはその人物として `gh` と `git` を実行します。これは [GitHub アダプター](/ja/platform-adapters/github/) が使う mikan 自身の GitHub App identity とは別物であり、そちらのトークンは host 側に留まり、ランタイムに入ることはありません。

DM で GitHub OAuth によりリンクした GitHub アカウントは、あなた自身のメッセージに従います。DM・チャンネル・スレッドでメッセージを送って mikan に頼むと、`gh` と `git` はあなたのトークンを使います。ただし bot があなたとの DM をすでに把握している場合に限ります（Discord では前回の起動以降に見た DM です。チャンネルで共有トークンに戻った場合は、もう一度 bot に DM してください）。セッションリンク、ボタン、スラッシュコマンドでは使われません。それ以外の run が受け取るのは、デプロイメントの共有 GitHub トークン（`sandbox.defaultSharedVault` profile、通常は読み取り専用）だけか、何もありません。ログインページはほかの方法で GitHub トークンを保存しません。貼り付けた GitHub トークンも、自分の DM 以外の vault への GitHub ログインも拒否し、`/login copy` は GitHub キーをコピーしません。DM vault のほかのキーは持ち出されません。人間の送信者がいない run（スケジュールされたイベントやバックグラウンドジョブの通知など）があなたのログインを使うことはありません。リンクを解除するには DM で `/login forget github` を送り、GitHub Settings → Applications で mikan を取り消してください。この動作より前のログインは、もう一度 `/login` を実行するまで機能しません。[ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-github-credentials-follow-the-sender.md) を参照してください。

## スコープ

デフォルトの GitHub OAuth スコープ：

```text
repo read:user user:email read:org gist
```

環境変数を使用して上書きできます：

```bash
export GITHUB_OAUTH_SCOPES="repo read:user user:email read:org gist workflow"
```

本当に必要なスコープのみを追加してください。権限の強いスコープは、認証情報が漏洩した際のリスクを高めます。
