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
  maintenanceModel: '',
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
- `parseMemoryFile(text)` → `{ hasFrontmatter, meta, body, errors }`；`meta` 含 name/title/description/type/scope/layer/tags/status/created/updated/source/supersedes；支持 `tags: [a, b]` 与块列表、引号标量；解析失败不抛异常，记入 `errors`。
- `renderMemoryFile(meta, body)` → 规范化文本（字段顺序固定，`tags` 用 `[a, b]`，可选字段省略）。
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
- `updateFile(file, { body, title, description, tags, expectedRevision } = {})` → 只改给定字段；`updated = today()`；保持 name/type/scope/layer/status/created/source/supersedes 不变；返回新条目。
- `deleteLine(file, lineIndex, expectedRevision)` → 删除 body 第 `lineIndex` 行（0 起），保留其余行，更新 `updated`，返回新条目；越界抛 `MEMORY_ARGUMENT`。
- `setStatus(file, status, expectedRevision)` → 更新 `status` 与 `updated`。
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

### `src/audit.js`

- `auditMemory({ roots, limits })`，`roots = [{ scope, rootDir, entries, indexText, usage }]`
  - 返回 `{ issues: [{ severity: 'error'|'warn', code, scope, file?, message }], counts: { errors, warnings } }`
  - 检查：frontmatter 无效、必填字段缺失、scope 与根不符、layer 与文件名不符、tags 为空/非法、name 重复、激活孤立节点、悬空链接、supersedes 目标不存在或目标未 invalid、激活 on-file 缺索引行、索引行指向不存在或非激活文件、索引超预算、常驻层超预算、正文超长、激活 on-file 数量超限、user 根正文含当前项目绝对路径提示。

### `src/layers.js`

- `formatPromptView({ user, project, limits })`，`user/project = { alwaysOnRules, indexLines }`（indexLines 是 `MEMORY.md` 的非空行数组）
  - 输出：`## Always on — how you work`（`### User — all workspaces` 与 `### This workspace` 小节，按各 scope 行/字符预算截断并附提示）；`## On file — read a body when its topic comes up`（user 行加 `[user] ` 前缀，project 行原样；合并 200 行/25000 字符预算，截断附提示）。
- `alwaysOnUsage(lines, limits)` → `{ lines, chars, lineLimit, charLimit, overBudget }`

### `src/prompt.js`

- `buildMemoryContent({ userRoot, projectRoot, limits })` → 英文 Memory 规则段：两个根路径、字段、三维含义、标签与 `[[name]]` 链接、预算、写入闸门、工具动作、不能编辑 `MEMORY.md`、模型只能丢弃不能删除。保持简洁。
- `buildMaintenancePrompt({ memories, audit, limits })` → `{ system, user }`；要求模型只输出 JSON：`{ "proposals": [{ id, kind, scope, targets: [{ file, scope, revision }], rationale, changes }] }`，`kind` ∈ `update | retag | link | merge | discard | delete | move-scope`；`changes` 可含 `title/description/tags/body/toScope`；只基于给定记忆，不编造事实。
- `parseMaintenanceResponse(text)` → 容错提取第一个 JSON 对象并校验 `proposals` 数组，返回 `{ proposals, errors }`；解析失败返回 `proposals: []` 与错误。

### `src/maintenance.js`

- `applyProposal(proposal, { userStore, projectStore })` → 执行单条提案，返回 `{ ok, applied?, skipped?, error? }`；按 targets 的 `revision` 做乐观校验，过期返回 `skipped`；kind 语义见下。
  - `update` / `retag` / `link`：对 `targets[0]` 调 `updateFile`，`changes` 传 title/description/tags/body。
  - `merge`：`targets[0]` 是保留文件，其余为被合并文件；更新保留文件，然后把其余文件置 `invalid`。
  - `discard`：所有 targets 置 `invalid`。
  - `delete`：所有 targets 调 `deleteToTrash`。
  - `move-scope`：把 `targets[0]` 从当前 scope 移到 `changes.toScope`；改 frontmatter `scope` 与 `updated`，写入目标根，源文件移入回收站；目标重名报错。
- `normalizeProposal(proposal, index)` → 生成稳定 id（`p1`…）与默认字段。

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
- `read` 用 `neighborsFor` 返回邻居指针；`add`/`update` 前检查预算并返回 `alwaysOn` 或 `index` 用量；`add` 支持 `supersedes` 并把旧记忆置 invalid；`discard` 拒绝常驻文件；`audit` 调用 core 审计。

### `host/permission.js`

- `installMemoryWritePermission({ ctx, registry, config, logger })`：
  - `tools/pre-execute`：`write`/`edit` 目标是内存根内 `.md` 且配置允许时返回 `{ kind: 'allow' }`，其余 `next()`。
  - `ctx.tools.guard`：拒绝直接写 `MEMORY.md`。
  - `tools/post-execute`：对写入的内存根执行 `reconcileIndex()` 并 `invalidate()` 上下文缓存。
  - 根集合：当前会话的 project 根与 user 根。使用 `resolveMemoryPath`/containment 判断。

### `host/service.js` + `host/routes.js`

- `MemoryService` 提供 UI 操作，全部返回 JSON 友好对象；`routes.js` 注册回环 HTTP 路由，全部先过 `ctx.connection.requestRejection(req)`。
- 根选择：`root=user` 或 `root=project:<workspaceId>` 或 `root=session:<sessionId>`；`/memory/status` 返回可用根列表（user 根 + workspaceRegistry.list() 的工作区 + 已有会话上下文）。
- 路由：
  - `GET /memory/status` → `{ ok, storageRoot, roots: [{ key, scope, rootDir, label }] }`
  - `GET /memory/files?root=` → `{ ok, root, entries, usage, limits }`
  - `GET /memory/file?root=&file=` → `{ ok, file, content, meta, body, bodyLines: [{ index, text }], revision, links, backlinks, neighbors }`
  - `POST /memory/file/update` `{ root, file, expectedRevision?, body?, title?, description?, tags? }`
  - `POST /memory/file/line-delete` `{ root, file, line, expectedRevision? }`（`line` 为 `bodyLines` 的 0 起 index）
  - `POST /memory/file/discard`、`/memory/file/restore`、`/memory/file/delete`
  - `GET /memory/trash?root=`、`POST /memory/trash/restore`、`POST /memory/trash/empty`
  - `GET /memory/graph?root=`（project 根返回 user+project 合并视图；user 根只返回 user）
  - `GET /memory/audit?root=`
  - `POST /memory/maintenance/plan` `{ root }` → `{ ok, planId, audit, proposals, modelError? }`；调用 `ctx.llm.stream`，模型取 `agentDefaultModel.currentSelection()`，`config.maintenanceModel` 非空时覆盖 model。计划保存在内存 Map（带时间戳），不自动应用。
  - `POST /memory/maintenance/apply` `{ root, planId, proposalIds }` → 先备份相关根，再逐条 `applyProposal`，重建索引、清缓存，返回 `{ ok, applied, skipped, errors }`。
- HTTP 响应：成功 200 `{ ok: true, ... }`；业务失败 200 `{ ok: false, error, code? }`；非法方法 405；服务器异常 500 并 `logger.warn`。

## 前端 `client.js`

- `window.__ModuleLoader__.load({ id: '@dyxang/dsh-memory-v2', factory(require) { ... return { inject: ['slots','locale'], apply(ctx) { ... } } } })`。
- 注册 locale 字典（zh/en）和 `settings.section`（`id: 'memory'`，`order: 11`，`label: () => t('entry.label')`，`locale: NS`）以及 `settings.section.icon`（同 id）。不导入 Harness Client 包。
- 页面功能：
  1. 根选择器（user / 各项目）与刷新。
  2. 记忆列表与筛选（作用域、状态、类型、注入层、标签、搜索）；选中后展示详情。
  3. 逐行删除：显示 `bodyLines`，每行带删除按钮，调用 `/memory/file/line-delete`；常驻文件逐行删规则。
  4. 编辑：可改 title/description/tags/body；丢弃、恢复、删除到回收站。
  5. 关系图：内联 SVG 画节点和三类边，激活实线、丢弃虚线，点击节点跳到记忆。
  6. 整理：运行结构检查、生成整理提案、勾选提案并应用；显示 rationale、目标、变更摘要、跳过与错误、备份提示。
  7. 回收站：列出批次、恢复单条、清空。
- 只用 `--dsw-alias-*` 主题变量；所有可见文案走 locale；加载中与失败要有提示。

## 测试与验收

- `node --test tests/*.test.mjs` 在 `dsh-memory` 目录运行，零外部依赖。
- core 测试覆盖格式解析/渲染、存储读写、逐行删除、丢弃/恢复、回收站、备份、索引重建、图边与邻居、预算截断、审计检查、整理提案解析与 apply。
- host 测试覆盖 `memory` 工具全部动作、预算拒绝、权限 guard、路由读写与整理 apply（临时 storageRoot，不碰真实记忆）。
- `node --check` 检查 `index.js`、`client.js`、`host/*.js`、`src/*.js`；manifest 测试检查 package.json、cordis.patch.yml、locale、icon、exports。
- 不安装到运行中的 web profile，不提交、不推送。
