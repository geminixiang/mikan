---
title: 技能
description: workspace-level 與 conversation-level skills 的載入位置、sandbox 路徑與工具結構。
---

| 層級                               | 用途                                                 | Host path                                       | Sandbox 內 runtime path           |
| ---------------------------------- | ---------------------------------------------------- | ----------------------------------------------- | --------------------------------- |
| Workspace-level（global skills）   | 整個 workspace 內所有 conversations 都可用的共用工具 | `<workspace>/skills/<skill-name>/`              | `/shared/skills/<skill-name>/`    |
| Conversation-level（local skills） | 只給單一 conversation / channel / DM 使用的工具      | `<workspace>/<office-key>/skills/<skill-name>/` | `/workspace/skills/<skill-name>/` |

用 `mikan office list` 查詢 office key。Admin 只列出發出指令的 DM 內的本地技能（含巢狀技能），可建立和開關本地技能。共用技能在主機上編輯。

:::note
mikan 會先載入 workspace-level skills，再載入 conversation-level skills。若兩邊有相同 `name`，conversation-level skill 會覆蓋 workspace-level skill。
:::

:::note
所有對話都以唯讀方式掛載 `/shared/skills/`。要建立這個對話自己的技能，請寫入 `/workspace/skills/`。見 [Sandbox](/zh-tw/sandbox/)。
:::

## 目錄結構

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

包含 `SKILL.md` 的目錄會被視為一個 skill root，且不會遞迴搜尋。mikan 也會探索設定的 skills 目錄正下方的獨立 `.md` 檔案。

Directory-based skill 使用 `SKILL.md`：

```yaml
---
name: my-tool
description: Does something useful
---
Usage: run ./run.sh <args> from this skill directory.
```

`description` 必填。`name` 預設使用父目錄名稱。請使用相對路徑，`{baseDir}` 不會自動展開。

## 什麼時候用哪一層

Workspace-level skills 適合共用工具：公司 API、常用 scripts、release helpers、reporting tools，或任何多個 conversations 都會用到的能力。所有對話都只能讀取，由管理員在主機上編輯。

Conversation-level skills 適合本地工具：特定 channel workflow、暫時 helper，或不應出現在其他 conversations 的工具。每個 office 都能寫入它們，也是 private office 唯一可寫的層級。

## 關閉 skills

若只想在某個對話隱藏共用技能，請在主機上將 `-weekly-report` 這類規則加入該對話的 [`skills`](/zh-tw/configuration/#skills)。從提示詞排除不影響檔案存取。
