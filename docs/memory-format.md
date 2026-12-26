# dsh-memory 记忆格式与工具规范

版本 1.0，2026-12-25。本文是重新整合旧记忆、实现插件和验收的唯一格式依据。

## 1. 存储位置

- 存储根默认 `$DSH_HOME/memories`，可用插件配置 `storageRoot` 覆盖。
- 跨工作区用户记忆：`<storageRoot>/user/memory/`，`scope: user`。
- 工作区项目记忆：`<storageRoot>/projects/<workspace-key>/memory/`，`scope: project`。
  - `workspace-key` 优先为 `project-<workspaceId>`；拿不到工作区 id 时用 `<目录名slug>-<cwd sha256 前 16 位>`。
- 每个记忆根的直接子文件是记忆；点开头的目录（`.trash`、`.backup` 等）不扫描。
- 回收站：`<根>/.trash/<时间戳>/`；整理前备份：`<根>/.backup/<时间戳>-maintenance/`。

## 2. 文件命名与索引

- 普通记忆文件名必须是 `<name>.md`，`name` 是小写短横线 slug：`^[a-z0-9]+(?:-[a-z0-9]+)*$`。
- 同一工作区可见的两个作用域里，`name` 不能重复。
- 每个作用域固定一个常驻文件 `always-on.md`，`name` 固定为 `always-on`，可同时存在于 user 和 project 根。
- `MEMORY.md` 是索引，不是记忆，由宿主维护，不要手写。格式一行一条激活的按需记忆：

```md
- [调价分组口径](price-adjustment-grouping-rule.md) — 同价同调按同一物料（名称+型号规格+单位）同价 · #price-adjustment #workbook
```

- 常驻文件不进索引；已丢弃（`status: invalid`）记忆不进索引。

## 3. frontmatter 字段

所有记忆（含 `always-on.md`）使用顶层字段，不再使用 `metadata:` 嵌套。

| 字段 | 必需 | 说明 |
| --- | --- | --- |
| name | 是 | 与文件名一致的 slug；常驻文件为 `always-on` |
| title | 是 | 短标题，单行，进入索引方括号 |
| description | 是 | 一句话摘要，单行，进入索引破折号后，也用于召回判断 |
| type | 是 | `semantic` 事实概念规律地址；`episodic` 具体经历事件结果；`procedural` 做法流程规则 |
| scope | 是 | `user` 或 `project`，必须与所在根一致 |
| layer | 是 | `always-on` 或 `on-file`，必须与文件名一致 |
| tags | 是 | 小写短横线标签数组，至少 1 个，元素唯一 |
| status | 是 | `active` 或 `invalid` |
| created | 是 | 首次写入日期 `YYYY-MM-DD` |
| updated | 是 | 最近修改日期 `YYYY-MM-DD` |
| source | 否 | 来源会话 id 或 `manual` / `consolidation` |
| supersedes | 否 | 被本条替代的旧记忆 `name`；旧记忆同步置为 invalid |

## 4. 普通记忆示例

```md
---
name: price-adjustment-grouping-rule
title: 调价分组口径
description: 同价同调按同一物料（名称+型号规格+单位）同价
type: semantic
scope: project
layer: on-file
tags: [price-adjustment, workbook]
status: active
created: 2026-12-22
updated: 2026-12-25
source: session-3e782922
---

调价分组键是名称、型号规格、单位三者完全一致；原单价相同但物料不同的行各自调整。相关脚本陷阱见 [[price-adjustment-script-traps]]。
```

## 5. 常驻文件 always-on.md

```md
---
name: always-on
title: 跨工作区通用规则
description: 用户偏好、跨工作区工作规则与本机环境约束
type: procedural
scope: user
layer: always-on
tags: [rules, user-preferences]
status: active
created: 2026-12-25
updated: 2026-12-25
source: manual
---

未明确要求推送到远端就不提交、不推送。
外网只走代理，细节见 [[proxy-usage]]。
```

- 正文每行一条规则；空行和 HTML 注释行忽略。
- 一行必须独立成立；需要理由或例子时写进按需记忆，用 `[[name]]` 链接。
- 不写标题、代码块和续行；每轮注入只显示这些规则行。
- 预算：project 20 行 / 1600 字符；user 40 行 / 4000 字符。

## 6. 标签与链接

- 标签：`^[a-z0-9]+(?:-[a-z0-9]+)*$`，1 到 32 字符，写进 frontmatter 数组。
- 两个记忆共享标签时，语义图（工具邻居查询）连一条无向同类边；设置页展示图把被至少两条记忆共享的标签汇成一个枢纽节点，记忆到标签连归属边，不再生成两两完全图边；只有一条记忆使用的标签不画枢纽，让孤立记忆保持无连接。
- 正文中的 `[[name]]` 形成从引用方到被引用方的有向引用边；支持 `[[name|显示文字]]`。
- 目标不存在记为悬空链接，不阻止写入，由结构检查报告。
- `supersedes: old-name` 形成替代边，写入成功后旧记忆 `status` 变为 `invalid`。
- 每个激活记忆至少 1 个标签；孤立节点（无链接、无反链、无共享标签）由结构检查列出。
- 关系图由文件实时计算，不存边表，不使用向量或图数据库。

## 7. 生命周期

- `active`：参与索引、注入、默认检索和实线关系图。
- `invalid`（丢弃）：文件原地保留，移出索引、注入和默认检索；后台可恢复；图上虚线。
- 删除：文件移入 `<根>/.trash/<时间戳>/` 并移出索引；后台回收站可恢复或彻底清空。
- 模型只能丢弃，不能删除；删除只由用户在后台执行。
- 整理应用前把两个根备份到 `<根>/.backup/<YYYYMMDD-HHmmss>-maintenance/`。

## 8. 预算

| 项目 | 上限 |
| --- | --- |
| project 常驻层 | 20 行 / 1600 字符 |
| user 常驻层 | 40 行 / 4000 字符 |
| 合并索引 | 200 行 / 25000 字符 |
| 单条按需正文 | 2000 字符 |
| 每个作用域激活按需记忆 | 100 条 |

工具写入超限直接拒绝；直接写文件无法前置拦截，写入后警告并进入审计；注入超限截断并提示。

## 9. memory 工具

动作：`list`、`read`、`add`、`update`、`search`、`discard`。工具不暴露 revision、存储路径等内部令牌；版本号由宿主保存并在写入前校验，结构检查在设置页整理面板运行（`GET /memory/audit`）。

- `list`：按作用域返回条目，带 scope、file、name、title、description、type、layer、tags、status、updated。
- `read`：返回 file、scope、title、description、tags 和正文；默认不返回关系，传 `related: true` 才附带出链、反链和同标签邻居指针（不返回邻居正文）。
- `add`：创建 on-file 记忆，必填 file、title、description、type、scope、layer、tags（至少一个）、body；可选 supersedes。`layer: always-on` 时把 body 规则行追加到该作用域 `always-on.md`。
- `update`：锚点替换 `old_string`、`new_string`，可改 `title`、`description`、`tags`；不能改 scope、type、layer、name。不需要传版本号，宿主用读取时的 revision 校验，并发冲突时重读重试，锚点被改掉时返回 `MEMORY_ANCHOR`。
- `search`：`query` 子串加 `tag`、`scope`、`type`、`layer` 过滤，至少一个条件。
- `discard`：把 on-file 记忆标为 `invalid`；常驻文件不能用 discard，改规则用 update；重复丢弃直接返回已丢弃，不再重写文件。
- 工具输出是紧凑文本：`read` 输出作用域、文件名、标题、描述、标签、正文和可选关系名，不输出 revision、内部路径或重复字段。

## 10. 重新整合旧记忆的步骤

1. 先备份旧数据：把 `<storageRoot>` 整体复制到安全位置，不删除旧文件直到验收通过。
2. 先停用旧 `@dyxang/dsh-memory`，避免两套记忆同时注入。
3. 划分作用域：换任何工作区都成立的内容进 `user`（用户身份与偏好、跨工作区工作规则、容器事实、代理、绝对工具路径、pnpm 与 gh 配置）；只对当前项目成立的内容进各自 `project`。两层不重复。
4. 划分类型与注入层：旧 `feedback` 与 `how_to_work.md` 的规则归 `procedural`；用户画像、事实、地址归 `semantic`；某次事件或排查经历归 `episodic`。每轮必须遵守的规则进入对应作用域的 `always-on.md`，一行一条；细节和理由写按需记忆并用 `[[name]]` 链接。
5. 去重合并：同一主题合并成一个文件；冲突以新信息为准，旧记忆用 `supersedes` 或 `status: invalid`；旧 `[[name]]` 改为新 name。
6. 每个记忆至少 1 个标签，优先复用已有标签；相关记忆之间加 `[[name]]`；没有邻居的孤立记忆补标签、链接或合并。
7. 写入新文件；`MEMORY.md` 由插件启动时重建，不要手写。工具可用时优先用 `memory` 工具。
8. 验收：插件加载后在整理面板运行结构检查（或调用 `GET /memory/audit`），两个作用域均无 error；`list` 覆盖全部激活记忆；新会话注入的常驻规则与索引符合预期；确认旧数据备份仍在。

旧类型对应：

| 旧写法 | 新 scope | 新 type | 新 layer |
| --- | --- | --- | --- |
| `metadata.type: user` | user | semantic 或 procedural | always-on 或 on-file |
| `metadata.type: feedback` | user 或 project | procedural | 通常 always-on |
| `metadata.type: project` | project | semantic / episodic / procedural | 通常 on-file |
| `metadata.type: reference` | project 或 user | semantic | on-file |
