# dsh-memory 插件实现契约（团队内部）

新插件在 `/data/workspace/chajian/dsh-memory` 从零实现，包名 `@dyxang/dsh-memory-v2`，行 id `dsh-memory`。零运行时依赖，不引入 `@deepseek-ai/schemastery`。

## 文件所有权（并行写，互不越界）

- lead：`GLOSSARY.md`、`docs/adr/**`、`docs/memory-format.md`、`docs/plugin-contract.md`、最终集成与验收。
- core：`src/**`、`tests/core.test.mjs`。
- host：`index.js`、`host/**`、`tests/host.test.mjs`。
- ui：`package.json`、`cordis.patch.yml`、`client.js`、`locale/**`、`icon.svg`、`README.md`、`README.zh.md`、`tests/manifest.test.mjs`。

约定：core 不导入任何 `@deepseek-ai/*` 或 host 模块；host 导入 core；client 只通过 HTTP `/memory/*` 访问宿主，不导入任何 Harness Client 包。所有模块用 ESM，Node 24。

## 配置默认值

```js
{
  enabled: true,
  storageRoot: '',
  injectRules: true,
  injectIndex: true,
  allowMemoryWrites: true,
  maintenanceProvider: '',
  maintenanceModel: '',
  maintenanceReasoningEffort: '',
  alwaysOnUserLines: 40,
  alwaysOnUserChars: 4000,
  alwaysOnProjectLines: 20,
  alwaysOnProjectChars: 1600,
  indexLines: 200,
  indexChars: 25000,
  bodyChars: 2000,
  maxActivePerScope: 100,
}
```

`cordis.patch.yml` 插入一行 `id: dsh-memory`、`name: '@dyxang/dsh-memory-v2'`，`config` 写全上述默认值。不导出 `Config` schema，`index.js` 内部用 `normalizeConfig` 合并默认值。

## core 模块导出

### `src/constants.js`

- `MEMORY_INDEX_NAME = 'MEMORY.md'`、`ALWAYS_ON_FILE = 'always-on.md'`
- `TYPES`、`SCOPES`、`LAYERS`、`STATUSES`
- `DEFAULT_LIMITS` 与 `CONFIG_DEFAULTS`（见上）
- `MEMORY_SECTION_ORDER = 450`、`MEMORY_INDEX_ORDER = 460`

### `src/format.js`

- `slugify(text)`
- `today()` → `YYYY-MM-DD`
- `parseMemoryFile(text)` → `{ hasFrontmatter, meta, body, errors }`；`meta` 含 name/title/description/type/scope/layer/tags/status/created/updated/source/supersedes；`body` 用 `normalizeBody` 规范化（换行统一、删除全部空行、去掉末尾空白）；支持 `tags: [a, b]` 与块列表、引号标量；解析失败不抛异常，记入 `errors`。
- `renderMemoryFile(meta, body)` → 规范化文本（字段顺序固定，`tags` 用 `[a, b]`，可选字段省略；正文经 `normalizeBody` 删除全部空行）。
- `normalizeBody(text)` → 换行统一为 LF，删除所有空行（含只含空格/制表符的行），去掉末尾空白，保留非空行原样。
- `validateMemoryMeta(meta, { scope, file })` → `{ ok, errors }`（字段枚举、name 与文件名、scope 与根、layer 与文件名、tags 非空且合法、日期格式）。
- `parseLinks(body)` → `[{ target, alias? }]`，按出现顺序去重。
- `isSlug(value)`、`isIsoDate(value)`

### `src/paths.js`

- `resolveStorageRoot(config, env)`：`config.storageRoot` 或 `$DSH_HOME/memories` 或 `~/.dsh/memories`。
- `resolveUserMemoryRoot({ storageRoot })` → `<storageRoot>/user/memory`
- `resolveProjectMemoryRoot({ storageRoot, workspacePath, workspaceId })` → `<storageRoot>/projects/project-<id>/memory` 或 `<目录名slug>-<sha256前16位>/memory`
- `isSafeMemoryFile(file)`：裸 `*.md`，不含 `/`、`\`、`..`，不是 `MEMORY.md`
- `resolveMemoryPath(rootDir, file)`：安全拼接，拒绝越界。
- `isAlwaysOnFile(file)`、`isIndexFile(file)`

### `src/fs.js`

- `withRootLock(rootDir, task)`：同进程按根串行。
- `atomicWriteFile(filePath, data)`：同目录临时文件加 rename。
- `ensureDir(dir)`

### `src/store.js` — `MemoryStore`

构造 `{ rootDir, scope, sessionId? }`。

- `ensureRoot()`、`readIndex()`、`reconcileIndex()`（按文件重建 `MEMORY.md`：只含 active on-file，按 `updated` 降序再按 file 升序；返回 `{changed, content}`）
- `listEntries({ includeInvalid = false } = {})` → 条目数组 `{ file, filePath, content, meta, body, revision, valid, errors, mtimeMs }`；跳过 `MEMORY.md`、点开头目录和非 `.md`。
- `readFile(file)` → 同上条目；不存在抛带 `code = 'MEMORY_NOT_FOUND'` 的错误。
- `writeFile(file, content, { expectedRevision } = {})` → 原子写；revision 是完整文本 sha256 前 32 位；不匹配抛 `code = 'MEMORY_STALE'`。
- `updateFile(file, { body, title, description, tags, expectedRevision } = {})` → 只改给定字段；`updated = today()`；保持 name/type/scope/layer/status/created/source/supersedes 不变；正文写回前经 `normalizeBody` 删除空行；返回新条目。
- `deleteLine(file, lineIndex, expectedRevision)` → 删除 body 第 `lineIndex` 行（0 起，空行在读取时已不存在），保留其余行，更新 `updated`，返回新条目；越界抛 `MEMORY_ARGUMENT`。
- `setStatus(file, status, expectedRevision)` → 更新 `status` 与 `updated`。
- `createFile(file, content)` → 只创建新文件；已存在抛 `MEMORY_EXISTS`。整理生成新条目使用它，避免覆盖。
- `patchMeta(file, patch, expectedRevision)` → 合并可选元数据字段并保留正文；并发修订不匹配抛 `MEMORY_STALE`。
- `archiveEntry(file, { supersededBy, reason, expectedRevision })` → 整理归档：置 `status: invalid`，写 `archived_at`、`superseded_by`、`archived_reason`，文件原地保留。
- `removeFile(file, { expectedRevision })` → 直接删除文件，仅供整理失败回滚生成条目使用；用户删除仍走回收站。
- `setStatus(file, 'active', expectedRevision)` 恢复时清除 `archived_at`、`archived_reason`、`superseded_by`。
- `deleteToTrash(file)` → 移到 `<root>/.trash/<YYYYMMDD-HHmmss>/<file>`，返回 `{ batch, file }`；重名时文件名冲突报错。
- `listTrash()` → `[{ batch, files: [{ file, meta?, content?, mtimeMs }] }]`，批次按新到旧。
- `restoreTrash(batch, file)` → 移回根目录，目标已存在报错。
- `emptyTrash(batch?)` → 删除指定批次或全部。
- `backup(label = 'backup')` → 复制根内所有非隐藏文件到 `<root>/.backup/<YYYYMMDD-HHmmss>-<label>/`，返回备份目录。
- `alwaysOnRules()` → 读 `always-on.md` 的非空、非 HTML 注释行（trim 后）数组；文件不存在或 invalid 返回 `[]`。
- `usage()` → `{ alwaysOn: { lines, chars }, index: { lines, chars }, activeOnFile }`；索引按 `MEMORY.md` 非空行数/字符数计。

### `src/graph.js`

- `buildGraph({ userEntries, projectEntries })` → `{ nodes, edges, isolated }`
  - node：`{ id: '<scope>:<file>', file, scope, name, title, description, type, layer, tags, status }`
  - 边：`{ source, target, kind: 'tag' | 'link' | 'supersedes', tag? }`；tag 边是共享标签的无向边（按 `source < target` 排序去重）；link 边从引用方到被引用方；supersedes 边新→旧。
  - 链接按 `name` 解析：同 scope 优先，其次另一 scope；解析不到为悬空。
  - `isolated` 是激活节点中既无 link/反链也无共享标签的 id 数组。
- `neighborsFor(graph, nodeId, { limit = 20 } = {})` → `{ outLinks, backlinks, sameTag, totals }`，都是指针对象 `{ id, file, scope, name, title, description, type, layer, tags, status }`，不返回 body。
- `danglingLinks(graph, entries)` → `[{ from, target, scope }]`。
- `buildGraphView({ userEntries, projectEntries })` → 设置页展示图：每条被至少两条记忆共享的标签只生成一个 `{ id: 'tag:<tag>', kind: 'tag', label, count }` 枢纽节点，记忆节点带 `kind: 'memory'`；保留 link 与 supersedes 边，共享标签改为 memory → tag 归属边，不再生成两两完全图边；单条记忆独有的标签不画枢纽，避免把孤立记忆画成相连；`isolated` 是无任何边的记忆节点 id。语义图 `buildGraph` 保持不变，供工具邻居查询。

### `src/audit.js`

- `auditMemory({ roots, limits })`，`roots = [{ scope, rootDir, entries, indexText, usage }]`
  - 返回 `{ issues: [{ severity: 'error'|'warn', code, scope, file?, message }], counts: { errors, warnings } }`
  - 检查：frontmatter 无效、必填字段缺失、scope 与根不符、layer 与文件名不符、tags 为空/非法、name 重复、激活孤立节点、悬空链接、supersedes 目标不存在或目标未 invalid、激活 on-file 缺索引行、索引行指向不存在或非激活文件、索引超预算、常驻层超预算、正文超长、激活 on-file 数量超限、user 根正文含当前项目绝对路径提示。

### `src/layers.js`

- `alwaysOnUsage(lines, limits)` → `{ lines, chars, lineLimit, charLimit, overBudget }`
- 提示文本渲染已迁移到 `src/agent-view.js`，旧的 `formatPromptView` 已删除，避免两套渲染分叉。

### `src/agent-view.js`

- `formatAgentPromptView({ user, project, limits, includeRules, includeIndex })`：生成模型可见的最小提示投影。
  - `user/project = { alwaysOnRules, entries }`，`entries` 是存储条目的元数据加正文。
  - 常驻规则逐行注入并按各 scope 行/字符预算截断，截断提示只让用户去 Memory 设置管理。
  - 按需记忆只输出 `name — description #tag...`，user 加 `[user] ` 前缀；不输出标题、类型、层、状态、日期、路径、revision 或正文。
  - 标题为 `## On file — descriptions for recall`；截断提示引导模型调用 `memory list` 查看，不含内部存储信息。

### `src/prompt.js`

- `buildMemoryContent()` → 简短英文策略段：scope、always-on/on-file、关联方式、不要直接改文件、预算由工具强制；不含根路径、预算数字、frontmatter 字段清单或动作列表。
- `buildMaintenancePrompt({ memories, audit, limits })` → `{ system, user }`；要求模型只输出 JSON：`{ "proposals": [{ id, kind, scope, targets: [{ file, scope }], rationale, changes }] }`，`kind` ∈ `update | retag | link | merge | discard | delete | move-scope`；`changes` 可含 `title/description/tags/body/toScope`；只基于给定记忆，不编造事实。
  - 整理输入只包含 active 的 on-file 记忆，字段只有 scope、file、title、description、type、tags、body；不包含 revision、created、updated、status。常驻文件不进入整理提案。
- `parseMaintenanceResponse(text)` → 容错提取第一个 JSON 对象并校验 `proposals` 数组，返回 `{ proposals, errors }`；解析前把顶层 `title/description/tags/body/toScope` 或 `changes.frontmatter` 里的 `title/description/tags` 归一到 `changes`，再按严格字段规则校验；解析失败返回 `proposals: []` 与错误。
- `buildMaintenanceRepairPrompt({ prompt, response, errors })` → `{ system, user }`；把原始维护提示、被拒绝的模型响应和校验错误拼成修复调用输入；只在首次响应没有任何有效提案且存在校验错误时由宿主调用一次。

### `src/maintenance.js`

- `applyProposal(proposal, { userStore, projectStore })` → 执行单条提案，返回 `{ ok, applied?, skipped?, error? }`；按 targets 的 `revision` 做乐观校验，过期返回 `skipped`。revision 由宿主在 `planMaintenance` 生成计划时按 `scope:file` 绑定到隐藏快照，模型提示与返回都不携带 revision；目标为 `always-on.md` 的提案直接拒绝。kind 语义见下。
  - `update` / `retag` / `link`：对 `targets[0]` 调 `updateFile`，`changes` 传 title/description/tags/body。
  - `merge`：`targets[0]` 是保留文件，其余为被合并文件；更新保留文件，然后把其余文件置 `invalid`。
  - `discard`：所有 targets 置 `invalid`。
  - `delete`：所有 targets 调 `deleteToTrash`。
  - `move-scope`：把 `targets[0]` 从当前 scope 移到 `changes.toScope`；改 frontmatter `scope` 与 `updated`，写入目标根，源文件移入回收站；目标重名报错。
- `normalizeProposal(proposal, index)` → 生成稳定 id（`p1`…）与默认字段。

### `src/consolidate.js`

- `CONSOLIDATION_KINDS = ['dedup_exact','merge_similar','abstract','compact','flag_conflict','flag_stale','recheck_inferred']`。
- `normalizeText(text)` → NFKC、小写、去标点与多余空白，用于精确去重。
- `extractKeyInfo(text)` → `{ all, numbers, paths, commands }`：数字、路径、反引号命令、拉丁词与中文关键词；合并/压缩前后用于校验关键信息不丢失。
- `compactText(text)` → `{ changed, body, ... }`：删除重复行与过程叙述；校验输出关键信息是原集合的子集且原关键信息不减少。
- `detectConflict(a, b)` → 发现同键异值或否定冲突，返回冲突描述或 `null`。
- `planConsolidation({ entriesByScope, excludeKeys, limits })` → `{ operations, counts }`；`excludeKeys` 中的 `scope:name` 不作为本次操作目标；`limits.bodyChars` 约束生成条目正文，超限的合并、抽象或压缩提案不生成；operations 带 `id`、`kind`、`auto`、`scope`、`targets[{scope,file,name,revision}]`、`rationale`、可选 `basis` 与 `create{scope,file,meta,body}`。只基于 entry 元数据/正文，不调用模型。
- `applyConsolidationOperation(operation, { userStore, projectStore })` → 执行单条操作，返回 `{ ok, applied?, skipped?, error? }`；先校验全部目标 revision，任一过期则整条跳过；生成条目只创建不覆盖；生成内容做凭据模式扫描；失败时删除新条目并恢复已归档目标。
- `rewriteArchivedLinks({ userStore, projectStore }, linkMap, { bodyChars })` → `{ rewritten, errors }`；在整理应用完成后把激活记忆中指向已归档名称的 `[[name]]` 改指向 `linkMap` 给出的新名称（链式映射解析到最终名称，成环则不改写），只处理实际引用了已归档名称的条目；单条改写会超出 `bodyChars` 或 revision 校验失败时记入 `errors` 并跳过该文件；always-on 文件不参与。
- 自动整理只应用 `auto: true` 的 `dedup_exact`、`compact`、`flag_conflict`、`flag_stale`、`recheck_inferred`；`merge_similar` 与 `abstract` 永不自动应用。
- 抽象只从非 `procedural`、非 always-on、无 `inferred` 的条目取证据；`inferred` 条目带 `inferred_from`、`basis`、`inference_depth: 1`、`evidence_hash`，应用即视为用户确认。决策要求至少两条同类决策共享标签；踩坑要求原文根因已定位。

### `src/secrets.js`

- `findCredential(text)` → 返回命中的凭据模式片段或 `null`；整理生成内容命中时拒绝写入，原条目保持不变。

### 预算辅助（可放 `src/limits.js` 或 `constants.js`）

- `normalizeConfig(raw)` → 合并 `CONFIG_DEFAULTS`。
- `limitsFor(config)` → `{ alwaysOn: { user: {lines, chars}, project: {lines, chars} }, index: { lines, chars }, bodyChars, maxActivePerScope }`

## host 模块

### `index.js`

- `export const inject = ['agents', 'systemPrompt', 'tools']`（与旧插件一致的必需服务）。
- `export function apply(ctx, configInput)`：
  - `normalizeConfig` → `config`。
  - 创建 `MemoryContextRegistry({ config, env: process.env })` 与 `MemoryService`。
  - `ctx.inject(['agents','systemPrompt','tools'], scope => { ... })`：注册 `memory` 工具、安装写权限钩子、按 `agent/created`、`agent/disposed` 和现有 `scope.agents.list()` 给每个 agent 注册 `Memory` section（order 450）与 `MemoryIndex` context（order 460），文本取自 `registry.get(sessionId)` 的缓存视图。
  - `ctx.inject(['webServer','connection'], scope => installMemoryRoutes({ ctx: scope, service, logger }))`。
  - `ctx.inject(['llm','agentDefaultModel'], scope => service.setLlm({ llm: scope.llm, agentDefaultModel: scope.agentDefaultModel }))`。
  - 所有注册用 `ctx.effect` 或 `ctx.on`，卸载可清理。
- 不导出 `Config`。

### `host/context.js`

- `AgentMemoryContext`：持有 `projectStore`、`userStore`、`sessionId`、`cwd`；`promptView(limits)` 同步返回缓存文本（5 秒 TTL 后台刷新）；`refreshPromptView()` 异步重建；`invalidate()` 清缓存。
- `MemoryContextRegistry`：`storageRoot`、`userRootDir`、`contextFor(agent, workspaceRegistry)`（解析 cwd 与 workspace id，建目录、`reconcileIndex`、刷新缓存）、`get(sessionId)`、`drop(sessionId)`、`dispose()`。

### `host/tool.js`

- `createMemoryTool({ registry, config, logger })`，动作与返回见 `docs/memory-format.md` 第 9 节；参数错误与业务错误返回 `{ ok: false, action, error }`，不抛；意外异常记 `logger.warn` 后同通道返回。
- 动作只有 `list / read / add / update / search / discard`，没有 `audit`；工具参数与文本输出不暴露 revision 或内部路径。
- `read` 默认只返回 file、scope、title、description、tags、body，传 `related: true` 才用 `neighborsFor` 附带 links/backlinks/sameTag 名称指针。
- `update`、`discard` 不需要模型传版本号：使用宿主读到的 revision，遇到 `MEMORY_STALE` 最多重读重试 4 次；锚点缺失或重复匹配返回 `MEMORY_ANCHOR`；重复丢弃返回 `alreadyInvalid: true` 且不重写文件。
- `add`/`update` 前检查预算并返回 `alwaysOn` 或 `index` 用量；`add` 支持 `supersedes` 并把旧记忆置 invalid；`discard` 拒绝常驻文件。
- `renderResult` 输出紧凑文本：`read` 依次输出作用域与文件名、标题、描述、`tags:` 行、空行和正文，不重复字段；关系只在请求时输出。

### `host/permission.js`

- `installMemoryWritePermission({ ctx, registry, config, logger })`：
  - `tools/pre-execute`：`write`/`edit` 目标是内存根内 `.md` 且配置允许时返回 `{ kind: 'allow' }`，其余 `next()`。
  - `ctx.tools.guard`：拒绝直接写 `MEMORY.md`。
  - `tools/post-execute`：对写入的内存根执行 `reconcileIndex()` 并 `invalidate()` 上下文缓存。
  - 根集合：当前会话的 project 根与 user 根。使用 `resolveMemoryPath`/containment 判断。

### `host/service.js` + `host/routes.js`

- `MemoryService` 提供 UI 操作，全部返回 JSON 友好对象；`routes.js` 通过 `ctx.webServer.register` 注册回环 HTTP 路由，统一使用宿主 `auth: 'required'` 鉴权，不自行做请求来源检查。
- 根选择：`root=user` 或 `root=project:<workspaceId>` 或 `root=session:<sessionId>`；`/memory/status` 返回可用根列表（user 根 + workspaceRegistry.list() 的工作区 + 已有会话上下文）。
- 路由：
  - `GET /memory/status` → `{ ok, storageRoot, roots: [{ key, scope, rootDir, label }] }`
  - `GET /memory/files?root=` → `{ ok, root, entries, usage, limits }`
  - `GET /memory/file?root=&file=` → `{ ok, file, content, meta, body, bodyLines: [{ index, text }], revision, links, backlinks, neighbors }`
  - `POST /memory/file/update` `{ root, file, expectedRevision?, body?, title?, description?, tags? }`
  - `POST /memory/file/line-delete` `{ root, file, line, expectedRevision? }`（`line` 为 `bodyLines` 的 0 起 index）
  - `POST /memory/file/discard`、`/memory/file/restore`、`/memory/file/delete`
  - `GET /memory/trash?root=`、`POST /memory/trash/restore`、`POST /memory/trash/empty`
  - `GET /memory/graph?root=`（project 根返回 user+project 合并视图；user 根只返回 user；使用 `buildGraphView`，标签是枢纽节点）
  - `GET /memory/audit?root=`
  - `GET /memory/maintenance/model` → `{ ok, preference, deployment, effective, preferenceError?, deploymentError?, effectiveError? }`，`effective.source` 为 `preference | preference-default | deployment | dsh-default`
  - `POST /memory/maintenance/model`：支持 `{ clear: true }`、`{ mode: 'default' }` 或 `{ mode: 'route', provider, model, reasoningEffort? }`，保存前校验路由与档位，响应同上
  - `GET /memory/models?provider=&model=`：无 provider 返回 `{ providers }`；只有 provider 返回 `{ models }`；两者都有返回 `{ model }`（含 `id`、`name`、`efforts`、`defaultEffort`）
  - `POST /memory/maintenance/plan` `{ root }` → `{ ok, planId, audit, reviewed, proposals, model?, emptyReason?, modelError? }`；模型路由由 `host/model-settings.js` 在每次调用前重新解析：用户偏好（`<storageRoot>/preferences.json`）> 插件部署配置（`maintenanceProvider` + `maintenanceModel` + 可选 `maintenanceReasoningEffort`）> DSH 默认模型；所选路由失效时不静默回退，直接写入 `modelError`。`reviewed` 是 `{ memories, auditIssues, errors, warnings }`；没有 active on-file 记忆时跳过模型调用并返回 `emptyReason: "no-memories"`；首次响应没有任何有效提案且存在校验错误时，会带上原始响应和校验错误自动重试一次；重试后仍无有效提案时返回 `emptyReason: "model-error"`，模型成功返回空提案时返回 `emptyReason: "model-empty"`；`model` 是本次路由的 `{ provider, model, reasoningEffort?, source, attempts }`，`attempts` 是本计划实际尝试的模型调用次数（1 或 2）。`targets` 的 revision 由宿主按 `scope:file` 绑定到计划内部的隐藏快照，响应中的 `proposals[].targets` 不含 revision。计划保存在内存 Map（带时间戳），不自动应用。
  - `POST /memory/maintenance/apply` `{ root, planId, proposalIds }` → 先备份相关根，再逐条 `applyProposal`，重建索引、清缓存，返回 `{ ok, applied, skipped, errors }`。
  - `POST /memory/consolidate/plan` `{ root, trigger? }` → `{ ok, root, planId, trigger, reviewed, counts, operations }`；`trigger` 默认 `manual`，`index-pressure` 仅在索引用量达到上限 80% 时执行自动操作；返回的 `targets` 不含 revision，计划保存在宿主内存 Map（带时间戳），不自动应用。
  - `POST /memory/consolidate/apply` `{ root, planId, operationIds?, applyAuto? }` → 先备份相关根，再逐条 `applyConsolidationOperation`，随后按成功归档的名称重写激活记忆中的链接，重建索引、清缓存，返回 `{ ok, applied, skipped, errors, backups, rewrites }`；`applyAuto: true` 会额外选中计划中的全部自动操作。
  - `POST /memory/consolidate/confirm` `{ root, scope, file, expectedRevision? }` → 确认推断条目：写 `confirmed: true`、`stale: false`，返回 `{ ok, scope, file, revision, confirmed }`。
  - 写后增量：工具写入或直接写入后，由 `MemoryService.scheduleAutoConsolidation(context, 'write', { excludeTargets })` 异步执行自动操作，不阻塞写入结果，失败只记日志；本次刚写入的目标不进入这次自动整理，下一次写入或手动 dry-run 再覆盖；自动操作成功归档后同样重写指向已归档名称的链接。
- HTTP 响应：成功 200 `{ ok: true, ... }`；业务失败 200 `{ ok: false, error, code? }`；非法方法 405；服务器异常 500 并 `logger.warn`。

## 前端 `client.js`

- `window.__ModuleLoader__.load({ id: '@dyxang/dsh-memory-v2', factory(require) { ... return { inject: ['slots','locale'], apply(ctx) { ... } } } })`。
- 注册 locale 字典（zh/en）和 `settings.section`（`id: 'memory'`，`order: 11`，`label: () => t('entry.label')`，`locale: NS`）以及 `settings.section.icon`（同 id）。不导入 Harness Client 包。
- 页面功能：
  1. 根选择器（user / 各项目）与刷新。
  2. 记忆列表与筛选（作用域、状态、类型、注入层、标签、搜索）；选中后展示详情。
  3. 逐行删除：显示 `bodyLines`，每行带删除按钮，调用 `/memory/file/line-delete`；常驻文件逐行删规则。
  4. 编辑：可改 title/description/tags/body；丢弃、恢复、删除到回收站。
  5. 关系图：内联 SVG 展示记忆节点与标签枢纽节点（标签为方形枢纽，记忆按类型着色为圆形）；确定性力导向布局使用空间网格分桶避免全对比较，种子由节点 id 哈希得到；支持拖拽节点固定、拖拽空白平移、滚轮与按钮缩放、适应画面、重新排布、搜索、标签突出、显示/隐藏无效记忆，位置按 `dsh-memory:graph:v2:<root.key>` 写入 localStorage；新记忆基于已保存邻居位置放置，已删除节点的位置会被清理并写回。
  6. 整理：顶部选择整理模型与推理档位（继承插件设置、跟随 DSH 默认、指定 provider/model），显示下一次运行实际生效的路由和插件配置错误；运行结构检查、生成整理提案、勾选提案并应用；显示 rationale、目标文件、变更摘要、跳过与错误、备份提示。生成提案后显示审查记忆数、结构问题数、本次模型路由以及无提案时的原因（无记忆、模型返回空列表或调用/解析失败）。提案界面不显示内部 revision。
  8. 整理（去重与压缩）：运行整理 dry-run，展示自动操作与提案、目标、理由、依据和新条目预览；自动操作默认勾选，`merge_similar` 与 `abstract` 必须手动勾选；应用后显示应用、跳过、错误与备份信息，并刷新结构检查。详情页展示整理元数据（合并自、归档替代者、推断与依据、冲突与过期标记），并为未确认的推断条目提供确认按钮。
  7. 回收站：列出批次、恢复单条、清空。
- 只用 `--dsw-alias-*` 主题变量；所有可见文案走 locale；加载中与失败要有提示。

## 测试与验收

- `node --test tests/*.test.mjs` 在 `dsh-memory` 目录运行，零外部依赖。
- core 测试覆盖格式解析/渲染、存储读写、逐行删除、丢弃/恢复、回收站、备份、索引重建、图边与邻居、预算截断、审计检查、整理提案解析与 apply。
- host 测试覆盖 `memory` 工具全部动作、预算拒绝、权限 guard、路由读写、整理 apply/confirm 与写后自动整理（临时 storageRoot，不碰真实记忆）。
- `node --check` 检查 `index.js`、`client.js`、`host/*.js`、`src/*.js`；manifest 测试检查 package.json、cordis.patch.yml、locale、icon、exports。
- 不安装到运行中的 web profile，不提交、不推送。
