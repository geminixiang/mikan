---
title: OCI sandbox
description: 管理された OCI container と helper の検証。
---

```bash
# Run mikan with managed per-conversation containers from the image
# published for this mikan version (ghcr.io/geminixiang/mikan-sandbox:<version>);
# mikan pulls it on start
mikan --sandbox=oci

# Or any other image
mikan --sandbox=oci:docker.io/library/debian:trixie-slim
```

image を自分でカスタマイズしたい場合は、ローカルで build することもできます：

```bash
docker build -f deploy/docker/mikan-sandbox.Dockerfile -t mikan-sandbox:latest .
mikan --sandbox=oci:mikan-sandbox:latest
```

このモードは以前 `image:<image>` という名前でした。この書き方は次のメジャーリリースまで引き続き使え、起動時に非推奨の警告を出します。

特徴：

ツールは管理された OCI container で実行されます。個人の連携トークンは sandbox の環境変数やファイルとして渡されません。

ホストに同梱された OCI helper を読み取り専用でマウントします。接続前に実体と helper を検証し、接続用の秘密は argv ではなく標準入力で渡します。必要なマウントのない既存コンテナでは helper を起動できません。1.8.x からの移行は[アップグレードガイド](/upgrade-2.0.0/)を参照してください。

## コンテナエンジン

mikan は docker のコマンド体系でコンテナを操作します。nerdctl（containerd）、Podman、Docker はいずれもこれを受け付けます。エンジンを選ぶ必要はありません。mikan は `nerdctl`、`podman`、`docker` の順に `info` が成功した最初のものを使い、起動時に記録します。このページのコマンドの `docker` はそのエンジンに読み替えてください。コンテナは作成したエンジンに属するため、後から別のエンジンが起動する host（ログイン時に Podman machine を起動するなど）では新しいコンテナが作られ、元のエンジンのコンテナは残ります。固定したい場合は `~/.mikan/mikan.env` に `CONTAINER_ENGINE` を設定してください。rootless Podman は、host が cgroup の CPU と memory controller をユーザーに委譲している場合に動作します（macOS の Podman machine は委譲済みです）。

macOS ではどのエンジンも VM 上で Linux を動かすため、bind mount は VM が共有するフォルダからしかコンテナに届きません。workspace と `~/.mikan` はホームディレクトリ配下に置いてください。

### mikan を実行するユーザー

サンドボックスのコンテナは Linux capability を持たないため、コンテナ内の root は office ディレクトリの所有者である場合にだけそのディレクトリを使えます。Linux では次のどちらかが必要です。

- Docker または nerdctl を使い、mikan を root で実行する
- Podman などの rootless エンジンを使い、任意のユーザーで mikan を実行する（そのユーザーがコンテナの root に対応付けられます）

rootful な Docker を一般ユーザーで使う構成は動作しません。mikan は作成したコンテナを削除し、サンドボックスが office に書き込めないことを報告します。macOS ではエンジンの VM が所有者に関係なくファイルを共有するため、どのユーザーでも動作します。

## サンドボックスイメージの更新

Bind mount された workspace のファイルは container を置き換えても残ります。

1. mikan をアップグレードして再起動します。mikan は起動時にバックグラウンドでイメージを pull します。`--sandbox=oci` なら新しい mikan のバージョン用に公開されたイメージ、`oci:<image>` なら同じ参照をもう一度 pull するので、`:latest` のように動く tag も更新されます。pull に失敗すると警告を記録し、office はローカルのイメージを使い続けます。
2. 実行中の container が中断されることはありません。idle で停止した container は、次のメッセージで新しいイメージから置き換えられます（`docker rm` + `docker run`）。
3. 古い公開イメージを使う最後の container が置き換えられると、mikan はそのイメージを削除します。自分で build や tag したイメージには触れません。

Rollback: 以前の mikan のバージョンを実行する（または以前のイメージを `--sandbox=oci:<image>` で指定する）と、container がもう一度置き換えられます。

## Mount と conversation office

会話の workspace は読み書きできます。全体の `MEMORY.md` と `skills/` は読み取り専用です。他の公開 workspace は開始時点の読み取り専用スナップショットで、新しい work から更新が見えます。非公開の workspace は共有されません。

## コンテナリソース制限

`settings.json` で managed container ごとの CPU とメモリ上限を設定できます：

```json
{
  "sandbox": {
    "cpus": "0.5",
    "memory": "512m"
  }
}
```

| フィールド       | 説明                             | 例               |
| ---------------- | -------------------------------- | ---------------- |
| `sandbox.cpus`   | CPU コア数上限（浮動小数字列）   | `"0.5"`, `"2"`   |
| `sandbox.memory` | メモリ上限（Docker memory 形式） | `"512m"`, `"2g"` |

- 新しい container 作成時、制限は `docker run` 引数へ直接追加されます
- 実行中の container は次回 provision 時に `docker update` で新しい制限が即時適用され、再作成は不要です
- agent は組み込みの `sandbox` tool で現在の conversation の CPU / memory limit を確認または一時設定できます。この種の override も container stop 後に消去されます
