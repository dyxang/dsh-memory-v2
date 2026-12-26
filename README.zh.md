# dsh-memory-v2

DeepSeek Harness 的文件型长期记忆插件。每条记忆是一个带顶层 frontmatter 的 Markdown 文件；每轮提示注入常驻规则层与精简的按需召回列表，模型通过 `memory` 工具按需读取正文。

## 启用前

请先停用旧插件 `@dyxang/dsh-memory`。两者同时运行会把两套记忆层注入同一份提示，并让两条流水线写同一个存储根。

## 安装

这是一个零依赖的 DSH bundle。克隆仓库后把本地目录加入 profile，或直接在 Web 界面用 **插件 → 添加插件**：

```text
git clone https://github.com/dyxang/dsh-memory-v2.git
dsh plugin --profile web add /absolute/path/to/dsh-memory-v2
```

插件会插入一行 Loader 行 `dsh-memory`，并在 **设置 → 记忆** 提供 Web 设置页。

## 功能

- 跨工作区共享的用户记忆（`<storageRoot>/user/memory/`）与每个工作区各自的项目记忆（`<storageRoot>/projects/<workspace-key>/memory/`）。
- 两层注入：`always-on.md` 的规则行每轮注入正文；按需记忆注入一条精简召回信息（名称、描述、标签），由条目元数据生成；`MEMORY.md` 仍是宿主维护的存储索引，模型在相关话题出现时再读正文。
- 每条记忆三个正交维度：`type`（`semantic` 事实 / `episodic` 经历 / `procedural` 做法）、`scope`（`user` / `project`）、`layer`（`always-on` / `on-file`）。
- 关系由文件实时计算：共享标签形成无向同类边，`[[name]]` 形成有向引用边，`supersedes` 形成新指向旧的替代边。设置页关系图把被至少两条记忆共享的标签画成枢纽，单条记忆独有的标签不画枢纽，让孤立记忆保持孤立。
- `memory` 工具提供 `list`、`read`、`add`、`update`、`search`、`discard` 六个动作；版本号留在宿主内部，结构检查在整理面板运行。
- 模型整理由用户手动触发：模型只产出提案，勾选并应用之前不会改动任何文件。
- 条目级整理：精确重复自动去重，安全压缩过程叙述，相似合并与同类偏好/决策归纳只出提案。自动操作是确定性的，不改写程序性记忆；原条目以 `status: invalid` 加 `archived_at` 归档保留，可恢复。
- 设置页 **设置 → 记忆** 在浏览器里完成全部浏览、编辑与整理。

## 入口

打开 **设置 → 记忆**。页面提供：

1. 记忆根选择器（`user`、各项目工作区、各活动会话）与刷新。
2. 记忆列表与筛选：作用域、状态、类型、注入层、标签，以及全文搜索。
3. 详情展示元数据、正文逐行列表，每行带删除按钮（对 `always-on.md` 删一行即删一条常驻规则）。
4. 元数据与正文编辑（标题、描述、标签、正文），带乐观冲突校验；支持丢弃、恢复、删除到回收站。
5. 可交互 SVG 关系图：标签作为枢纽节点，保留引用与替代边，确定性力导向布局，支持拖动固定、平移、缩放、适应画面、重新排布、筛选与标签突出；位置按视图保存。
6. 整理面板：选择整理模型与默认推理档位（跟随 DSH 默认或指定服务提供方与模型）、运行结构检查、生成整理提案（有激活按需记忆时调用一次模型；首次响应没有可用提案时最多自动重试一次；面板显示审查范围、本次模型和空结果原因）、逐条勾选并应用；显示理由、目标、变更摘要、跳过与错误、备份路径。默认只勾选低风险提案（`update`、`retag`、`link`）；丢弃、删除、合并、迁移作用域（`discard`、`delete`、`merge`、`move-scope`）必须手动勾选，未勾选任何提案时应用按钮保持禁用。 同一面板还提供条目级整理 dry-run：自动操作（`dedup_exact`、`compact`、冲突与过期标记）默认勾选，`merge_similar` 与 `abstract` 必须手动勾选。原条目以 `status: invalid` 与 `archived_at` 归档，整理不会物理删除。
7. 回收站面板：按批次列出，恢复单条，清空单批或全部清空。

## 配置

`cordis.patch.yml` 的 `dsh-memory` 行写全了每个配置键及默认值。除启动接线外，各键在每次调用时读取；修改补丁后重组即可生效。

| 配置键 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。设为 `false` 时只保留设置页路由。 |
| `storageRoot` | `''` | 记忆存储根目录。留空依次使用 `$DSH_HOME/memories`、`~/.dsh/memories`。 |
| `injectRules` | `true` | 控制常驻规则层。设为 `false` 时，提示中省略常驻规则层。 |
| `injectIndex` | `true` | 控制按需索引层。设为 `false` 时，提示中省略由按需记忆生成的精简召回列表。 |
| `allowMemoryWrites` | `true` | 允许 agent 写入记忆根下的文件。 |
| `maintenanceProvider` | `''` | 整理提案使用的服务提供方 id，必须与 `maintenanceModel` 成对配置。 |
| `maintenanceModel` | `''` | 整理提案使用的模型 id。留空跟随 DSH 默认模型。 |
| `maintenanceReasoningEffort` | `''` | 整理模型的推理档位 id。留空使用模型默认档位。 |
| `alwaysOnUserLines` | `40` | 用户常驻层行数上限。 |
| `alwaysOnUserChars` | `4000` | 用户常驻层字符数上限。 |
| `alwaysOnProjectLines` | `20` | 项目常驻层行数上限。 |
| `alwaysOnProjectChars` | `1600` | 项目常驻层字符数上限。 |
| `indexLines` | `200` | 合并索引行数上限。 |
| `indexChars` | `25000` | 合并索引字符数上限。 |
| `bodyChars` | `2000` | 单条按需正文最大长度。 |
| `maxActivePerScope` | `100` | 每个作用域激活按需记忆数量上限。 |

工具写入超预算直接拒绝并给出当前用量；直接写文件无法前置拦截，写入后由整理面板的结构检查报告；注入超预算时截断并提示。

注入结构：插件启用时始终向系统提示注入 `Memory` 说明段，不受 `injectRules` 与 `injectIndex` 影响。`MemoryIndex` 以必需 runtime context（`required: true`）注册，不会被可选的 runtime context 开关丢弃；其内容按 `injectRules` 带上常驻规则层、按 `injectIndex` 带上按需召回层。

## 数据格式

唯一的格式与工具规范见 [docs/memory-format.md](docs/memory-format.md)。要点：

- 每条记忆是 `<name>.md`，`name` 为小写短横线 slug；每个作用域固定一个常驻文件 `always-on.md`。
- frontmatter 字段：`name`、`title`、`description`、`type`、`scope`、`layer`、`tags`、`status`、`created`、`updated`，可选 `source`、`supersedes`。
- `MEMORY.md` 是宿主维护的索引，不要手写。
- 丢弃把 `status` 置为 `invalid`，文件原地保留；删除把文件移到 `<根>/.trash/<时间戳>/`，只允许用户在设置页执行。
- 整理应用前的备份位于 `<根>/.backup/<时间戳>-maintenance/`。

## 限制

- 模型整理是手动流程。只有你在整理面板点击生成提案且存在可整理的激活按需记忆时才调用模型；首次响应没有可用提案时，同一次操作最多自动重试一次。
- 条目级确定性整理可能在写入记忆后运行，也可能由调用方以索引压力触发；它只应用自动操作，`merge_similar` 与 `abstract` 必须手动选择，不调用模型。
- 模型只能丢弃记忆（`status: invalid`），不能删除文件；删除只由用户在设置页执行。
- 应用提案时先对比生成计划时记录的版本快照，期间被改动的目标会被跳过并报告。
- 设置页依赖宿主的回环 HTTP 路由；不打开页面时 agent 工具与提示注入照常工作。
