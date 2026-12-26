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
- 正文只保留非空行：解析、写入和编辑保存时统一删除空行（仅含空格或制表符的行也删除），非空行原样保留。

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
| fact_key | 否 | 显式事实键；精确去重时优先使用，缺省用 title + description 或规范化正文派生 |
| merged_from | 否 | 去重或相似合并产出的新条目所合并的原条目 `name` 数组 |
| compacted_from | 否 | 压缩产出的新条目所压缩的原条目 `name` 数组 |
| superseded_by | 否 | 被整理归档的原条目指向替代它的新条目 `name` |
| archived_at | 否 | 整理归档日期；归档原条目退出检索但不物理删除 |
| archived_reason | 否 | 归档原因：`dedup_exact`、`merge_similar`、`abstract`、`compact` |
| inferred | 否 | 是否为归纳推断产出（布尔值）；推断条目不能是 always-on |
| inferred_from | 否 | 推断所依据的原条目 `name` 数组 |
| basis | 否 | 推断依据说明 |
| confirmed | 否 | 用户是否已确认推断 |
| inference_depth | 否 | 推断深度，固定为 1，禁止链式推断 |
| evidence_hash | 否 | 推断依据内容指纹，证据变更时用于重评 |
| conflict | 否 | 是否被标为疑似矛盾；与 `conflict_with` 一起使用 |
| conflict_with | 否 | 冲突对象的 `name` 数组 |
| stale | 否 | 是否被标为过期或失效 |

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
- 整理归档：原条目 `status` 置为 `invalid`，同时写入 `archived_at`、`superseded_by` 与 `archived_reason`，文件原地保留，可恢复；恢复时清除归档标记。
- 删除：文件移入 `<根>/.trash/<时间戳>/` 并移出索引；后台回收站可恢复或彻底清空。
- 模型只能丢弃，不能删除；删除只由用户在后台执行。
- 整理应用前把两个根备份到 `<根>/.backup/<YYYYMMDD-HHmmss>-maintenance/`。
- 推断条目（`inferred: true`）只能是 `on-file`；未确认（`confirmed` 非 true）或 `stale: true` 的条目不出现在注入的按需索引中，仍可在设置页查看和手动确认。
- 冲突标记（`conflict: true`）不改变状态，也不自动裁决；过期标记（`stale: true`）不删除原条目。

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

## 10. 整理（条目级去重与压缩）

整理是记忆写入管线里的维护流，挂在存储层之后、注入层之前；复用现有写锁、原子替换、备份与凭据扫描，不新建存储格式或独立服务。触发方式有三种：

- 写后增量：memory 工具写入或直接写入记忆文件后，由宿主调度确定性的自动整理，不阻塞写入结果。紧接着的这一次自动整理排除本次刚写入的条目，避免工具结果引用的文件被立即归档；下一次写入或手动 dry-run 会覆盖它。
- 索引接近上限：调用方以 `trigger: index-pressure` 运行时，仅当合并索引的行数或字符数达到上限的 80% 才执行。
- 手动 dry-run：设置页“运行整理 dry-run”或 `POST /memory/consolidate/plan` 只出操作清单，不改文件；用户勾选后再应用。

| 操作 | 确认级别 | 行为 |
| --- | --- | --- |
| `dedup_exact` | 自动 | 规范化后相同、同事实键或同正文事实键的条目合并；取信息最全版本，字段并集，新条目记 `merged_from`，原条目归档。 |
| `compact` | 自动 | 删除重复行与过程叙述行；应用前校验关键信息集合是原集合的子集，且数字、路径、命令、专名不减少。 |
| `merge_similar` | 提案 | 同主题近邻只出提案；标题、描述、标签、正文并集，不丢数字、路径、命令、专名。 |
| `abstract` | 提案 | 同类决策（共享标签）归纳为语义条目；踩坑且根因已定位可归纳为语义条目。新条目标 `inferred: true`、`inferred_from` 与 `basis`，用户应用即确认；原条目标 `superseded_by` 并归档。 |
| `flag_conflict` | 自动标记 | 检测到同键异值或否定冲突时只写 `conflict`、`conflict_with`，不合并、不裁决。 |
| `flag_stale` | 自动标记 | 原文明确写出已过期、不再适用、已废弃等时写 `stale`。 |
| `recheck_inferred` | 自动标记 | 推断条目的 `evidence_hash` 与当前来源内容不一致时写 `stale: true` 与 `confirmed: false`，等待重新确认。 |

整理约束：

- 自动整理（包括冲突与过期标记）不处理 `procedural` 类型的记忆；程序性规则仍由人写。根因抽象只产出语义记忆或候选程序性记忆，不自动生成常驻规则。
- 同类决策归纳要求至少两条共享标签的决策；一次决策不会自动变成原则。
- 环境事实、配置、路径、版本、硬规则与临时状态不参与抽象。
- 禁止链式推断：`inferred` 条目不能作为下一次抽象的证据，`inference_depth` 固定为 1。
- 应用前按计划快照的 revision 对全部目标做乐观校验；任一目标已被改写则整条操作跳过，不覆盖新内容。新建条目使用确定性文件名且只创建不覆盖。
- 生成的条目内容必须通过凭据模式扫描；命中时不写入，原条目保持不变。
- 生成的条目正文受单条按需正文预算约束：合并、抽象或压缩后的正文超过 `bodyChars` 时，该提案不生成，不会写入超限条目。
- 新建条目吸收来源后，正文和描述中指向被吸收来源的 `[[name]]` 改指向新条目；指向新条目自身的链接连同引用从句一并移除，仅剩标签的残行删除，描述被清空时回退为标题。应用整理计划后，其他激活记忆中指向已归档名称的 `[[name]]` 统一改指向替代的新条目（链式替换解析到最终条目），只改写实际引用了已归档名称的条目，替换失败时保留原链接并记录错误。
- 幂等：同一条精确重复合并后再次运行不会生成新的去重或压缩操作。

## 11. 重新整合旧记忆的步骤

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
