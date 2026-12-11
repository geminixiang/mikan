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
GITHUB_TOKEN
```

その後のツール実行時に、これらの環境変数が注入されます。

これらはログインした本人の認証情報であり、sandbox に届くことが意図されています。エージェントはその人物として `gh` と `git` を実行します。これは [GitHub アダプター](/ja/platform-adapters/github/) が使う mikan 自身の GitHub App identity とは別物であり、そちらのトークンは host 側に留まり、ランタイムに入ることはありません。

GitHub のログインは他のすべての credentials と同じルールに従います（[ADR 0037](https://github.com/geminixiang/mikan/blob/main/docs/adr/0037-credentials-follow-the-sender.md)）。あなた自身のメッセージで run が始まると、DM・チャンネル・スレッドのいずれでも `gh` と `git` はあなたのトークンを使います。ただし bot があなたとの DM を把握している場合に限ります（Discord では前回の起動以降に見た DM。チャンネルで共有に戻ったら、もう一度 DM してください）。セッションリンク、ボタン、スラッシュコマンド、あなた自身のメッセージで始まっていない run は、共有 profile の GitHub エントリ（operator が最小権限に保つもの）を使うか、何も使いません。ログインページで GitHub トークンを貼り付けた場合も同じです。リンクを解除するには DM で `/login forget github` を送り、GitHub Settings → Applications で mikan を取り消してください。このリリースより前のログインは `/login` をやり直すまで使われません。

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
