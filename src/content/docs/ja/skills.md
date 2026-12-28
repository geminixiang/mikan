---
title: スキル
description: workspace-level と conversation-level skills の読み込み場所、sandbox path、tool 構造。
---

| レベル                             | 用途                                                     | Host path                                       | Sandbox 内 runtime path           |
| ---------------------------------- | -------------------------------------------------------- | ----------------------------------------------- | --------------------------------- |
| Workspace-level（global skills）   | workspace 全体のすべての conversations で使える共有 tool | `<workspace>/skills/<skill-name>/`              | `/shared/skills/<skill-name>/`    |
| Conversation-level（local skills） | 単一の conversation / channel / DM だけで使う tool       | `<workspace>/<office-key>/skills/<skill-name>/` | `/workspace/skills/<skill-name>/` |

`mikan office list` で office key を確認できます。Admin は発行元の DM のローカルスキルだけを表示し、入れ子のものも一覧に含めます。ローカルスキルはここで作成・切り替えができます。共有スキルはホストで編集します。

:::note
mikan は workspace-level skills を先に読み込み、その後 conversation-level skills を読み込みます。両方に同じ `name` がある場合、conversation-level skill が workspace-level skill を上書きします。
:::

:::note
すべての会話で `/shared/skills/` は読み取り専用です。会話専用のスキルは `/workspace/skills/` に作成します。[Sandbox](/ja/sandbox/) を参照してください。
:::

## ディレクトリ構造

```text
<workspace>/
├── skills/
│   └── my-global-tool/
│       ├── SKILL.md
│       └── run.sh
└── v1-slack-c0123456789-<digest>/
    └── skills/
        └── my-local-tool/
            ├── SKILL.md
            └── run.sh
```

`SKILL.md` を含むディレクトリは 1 つの skill root として扱われ、再帰的には検索されません。mikan は設定された skills directory の直下にある単独の `.md` files も検出します。

ディレクトリ形式の skill は `SKILL.md` を使います：

```yaml
---
name: my-tool
description: Does something useful
---
Usage: run ./run.sh <args> from this skill directory.
```

`description` は必須です。`name` を省略すると親ディレクトリ名が使われます。相対パスを使ってください。`{baseDir}` は展開されません。

## どちらのレベルを使うべきか

Workspace-level skills は共有 tool に適しています：会社 API、よく使う scripts、release helpers、reporting tools、または複数 conversations で使う能力。どの conversation からも読み取り専用で、operator が host 上で編集します。

Conversation-level skills はローカル tool に適しています：特定 channel workflow、一時的な helper、または他の conversations に出すべきではない tool。すべての office が書き込め、private office が書き込める唯一のレベルです。

## Skill を無効にする

共有スキルを 1 つの会話で非表示にするには、ホストでその会話の [`skills`](/ja/configuration/#skills) に `-weekly-report` のように指定します。プロンプトから除外してもファイルは読めます。
