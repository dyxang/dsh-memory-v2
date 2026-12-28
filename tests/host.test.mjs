import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { limitsFor, normalizeConfig } from '../src/constants.js'
import { renderMemoryFile } from '../src/format.js'
import { resolveProjectMemoryRoot } from '../src/paths.js'
import { MemoryStore } from '../src/store.js'
import { MemoryContextRegistry } from '../host/context.js'
import { createMemoryTool } from '../host/tool.js'
import { installMemoryWritePermission } from '../host/permission.js'
import { MemoryService } from '../host/service.js'
import { installMemoryRoutes } from '../host/routes.js'

async function makeEnv(t, overrides = {}) {
  const base = await mkdtemp(join(tmpdir(), 'dsh-memory-host-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const workspace = join(base, 'workspace')
  await mkdir(workspace, { recursive: true })
  const storage = join(base, 'storage')
  const config = normalizeConfig({ storageRoot: storage, ...overrides })
  const logger = {
    warnings: [],
    warn(message) { this.warnings.push(message) },
  }
  const registry = new MemoryContextRegistry({ config, env: {}, logger })
  const workspaceRecord = { id: 'ws1', title: 'Workspace One', defaultEnvironmentId: 'env1' }
  const workspaceRegistry = {
    list: () => [workspaceRecord],
    get: (id) => (id === 'ws1' ? workspaceRecord : undefined),
    environments: { mainDirectory: (id) => (id === 'env1' ? workspace : undefined) },
    resolveByPath: async (path) => (path === workspace ? workspaceRecord : undefined),
  }
  const agent = { session: { id: 's1', header: { cwd: workspace } }, id: 's1' }
  const context = await registry.contextFor(agent, workspaceRegistry)
  const tool = createMemoryTool({ registry, config, logger })
  const exec = { agent }
  const service = new MemoryService({
    config,
    registry,
    logger,
    getWorkspaceRegistry: () => workspaceRegistry,
  })
  return {
    base,
    workspacePath: workspace,
    storageRoot: storage,
    config,
    logger,
    registry,
    workspaceRegistry,
    agent,
    context,
    tool,
    service,
    call: (args) => tool.execute(args, exec),
  }
}

function memoryMeta(overrides = {}) {
  return {
    name: 'direct',
    title: 'Direct',
    description: 'Direct write',
    type: 'semantic',
    scope: 'project',
    layer: 'on-file',
    tags: ['test'],
    status: 'active',
    created: '2026-12-25',
    updated: '2026-12-25',
    ...overrides,
  }
}

function addArgs(overrides = {}) {
  return {
    action: 'add',
    file: 'price-rule.md',
    title: '调价分组口径',
    description: '同价同调按同一物料同价',
    type: 'semantic',
    scope: 'project',
    layer: 'on-file',
    tags: ['price-adjustment', 'workbook'],
    body: '分组键是名称、型号规格、单位。见 [[other-memory]]。',
    ...overrides,
  }
}

test('memory tool: add and update store bodies without blank lines', async (t) => {
  const env = await makeEnv(t)
  const added = await env.call(addArgs({ body: '第一行\n\n第二行\n \n第三行' }))
  assert.equal(added.ok, true)
  assert.equal(added.entry.body, '第一行\n第二行\n第三行')
  const raw = await readFile(join(env.context.projectStore.rootDir, 'price-rule.md'), 'utf8')
  assert.ok(raw.includes('\n---\n\n第一行\n第二行\n第三行\n'))

  const updated = await env.call({
    action: 'update',
    file: 'price-rule.md',
    scope: 'project',
    old_string: '第一行',
    new_string: '第一行\n\n插入行',
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.entry.body, '第一行\n插入行\n第二行\n第三行')
})

function fakeModelLlm() {
  const models = {
    'provider-a': [
      {
        id: 'model-a',
        name: 'Model A',
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'low',
        },
      },
      { id: 'default-model', name: 'Default Model' },
    ],
    'provider-b': [
      { id: 'model-b', name: 'Model B', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
    ],
  }
  const llm = {
    calls: [],
    proposals: [],
    listProviders: () => [
      { id: 'provider-a', name: 'Provider A' },
      { id: 'provider-b', name: 'Provider B' },
    ],
    listModels: async (provider) => models[provider] ?? [],
    resolveModelInfo: async (provider, model) => {
      const found = (models[provider] ?? []).find((item) => item.id === model)
      if (found === undefined) throw new Error('unknown model')
      return found
    },
    async *stream(options) {
      llm.calls.push(options)
      yield { type: 'text-delta', text: JSON.stringify({ proposals: llm.proposals }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  return llm
}

function sequenceModelLlm(responses) {
  const llm = fakeModelLlm()
  llm.calls = []
  llm.responses = [...responses]
  llm.stream = async function* (options) {
    llm.calls.push(options)
    const response = llm.responses.shift() ?? '{"proposals":[]}'
    yield { type: 'text-delta', text: typeof response === 'string' ? response : JSON.stringify(response) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  return llm
}

/* ------------------------------------------------------------------ tool */

test('memory tool: add, list, read, update, search, discard, audit roundtrip', async (t) => {
  const env = await makeEnv(t)
  const { call, context } = env

  const added = await call(addArgs())
  assert.equal(added.ok, true, JSON.stringify(added))
  assert.equal(added.file, 'price-rule.md')
  assert.ok(added.revision)
  assert.equal(added.usage.index.lines, 1)
  const index = await readFile(join(context.rootDir, 'MEMORY.md'), 'utf8')
  assert.match(index, /- \[调价分组口径\]\(price-rule\.md\) — 同价同调按同一物料同价 · #price-adjustment #workbook/u)

  const other = await call(addArgs({
    file: 'other-memory.md',
    title: '另一条',
    description: '同标签的邻居',
    tags: ['workbook'],
    body: '另一条正文。',
  }))
  assert.equal(other.ok, true, JSON.stringify(other))

  const userMemory = await call(addArgs({
    file: 'user-note.md',
    title: '用户记忆',
    description: '跨工作区事实',
    type: 'semantic',
    scope: 'user',
    tags: ['user-prefs'],
    body: '用户事实。',
  }))
  assert.equal(userMemory.ok, true, JSON.stringify(userMemory))

  const list = await call({ action: 'list' })
  assert.equal(list.ok, true)
  assert.deepEqual(list.entries.map((entry) => entry.file).sort(), ['other-memory.md', 'price-rule.md', 'user-note.md'])
  const priceList = list.entries.find((entry) => entry.file === 'price-rule.md')
  assert.equal(priceList.scope, 'project')
  assert.equal(priceList.type, 'semantic')
  assert.equal(Object.hasOwn(priceList, 'revision'), false)

  const read = await call({ action: 'read', file: 'price-rule.md', scope: 'project' })
  assert.equal(read.ok, true, JSON.stringify(read))
  assert.equal(Object.hasOwn(read, 'revision'), false)
  assert.match(read.body, /分组键/u)
  assert.equal(read.description, '同价同调按同一物料同价')
  assert.deepEqual(read.tags, ['price-adjustment', 'workbook'])
  assert.equal(Object.hasOwn(read, 'related'), false)
  const readText = env.tool.output.render({}, read)[0].text
  assert.equal(readText.includes('revision'), false)
  assert.equal(readText.includes(context.rootDir), false)
  assert.equal(readText.includes('分组键是名称'), true)
  assert.equal(readText.split('分组键是名称').length - 1, 1, 'body appears once')
  assert.equal(readText.split('同价同调按同一物料同价').length - 1, 1, 'description appears once')
  assert.equal(readText.split('tags: price-adjustment, workbook').length - 1, 1, 'tags appear once')
  assert.equal(readText.includes('same tag'), false)
  const related = await call({ action: 'read', file: 'price-rule.md', scope: 'project', related: true })
  const otherPointer = related.related.sameTag.find((node) => node.name === 'other-memory')
  assert.ok(otherPointer, 'same-tag neighbor should be returned only when requested')
  assert.equal(Object.hasOwn(otherPointer, 'body'), false)
  const relatedText = env.tool.output.render({}, related)[0].text
  assert.match(relatedText, /same tag: .*other-memory/u)

  const updated = await call({
    action: 'update',
    file: 'price-rule.md',
    scope: 'project',
    old_string: '分组键是名称',
    new_string: '分组键：名称',
    title: '调价分组口径（新）',
  })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  assert.equal(updated.entry.meta.title, '调价分组口径（新）')
  assert.match(updated.entry.body, /分组键：名称/u)
  const updateText = env.tool.output.render({}, updated)[0].text
  assert.equal(updateText.includes(updated.revision), false)

  const missingAnchor = await call({
    action: 'update',
    file: 'price-rule.md',
    scope: 'project',
    old_string: '不存在的锚点',
    new_string: 'x',
  })
  assert.equal(missingAnchor.ok, false)
  assert.equal(missingAnchor.code, 'MEMORY_ANCHOR')

  const duplicateAnchor = await call({
    action: 'update',
    file: 'price-rule.md',
    scope: 'project',
    old_string: '、',
    new_string: '、',
  })
  assert.equal(duplicateAnchor.ok, false)
  assert.equal(duplicateAnchor.code, 'MEMORY_ANCHOR')

  const searchQuery = await call({ action: 'search', query: '物料' })
  assert.equal(searchQuery.ok, true)
  assert.deepEqual(searchQuery.results.map((result) => result.file), ['price-rule.md'])

  const searchTag = await call({ action: 'search', tag: 'workbook' })
  assert.equal(searchTag.ok, true)
  assert.deepEqual(searchTag.results.map((result) => result.file).sort(), ['other-memory.md', 'price-rule.md'])

  const searchScope = await call({ action: 'search', scope: 'user' })
  assert.equal(searchScope.ok, true)
  assert.deepEqual(searchScope.results.map((result) => result.file), ['user-note.md'])

  const noCondition = await call({ action: 'search' })
  assert.equal(noCondition.ok, false)
  assert.equal(noCondition.code, 'MEMORY_ARGUMENT')

  const discarded = await call({ action: 'discard', file: 'other-memory.md', scope: 'project' })
  assert.equal(discarded.ok, true, JSON.stringify(discarded))
  assert.equal(discarded.entry.meta.status, 'invalid')
  const defaultList = await call({ action: 'list', scope: 'project' })
  assert.equal(defaultList.entries.some((entry) => entry.file === 'other-memory.md'), false)
  const invalidList = await call({ action: 'list', scope: 'project', status: 'invalid' })
  assert.deepEqual(invalidList.entries.map((entry) => entry.file), ['other-memory.md'])
  const indexAfterDiscard = await readFile(join(context.rootDir, 'MEMORY.md'), 'utf8')
  assert.equal(indexAfterDiscard.includes('other-memory.md'), false)
  const rawAfterDiscard = await readFile(join(context.rootDir, 'other-memory.md'), 'utf8')
  const repeated = await call({ action: 'discard', file: 'other-memory.md', scope: 'project' })
  assert.equal(repeated.ok, true, JSON.stringify(repeated))
  assert.equal(repeated.alreadyInvalid, true)
  assert.equal(repeated.revision, discarded.revision)
  assert.equal(await readFile(join(context.rootDir, 'other-memory.md'), 'utf8'), rawAfterDiscard)
  assert.match(env.tool.output.render({}, repeated)[0].text, /^already discarded /u)

  const audit = await call({ action: 'audit' })
  assert.equal(audit.ok, false)
  assert.match(audit.error, /unknown action/u)

  const discardAlwaysOn = await call({ action: 'discard', file: 'always-on.md', scope: 'project' })
  assert.equal(discardAlwaysOn.ok, false)
  assert.equal(discardAlwaysOn.code, 'MEMORY_ARGUMENT')

  const missing = await call({ action: 'read', file: 'nope.md' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'MEMORY_NOT_FOUND')

  const unknown = await call({ action: 'explode' })
  assert.equal(unknown.ok, false)
})

test('memory tool: always-on add appends rules and update edits a rule', async (t) => {
  const env = await makeEnv(t)
  const { call, context } = env

  const first = await call({
    action: 'add',
    layer: 'always-on',
    scope: 'project',
    type: 'procedural',
    title: '项目规则',
    description: '当前项目规则',
    tags: ['rules'],
    body: '规则一\n\n<!-- 注释忽略 -->\n规则二',
  })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.file, 'always-on.md')
  assert.equal(first.usage.alwaysOn.project.lines, 2)
  let content = await readFile(join(context.rootDir, 'always-on.md'), 'utf8')
  assert.match(content, /规则一/u)
  assert.match(content, /规则二/u)

  const second = await call({
    action: 'add',
    layer: 'always-on',
    scope: 'project',
    type: 'procedural',
    title: '项目规则',
    description: '当前项目规则',
    tags: ['rules'],
    body: '规则二\n规则三',
  })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.usage.alwaysOn.project.lines, 3)
  content = await readFile(join(context.rootDir, 'always-on.md'), 'utf8')
  assert.equal((content.match(/规则二/gu) ?? []).length, 1)

  const unchanged = await call({
    action: 'add',
    layer: 'always-on',
    scope: 'project',
    type: 'procedural',
    title: '项目规则',
    description: '当前项目规则',
    tags: ['rules'],
    body: '规则一',
  })
  assert.equal(unchanged.ok, true, JSON.stringify(unchanged))
  assert.equal(unchanged.changed, false)

  const updated = await call({
    action: 'update',
    file: 'always-on.md',
    scope: 'project',
    old_string: '规则三',
    new_string: '规则三（改）',
  })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  assert.match(updated.entry.body, /规则三（改）/u)

  const read = await call({ action: 'read', file: 'always-on.md', scope: 'project' })
  assert.equal(read.ok, true)
  assert.equal(read.body.includes('规则二'), true)
})

test('memory tool: add supports supersedes and marks the old memory invalid', async (t) => {
  const env = await makeEnv(t)
  const { call } = env
  const old = await call(addArgs({ file: 'old-rule.md', tags: ['old'], body: '旧规则。' }))
  assert.equal(old.ok, true, JSON.stringify(old))
  const newer = await call(addArgs({
    file: 'new-rule.md',
    title: '新规则',
    description: '替代旧规则',
    tags: ['new'],
    body: '新规则。',
    supersedes: 'old-rule',
  }))
  assert.equal(newer.ok, true, JSON.stringify(newer))
  assert.equal(newer.entry.meta.supersedes, 'old-rule')
  assert.equal(newer.superseded.file, 'old-rule.md')
  assert.equal((await env.context.projectStore.readFile('old-rule.md')).meta.status, 'invalid')
  const index = await readFile(join(env.context.rootDir, 'MEMORY.md'), 'utf8')
  assert.equal(index.includes('old-rule.md'), false)
  assert.match(index, /new-rule\.md/u)
})

test('memory tool: budget rejections keep files and index unchanged', async (t) => {
  const indexEnv = await makeEnv(t, { indexLines: 1 })
  assert.equal((await indexEnv.call(addArgs())).ok, true)
  const beforeIndex = await readFile(join(indexEnv.context.rootDir, 'MEMORY.md'), 'utf8')
  const overIndex = await indexEnv.call(addArgs({ file: 'second.md', body: '第二条。' }))
  assert.equal(overIndex.ok, false)
  assert.equal(overIndex.code, 'MEMORY_BUDGET')
  const afterIndex = await readFile(join(indexEnv.context.rootDir, 'MEMORY.md'), 'utf8')
  assert.equal(afterIndex, beforeIndex)
  await assert.rejects(readFile(join(indexEnv.context.rootDir, 'second.md'), 'utf8'))

  const alwaysOnEnv = await makeEnv(t, { alwaysOnProjectLines: 1 })
  const firstRule = await alwaysOnEnv.call({
    action: 'add', layer: 'always-on', scope: 'project', type: 'procedural',
    title: '规则', description: '规则', tags: ['rules'], body: '规则一',
  })
  assert.equal(firstRule.ok, true)
  const beforeAlwaysOn = await readFile(join(alwaysOnEnv.context.rootDir, 'always-on.md'), 'utf8')
  const overAlwaysOn = await alwaysOnEnv.call({
    action: 'add', layer: 'always-on', scope: 'project', type: 'procedural',
    title: '规则', description: '规则', tags: ['rules'], body: '规则二',
  })
  assert.equal(overAlwaysOn.ok, false)
  assert.equal(overAlwaysOn.code, 'MEMORY_BUDGET')
  assert.equal(await readFile(join(alwaysOnEnv.context.rootDir, 'always-on.md'), 'utf8'), beforeAlwaysOn)

  const bodyEnv = await makeEnv(t, { bodyChars: 5 })
  const overBody = await bodyEnv.call(addArgs({ body: '太长的正文内容' }))
  assert.equal(overBody.ok, false)
  assert.equal(overBody.code, 'MEMORY_BUDGET')
  await assert.rejects(readFile(join(bodyEnv.context.rootDir, 'price-rule.md'), 'utf8'))

  const activeEnv = await makeEnv(t, { maxActivePerScope: 1 })
  assert.equal((await activeEnv.call(addArgs())).ok, true)
  const overActive = await activeEnv.call(addArgs({ file: 'second.md', body: '第二条。' }))
  assert.equal(overActive.ok, false)
  assert.equal(overActive.code, 'MEMORY_BUDGET')
})

/* ------------------------------------------------------------- permission */

function fakePermissionCtx() {
  const listeners = new Map()
  const guards = []
  const disposers = []
  const ctx = {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => {}
    },
    effect(fn) {
      const disposer = fn()
      disposers.push(disposer)
      return disposer
    },
    tools: {
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
  }
  return { ctx, listeners, guards, disposers }
}

test('permission: allows memory-root markdown writes, denies MEMORY.md, rebuilds index', async (t) => {
  const env = await makeEnv(t)
  const fake = fakePermissionCtx()
  installMemoryWritePermission({ ctx: fake.ctx, registry: env.registry, config: env.config, logger: env.logger })

  const pre = fake.listeners.get('tools/pre-execute') ?? []
  assert.equal(pre.length, 1)
  const next = async () => ({ kind: 'ask' })
  const writeExec = (file, extra = {}) => ({
    name: 'write',
    arguments: { file_path: file, ...extra },
    agent: env.agent,
    signal: new AbortController().signal,
  })

  assert.deepEqual(await pre[0](writeExec(join(env.context.rootDir, 'direct.md')), next), { kind: 'allow' })
  assert.deepEqual(await pre[0](writeExec(join(env.registry.userRootDir, 'user-direct.md')), next), { kind: 'allow' })
  assert.deepEqual(await pre[0](writeExec(join(env.context.rootDir, 'nested', 'x.md')), next), { kind: 'ask' })
  assert.deepEqual(await pre[0](writeExec(join(env.base, 'outside.md')), next), { kind: 'ask' })
  assert.deepEqual(await pre[0]({ name: 'bash', arguments: { command: 'ls' }, agent: env.agent }, next), { kind: 'ask' })

  assert.equal(fake.guards.length, 1)
  const denied = fake.guards[0](writeExec(join(env.context.rootDir, 'MEMORY.md')))
  assert.equal(typeof denied, 'string')
  assert.match(denied, /MEMORY\.md/u)
  assert.equal(fake.guards[0](writeExec(join(env.context.rootDir, 'direct.md'))), undefined)
  assert.equal(fake.guards[0](writeExec(join(env.base, 'MEMORY.md'))), undefined)

  const post = fake.listeners.get('tools/post-execute') ?? []
  assert.equal(post.length, 1)

  const directPath = join(env.context.rootDir, 'direct.md')
  const meta = memoryMeta({ name: 'direct', title: 'Direct', description: '直接写入' })
  await writeFile(directPath, renderMemoryFile(meta, '直接写入的正文。'))
  const decision = await post[0](writeExec(directPath), { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(decision.kind, 'accept')
  const index = await readFile(join(env.context.rootDir, 'MEMORY.md'), 'utf8')
  assert.match(index, /- \[Direct\]\(direct\.md\) — 直接写入 · #test/u)
  // The write path awaits a fresh prompt view, so the synchronous read is current.
  assert.match(env.context.promptView(limitsFor(env.config)), /direct — 直接写入 #test/u)

  // A failed write does not rebuild anything and stays a plain accept.
  const failedDecision = await post[0](writeExec(join(env.context.rootDir, 'direct.md')), { isError: true, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(failedDecision.kind, 'accept')
})

test('permission: direct always-on write gets an over-budget warning appended', async (t) => {
  const env = await makeEnv(t, { alwaysOnProjectLines: 1 })
  const fake = fakePermissionCtx()
  installMemoryWritePermission({ ctx: fake.ctx, registry: env.registry, config: env.config, logger: env.logger })
  const post = (fake.listeners.get('tools/post-execute') ?? [])[0]
  const alwaysOnPath = join(env.context.rootDir, 'always-on.md')
  const meta = memoryMeta({
    name: 'always-on',
    title: '规则',
    description: '项目规则',
    type: 'procedural',
    layer: 'always-on',
    tags: ['rules'],
  })
  await writeFile(alwaysOnPath, renderMemoryFile(meta, '规则一\n规则二'))
  const exec = {
    name: 'edit',
    arguments: { file_path: alwaysOnPath },
    agent: env.agent,
    signal: new AbortController().signal,
  }
  const decision = await post(exec, { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(decision.kind, 'accept')
  assert.ok(Array.isArray(decision.content))
  assert.match(decision.content.map((block) => block.text).join('\n'), /always-on layer is over budget/u)
})

test('permission: allowMemoryWrites=false installs no pre-execute widening', async (t) => {
  const env = await makeEnv(t, { allowMemoryWrites: false })
  const fake = fakePermissionCtx()
  installMemoryWritePermission({ ctx: fake.ctx, registry: env.registry, config: env.config, logger: env.logger })
  assert.equal((fake.listeners.get('tools/pre-execute') ?? []).length, 0)
  assert.equal(fake.guards.length, 1)
})

/* ----------------------------------------------------------------- routes */

function makeRouteCtx() {
  const routes = new Map()
  const disposers = []
  const ctx = {
    webServer: {
      register(definition) {
        if (routes.has(definition.path)) throw new Error(`duplicate route ${definition.path}`)
        routes.set(definition.path, definition)
        return () => routes.delete(definition.path)
      },
    },
    effect(fn) {
      const disposer = fn()
      disposers.push(disposer)
      return disposer
    },
  }
  return { ctx, routes }
}

async function callRoute(routes, method, path, { body } = {}) {
  const [pathname, search = ''] = path.split('?')
  const definition = routes.get(pathname)
  assert.ok(definition, `route ${pathname} should be registered`)
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const req = {
    method,
    url: `http://localhost${path}`,
    headers: {},
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  let status = 0
  let payload = ''
  const headers = {}
  const res = {
    get statusCode() { return status },
    set statusCode(value) { status = value },
    setHeader(name, value) { headers[name] = value },
    end(text = '') { payload = text },
  }
  await definition.handler(req, res)
  let json
  try {
    json = payload.length > 0 ? JSON.parse(payload) : undefined
  } catch {
    json = undefined
  }
  return { status, headers, body: json, raw: payload }
}

async function seedForRoutes(env) {
  const added = await env.call(addArgs({ body: '第一行\n第二行' }))
  assert.equal(added.ok, true, JSON.stringify(added))
  return added
}

test('routes: required auth, method check, files and read', async (t) => {
  const env = await makeEnv(t)
  const route = makeRouteCtx()
  installMemoryRoutes({ ctx: route.ctx, service: env.service, logger: env.logger })
  assert.equal(route.routes.size, 20)
  for (const definition of route.routes.values()) {
    assert.equal(definition.kind, 'exact')
    assert.equal(definition.auth, 'required')
  }

  const status = await callRoute(route.routes, 'GET', '/memory/status')
  assert.equal(status.status, 200)
  assert.equal(status.body.ok, true)
  assert.equal(status.body.storageRoot, env.storageRoot)
  const keys = status.body.roots.map((root) => root.key)
  assert.ok(keys.includes('user'))
  assert.ok(keys.includes('project:ws1'))
  assert.ok(keys.includes('session:s1'))
  // The project root follows the workspace's default environment directory.
  const projectRoot = status.body.roots.find((root) => root.key === 'project:ws1')
  assert.equal(projectRoot.rootDir, resolveProjectMemoryRoot({
    storageRoot: env.storageRoot,
    workspacePath: env.workspacePath,
    workspaceId: 'ws1',
  }))

  const wrongMethod = await callRoute(route.routes, 'POST', '/memory/status', { body: {} })
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.body.code, 'METHOD_NOT_ALLOWED')

  const added = await seedForRoutes(env)

  const files = await callRoute(route.routes, 'GET', '/memory/files?root=project%3Aws1')
  assert.equal(files.status, 200)
  assert.equal(files.body.ok, true)
  assert.ok(files.body.entries.some((entry) => entry.file === 'price-rule.md'))
  assert.equal(files.body.usage.index.lines, 1)
  assert.equal(files.body.limits.index.lines, 200)

  const file = await callRoute(route.routes, 'GET', '/memory/file?root=project%3Aws1&file=price-rule.md')
  assert.equal(file.status, 200)
  assert.equal(file.body.ok, true)
  assert.equal(file.body.revision, added.revision)
  assert.deepEqual(file.body.bodyLines, [{ index: 0, text: '第一行' }, { index: 1, text: '第二行' }])
  assert.ok(Array.isArray(file.body.links))
  assert.ok(Array.isArray(file.body.backlinks))
  assert.equal(typeof file.body.neighbors, 'object')

  const unknownRoot = await callRoute(route.routes, 'GET', '/memory/files?root=project%3Amissing')
  assert.equal(unknownRoot.status, 200)
  assert.equal(unknownRoot.body.ok, false)
  assert.equal(unknownRoot.body.code, 'MEMORY_UNKNOWN_ROOT')

  const badJson = await callRoute(route.routes, 'POST', '/memory/file/update', { body: undefined })
  assert.equal(badJson.status, 200)
  assert.equal(badJson.body.ok, false)
  assert.equal(badJson.body.code, 'MEMORY_ARGUMENT')
})

test('routes: update, line delete, discard, restore, delete, trash restore and empty', async (t) => {
  const env = await makeEnv(t)
  const route = makeRouteCtx()
  installMemoryRoutes({ ctx: route.ctx, service: env.service, logger: env.logger })
  await seedForRoutes(env)

  const updated = await callRoute(route.routes, 'POST', '/memory/file/update', {
    body: { root: 'project:ws1', file: 'price-rule.md', body: '第一行\n第二行\n第三行', title: '新标题' },
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.ok, true, JSON.stringify(updated.body))
  assert.equal(updated.body.entry.meta.title, '新标题')
  const revision = updated.body.revision

  const outdated = await callRoute(route.routes, 'POST', '/memory/file/line-delete', {
    body: { root: 'project:ws1', file: 'price-rule.md', line: 1, expectedRevision: 'stale-revision' },
  })
  assert.equal(outdated.body.ok, false)
  assert.equal(outdated.body.code, 'MEMORY_STALE')

  const deletedLine = await callRoute(route.routes, 'POST', '/memory/file/line-delete', {
    body: { root: 'project:ws1', file: 'price-rule.md', line: 1, expectedRevision: revision },
  })
  assert.equal(deletedLine.status, 200)
  assert.equal(deletedLine.body.ok, true, JSON.stringify(deletedLine.body))
  assert.equal(deletedLine.body.entry.body, '第一行\n第三行')

  const discarded = await callRoute(route.routes, 'POST', '/memory/file/discard', {
    body: { root: 'project:ws1', file: 'price-rule.md' },
  })
  assert.equal(discarded.body.ok, true)
  assert.equal(discarded.body.status, 'invalid')
  const readDiscarded = await callRoute(route.routes, 'GET', '/memory/file?root=project%3Aws1&file=price-rule.md')
  assert.equal(readDiscarded.body.meta.status, 'invalid')

  const restoredStatus = await callRoute(route.routes, 'POST', '/memory/file/restore', {
    body: { root: 'project:ws1', file: 'price-rule.md' },
  })
  assert.equal(restoredStatus.body.ok, true)
  assert.equal(restoredStatus.body.status, 'active')

  const deleted = await callRoute(route.routes, 'POST', '/memory/file/delete', {
    body: { root: 'project:ws1', file: 'price-rule.md' },
  })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.body.ok, true, JSON.stringify(deleted.body))
  assert.ok(deleted.body.batch)
  const batch = deleted.body.batch

  const trash = await callRoute(route.routes, 'GET', '/memory/trash?root=project%3Aws1')
  assert.equal(trash.body.ok, true)
  assert.ok(trash.body.batches.some((item) => item.batch === batch && item.files.some((f) => f.file === 'price-rule.md')))

  const restoreTrash = await callRoute(route.routes, 'POST', '/memory/trash/restore', {
    body: { root: 'project:ws1', batch, file: 'price-rule.md' },
  })
  assert.equal(restoreTrash.body.ok, true, JSON.stringify(restoreTrash.body))
  assert.equal(restoreTrash.body.entry.meta.name, 'price-rule')

  const deletedAgain = await callRoute(route.routes, 'POST', '/memory/file/delete', {
    body: { root: 'project:ws1', file: 'price-rule.md' },
  })
  assert.equal(deletedAgain.body.ok, true)
  const emptied = await callRoute(route.routes, 'POST', '/memory/trash/empty', {
    body: { root: 'project:ws1', batch: deletedAgain.body.batch },
  })
  assert.equal(emptied.body.ok, true)
  const trashAfter = await callRoute(route.routes, 'GET', '/memory/trash?root=project%3Aws1')
  assert.deepEqual(trashAfter.body.batches, [])
})

test('routes: graph merges scopes for project roots, audit works, maintenance plan/apply', async (t) => {
  const env = await makeEnv(t)
  const route = makeRouteCtx()
  installMemoryRoutes({ ctx: route.ctx, service: env.service, logger: env.logger })
  const projectAdded = await seedForRoutes(env)
  const userAdded = await env.call(addArgs({
    file: 'user-note.md', title: '用户', description: '用户记忆', scope: 'user',
    tags: ['workbook'], body: '用户记忆正文。',
  }))
  assert.equal(userAdded.ok, true)

  const projectGraph = await callRoute(route.routes, 'GET', '/memory/graph?root=project%3Aws1')
  assert.equal(projectGraph.body.ok, true)
  const projectNodeIds = projectGraph.body.graph.nodes.map((node) => node.id).sort()
  assert.ok(projectNodeIds.includes('project:price-rule.md'))
  assert.ok(projectNodeIds.includes('user:user-note.md'))
  assert.ok(projectNodeIds.includes('tag:workbook'), 'shared tag becomes a hub across both scopes')

  const userGraph = await callRoute(route.routes, 'GET', '/memory/graph?root=user')
  assert.equal(userGraph.body.ok, true)
  assert.ok(userGraph.body.graph.nodes.filter((node) => node.kind === 'memory').every((node) => node.scope === 'user'))
  assert.equal(userGraph.body.graph.nodes.some((node) => node.kind === 'tag'), false, 'a tag used by one memory is not a hub')

  const audit = await callRoute(route.routes, 'GET', '/memory/audit?root=project%3Aws1')
  assert.equal(audit.body.ok, true)
  assert.ok(Array.isArray(audit.body.issues))
  assert.ok(audit.body.counts)

  // No llm service wired: the plan still returns the audit and a modelError.
  const plan = await callRoute(route.routes, 'POST', '/memory/maintenance/plan', {
    body: { root: 'project:ws1' },
  })
  assert.equal(plan.status, 200)
  assert.equal(plan.body.ok, true, JSON.stringify(plan.body))
  assert.ok(plan.body.planId)
  assert.equal(plan.body.proposals.length, 0)
  assert.match(plan.body.modelError, /llm service/u)
  assert.equal(plan.body.emptyReason, 'model-error')
  assert.equal(plan.body.reviewed.memories, 2)
  assert.equal(typeof plan.body.reviewed.auditIssues, 'number')
  assert.ok(plan.body.audit)

  // Apply a hand-built plan (the plan endpoint itself calls the model).
  const read = await env.context.projectStore.readFile('price-rule.md')
  const planId = 'test-plan'
  env.service.plans.set(planId, {
    planId,
    root: 'project:ws1',
    proposals: [{
      id: 'p1',
      kind: 'update',
      scope: 'project',
      targets: [{ file: 'price-rule.md', scope: 'project', revision: read.revision }],
      rationale: 'test',
      changes: { description: '整理后的描述' },
    }],
    createdAt: Date.now(),
  })
  const applied = await callRoute(route.routes, 'POST', '/memory/maintenance/apply', {
    body: { root: 'project:ws1', planId, proposalIds: ['p1'] },
  })
  assert.equal(applied.status, 200)
  assert.equal(applied.body.ok, true, JSON.stringify(applied.body))
  assert.equal(applied.body.applied.length, 1)
  assert.equal(applied.body.applied[0].id, 'p1')
  assert.equal(applied.body.skipped.length, 0)
  assert.equal(applied.body.errors.length, 0)
  assert.ok(applied.body.backups.length >= 1)
  const reread = await env.call({ action: 'read', file: 'price-rule.md', scope: 'project' })
  assert.equal(reread.description, '整理后的描述')
  const backupEntries = await readdir(join(env.context.rootDir, '.backup'))
  assert.ok(backupEntries.length >= 1)
  const userBackupEntries = await readdir(join(env.registry.userRootDir, '.backup'))
  assert.ok(userBackupEntries.length >= 1)

  const stale = await callRoute(route.routes, 'POST', '/memory/maintenance/apply', {
    body: { root: 'project:ws1', planId, proposalIds: ['p1'] },
  })
  assert.equal(stale.body.ok, true, JSON.stringify(stale.body))
  assert.equal(stale.body.applied.length, 0)
  assert.equal(stale.body.skipped.length, 1)
  assert.equal(stale.body.skipped[0].reason, 'stale')

  const unknownPlan = await callRoute(route.routes, 'POST', '/memory/maintenance/apply', {
    body: { root: 'project:ws1', planId: 'missing-plan' },
  })
  assert.equal(unknownPlan.body.ok, false)
  assert.equal(unknownPlan.body.code, 'MEMORY_PLAN_NOT_FOUND')
})

test('service: maintenance plan uses the configured route and reasoning effort', async (t) => {
  const env = await makeEnv(t, {
    maintenanceProvider: 'provider-a',
    maintenanceModel: 'maintenance-model',
    maintenanceReasoningEffort: 'high',
  })
  await seedForRoutes(env)
  const calls = []
  env.service.setLlm({
    llm: {
      async *stream(options) {
        calls.push(options)
        yield { type: 'text-delta', text: '{"proposals":[]}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
      async resolveModelInfo(provider, model) {
        return { id: model, name: model, reasoning: { efforts: [{ id: 'high', name: 'High' }] } }
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'provider-a', model: 'default-model' }),
    },
  })
  const result = await env.service.planMaintenance('project:ws1')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.modelError, undefined)
  assert.deepEqual(result.proposals, [])
  assert.equal(result.emptyReason, 'model-empty')
  assert.equal(result.reviewed.memories, 1)
  assert.equal(typeof result.reviewed.auditIssues, 'number')
  assert.deepEqual(result.model, {
    provider: 'provider-a',
    model: 'maintenance-model',
    reasoningEffort: 'high',
    source: 'deployment',
    attempts: 1,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'provider-a')
  assert.equal(calls[0].model, 'maintenance-model')
  assert.equal(calls[0].reasoningEffort, 'high')
  assert.equal(typeof calls[0].system, 'string')
  assert.ok(calls[0].system.length > 0)
  assert.equal(calls[0].messages[0].role, 'user')

  env.service.setLlm({
    llm: {
      async *stream() {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'provider failed' } } }
      },
      async resolveModelInfo(provider, model) {
        return { id: model, name: model, reasoning: { efforts: [{ id: 'high', name: 'High' }] } }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'provider-a', model: 'default-model' }) },
  })
  const failed = await env.service.planMaintenance('project:ws1')
  assert.equal(failed.ok, true)
  assert.deepEqual(failed.proposals, [])
  assert.match(failed.modelError, /PI_AI_ERROR/u)
  assert.equal(failed.emptyReason, 'model-error')
  assert.equal(failed.model.provider, 'provider-a')
})

test('service: maintenance retries once with the validation error and keeps the repaired proposal', async (t) => {
  const env = await makeEnv(t, { maintenanceProvider: 'provider-a', maintenanceModel: 'model-a' })
  await seedForRoutes(env)
  const target = [{ file: 'price-rule.md', scope: 'project' }]
  const invalid = JSON.stringify({
    proposals: [{ kind: 'update', scope: 'project', targets: target, rationale: 'improve', changes: {} }],
  })
  const valid = JSON.stringify({
    proposals: [{
      kind: 'update',
      scope: 'project',
      targets: target,
      rationale: 'improve',
      changes: { description: '整理后的描述' },
    }],
  })
  const llm = sequenceModelLlm([invalid, valid])
  env.service.setLlm({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'provider-a', model: 'default-model' }) },
  })

  const plan = await env.service.planMaintenance('project:ws1')
  assert.equal(plan.ok, true, JSON.stringify(plan))
  assert.equal(plan.proposals.length, 1)
  assert.equal(plan.proposals[0].changes.description, '整理后的描述')
  assert.equal(plan.modelError, undefined)
  assert.equal(plan.emptyReason, undefined)
  assert.equal(plan.model.attempts, 2)
  assert.equal(llm.calls.length, 2)
  assert.equal(llm.calls[1].system, llm.calls[0].system)
  const repairPrompt = llm.calls[1].messages[0].content[0].text
  assert.ok(repairPrompt.includes(invalid), 'the repair call carries the invalid response')
  assert.ok(repairPrompt.includes('requires at least one of title, description, tags, body'))
  assert.ok(repairPrompt.includes('price-rule.md'), 'the repair call keeps the original memory context')
})

test('service: maintenance reports the second validation error when the repair also fails', async (t) => {
  const env = await makeEnv(t, { maintenanceProvider: 'provider-a', maintenanceModel: 'model-a' })
  await seedForRoutes(env)
  const invalid = JSON.stringify({
    proposals: [{
      kind: 'update',
      scope: 'project',
      targets: [{ file: 'price-rule.md', scope: 'project' }],
      rationale: 'improve',
      changes: {},
    }],
  })
  const llm = sequenceModelLlm([invalid, invalid])
  env.service.setLlm({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'provider-a', model: 'default-model' }) },
  })

  const plan = await env.service.planMaintenance('project:ws1')
  assert.equal(plan.ok, true, JSON.stringify(plan))
  assert.deepEqual(plan.proposals, [])
  assert.match(plan.modelError, /requires at least one of title, description, tags, body/u)
  assert.equal(plan.emptyReason, 'model-error')
  assert.equal(plan.model.attempts, 2)
  assert.equal(llm.calls.length, 2)
})

test('service: maintenance keeps usable proposals without an extra model call', async (t) => {
  const env = await makeEnv(t, { maintenanceProvider: 'provider-a', maintenanceModel: 'model-a' })
  await seedForRoutes(env)
  const response = JSON.stringify({
    proposals: [
      {
        kind: 'update',
        scope: 'project',
        targets: [{ file: 'price-rule.md', scope: 'project' }],
        rationale: 'invalid update',
        changes: {},
      },
      {
        kind: 'update',
        scope: 'project',
        targets: [{ file: 'price-rule.md', scope: 'project' }],
        rationale: 'valid update',
        changes: { description: '整理后的描述' },
      },
    ],
  })
  const llm = sequenceModelLlm([response])
  env.service.setLlm({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'provider-a', model: 'default-model' }) },
  })

  const plan = await env.service.planMaintenance('project:ws1')
  assert.equal(plan.ok, true, JSON.stringify(plan))
  assert.equal(plan.proposals.length, 1)
  assert.equal(plan.proposals[0].rationale, 'valid update')
  assert.match(plan.modelError, /requires at least one of title, description, tags, body/u)
  assert.equal(plan.emptyReason, undefined)
  assert.equal(plan.model.attempts, 1)
  assert.equal(llm.calls.length, 1, 'a usable proposal must not trigger the repair call')
})

test('service: maintenance skips the model when there are no active memories to review', async (t) => {
  const env = await makeEnv(t)
  const llm = fakeModelLlm()
  env.service.setLlm({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'provider-a', model: 'default-model' }) },
  })

  const result = await env.service.planMaintenance('project:ws1')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual(result.proposals, [])
  assert.equal(result.emptyReason, 'no-memories')
  assert.equal(result.reviewed.memories, 0)
  assert.equal(result.model, undefined)
  assert.equal(llm.calls.length, 0, 'an empty maintenance scope must not call the model')
})

test('routes: unexpected service exception becomes 500 and is logged', async () => {
  const route = makeRouteCtx()
  const warnings = []
  const service = {
    status: () => { throw new Error('boom') },
  }
  installMemoryRoutes({
    ctx: route.ctx,
    service,
    logger: { warn: (message) => warnings.push(message) },
  })
  const response = await callRoute(route.routes, 'GET', '/memory/status')
  assert.equal(response.status, 500)
  assert.equal(response.body.ok, false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /boom/u)
})

test('index: exports inject list and apply keeps disabled mode route-only', async () => {
  const mod = await import('../index.js')
  assert.deepEqual(mod.inject, ['agents', 'systemPrompt', 'tools'])
  assert.equal(typeof mod.apply, 'function')
  const injected = []
  const ctx = {
    logger: { warn() {} },
    inject(services, callback) {
      injected.push(services)
      return { services, callback }
    },
  }
  mod.apply(ctx, { enabled: false, storageRoot: '/tmp/does-not-matter' })
  assert.equal(injected.length, 1)
  assert.deepEqual(injected[0], ['webServer', 'connection'])
})

test('index: enabled mode registers the tool, permission, routes and per-agent prompt parts', async (t) => {
  const mod = await import('../index.js')
  const base = await mkdtemp(join(tmpdir(), 'dsh-memory-index-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const workspace = join(base, 'workspace')
  await mkdir(workspace, { recursive: true })
  const workspaceRecord = { id: 'ws1', title: 'Workspace One', defaultEnvironmentId: 'env1' }
  const workspaceRegistry = {
    list: () => [workspaceRecord],
    get: (id) => (id === 'ws1' ? workspaceRecord : undefined),
    environments: { mainDirectory: (id) => (id === 'env1' ? workspace : undefined) },
    resolveByPath: async (path) => (path === workspace ? workspaceRecord : undefined),
  }
  const logger = { warnings: [], warn(message) { this.warnings.push(message) } }

  const makeScope = () => {
    const tools = []
    const guards = []
    const handlers = new Map()
    const routes = []
    const scope = {
      tools: {
        register(tool) { tools.push(tool); return () => {} },
        guard(fn) { guards.push(fn); return () => {} },
      },
      effect(fn) { return fn() },
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, [])
        handlers.get(event).push(handler)
        return () => {}
      },
      agents: { list: () => [agent] },
      webServer: { register(definition) { routes.push(definition); return () => {} } },
      llm: { async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'provider-a', model: 'model-a' }) },
    }
    return { scope, tools, guards, handlers, routes }
  }

  const sections = []
  const contexts = []
  const agentScope = {
    systemPrompt: {
      section(definition) { sections.push(definition); return () => {} },
      context(definition) { contexts.push(definition); return () => {} },
    },
  }
  const agentFiberDisposers = []
  const agent = {
    session: { id: 's1', header: { cwd: workspace } },
    id: 's1',
    ctx: {
      inject(services, callback) {
        callback(agentScope)
        return { dispose: async () => { agentFiberDisposers.push(true) } }
      },
    },
  }

  const scopes = []
  const outer = {
    logger,
    get(name) { return name === 'workspaceRegistry' ? workspaceRegistry : undefined },
    inject(services, callback) {
      const made = makeScope()
      if (!services.includes('agents')) {
        // The route and llm injections use the same callback shape.
        callback(made.scope)
      } else {
        callback(made.scope)
      }
      scopes.push({ services, ...made })
      return { dispose() {} }
    },
  }
  mod.apply(outer, { storageRoot: join(base, 'storage') })

  const agentsInjection = scopes.find((entry) => entry.services.includes('agents'))
  assert.ok(agentsInjection)
  assert.equal(agentsInjection.tools.length, 1)
  assert.equal(agentsInjection.tools[0].name, 'memory')
  assert.equal(agentsInjection.guards.length, 1)
  assert.ok(agentsInjection.handlers.get('agent/created'))
  assert.ok(agentsInjection.handlers.get('agent/disposed'))
  assert.ok(scopes.some((entry) => entry.services.includes('webServer') && entry.routes.length === 20))
  assert.ok(scopes.some((entry) => entry.services.includes('llm')))

  const deadline = Date.now() + 2000
  while (sections.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'Memory')
  assert.equal(sections[0].order, 450)
  assert.equal(sections[0].interpolate, false)
  assert.equal(contexts.length, 1)
  assert.equal(contexts[0].name, 'MemoryIndex')
  assert.equal(contexts[0].order, 460)
  assert.equal(contexts[0].interpolate, false)
  assert.equal(contexts[0].required, true)
  const sectionText = sections[0].text()
  assert.match(sectionText, /## Memory/u)
  assert.match(sectionText, /persistent memory/u)
  const contextText = contexts[0].text()
  assert.match(contextText, /## Always on/u)

  // Disposing an agent cleans up its prompt fiber and context.
  const disposed = agentsInjection.handlers.get('agent/disposed')
  disposed[0]({ agent })
  assert.equal(agentFiberDisposers.length, 1)
})

/* ------------------------------------------------------- review fixes */

test('context: promptFlags select layers and generation blocks stale refresh write-back', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-memory-flags-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const workspace = join(base, 'workspace')
  await mkdir(workspace, { recursive: true })
  const config = normalizeConfig({ storageRoot: join(base, 'storage') })
  const workspaceRecord = { id: 'ws1', title: 'Workspace One', defaultEnvironmentId: 'env1' }
  const registry = new MemoryContextRegistry({
    config,
    env: {},
    promptFlags: { injectRules: false, injectIndex: true },
  })
  const agent = { session: { id: 's1', header: { cwd: workspace } }, id: 's1' }
  const context = await registry.contextFor(agent, { resolveByPath: async () => workspaceRecord })

  const onFileMeta = memoryMeta({ name: 'alpha', title: 'Alpha', description: 'Alpha desc' })
  await context.projectStore.writeFile('alpha.md', renderMemoryFile(onFileMeta, 'Alpha body.'))
  const rulesMeta = memoryMeta({
    name: 'always-on', title: 'Rules', description: 'Rules', type: 'procedural', layer: 'always-on', tags: ['rules'],
  })
  await context.projectStore.writeFile('always-on.md', renderMemoryFile(rulesMeta, 'Rule one.'))
  await context.projectStore.reconcileIndex()
  await registry.refreshForRoot(context.rootDir)

  let view = context.promptView(limitsFor(config))
  assert.equal(view.includes('## Always on'), false)
  assert.match(view, /## On file/u)
  assert.match(view, /alpha — Alpha desc #test/u)

  context.promptFlags = { injectRules: true, injectIndex: true }
  await context.refreshPromptView(limitsFor(config))
  view = context.promptView(limitsFor(config))
  assert.match(view, /## Always on/u)
  assert.match(view, /Rule one\./u)
  assert.match(view, /## On file/u)

  context.promptFlags = { injectRules: true, injectIndex: false }
  await context.refreshPromptView(limitsFor(config))
  view = context.promptView(limitsFor(config))
  assert.match(view, /## Always on/u)
  assert.equal(view.includes('## On file'), false)

  // invalidate clears the text and increments the generation.
  context.invalidate()
  assert.equal(context.promptCache.text, '')
  const generation = context.promptCache.generation
  assert.ok(generation > 0)

  // A refresh started before invalidate must not write its old result back.
  let release
  let first = true
  context.readPromptView = async () => {
    if (first) {
      first = false
      return await new Promise((resolve) => { release = () => resolve('stale-view') })
    }
    return 'fresh-view'
  }
  const pending = context.refreshPromptView(limitsFor(config))
  await new Promise((resolve) => setTimeout(resolve, 0))
  context.invalidate()
  release()
  const returned = await pending
  assert.equal(returned, '')
  assert.equal(context.promptCache.text, '')
  const fresh = await context.refreshPromptView(limitsFor(config))
  assert.equal(fresh, 'fresh-view')
  assert.equal(context.promptCache.text, 'fresh-view')
})

test('context: tool and service writes await refreshForRoot so the next prompt view is current', async (t) => {
  const env = await makeEnv(t)
  assert.equal(env.context.promptView(limitsFor(env.config)).includes('price-rule.md'), false)
  const added = await env.call(addArgs())
  assert.equal(added.ok, true, JSON.stringify(added))
  assert.match(env.context.promptView(limitsFor(env.config)), /price-rule — 同价同调按同一物料同价 #price-adjustment #workbook/u)
  const userAdded = await env.call(addArgs({
    file: 'user-note.md', title: '用户记忆', description: '跨工作区', scope: 'user', tags: ['user'], body: '用户正文。',
  }))
  assert.equal(userAdded.ok, true, JSON.stringify(userAdded))
  assert.match(env.context.promptView(limitsFor(env.config)), /\[user\] user-note — 跨工作区/u)
  env.context.invalidate()
  assert.equal(env.context.promptCache.text, '')
})

test('memory tool: always-on invalid add and rule line validation', async (t) => {
  const env = await makeEnv(t)
  const baseArgs = {
    action: 'add', layer: 'always-on', scope: 'project', type: 'procedural',
    title: '规则', description: '规则', tags: ['rules'],
  }
  const first = await env.call({ ...baseArgs, body: '规则一' })
  assert.equal(first.ok, true, JSON.stringify(first))

  const heading = await env.call({ ...baseArgs, body: '# 标题' })
  assert.equal(heading.ok, false)
  assert.equal(heading.code, 'MEMORY_ARGUMENT')
  const fence = await env.call({ ...baseArgs, body: '```js\nx\n```' })
  assert.equal(fence.ok, false)
  assert.equal(fence.code, 'MEMORY_ARGUMENT')

  const before = await readFile(join(env.context.rootDir, 'always-on.md'), 'utf8')
  const badUpdate = await env.call({
    action: 'update', file: 'always-on.md', scope: 'project', old_string: '规则一', new_string: '# 标题',
  })
  assert.equal(badUpdate.ok, false)
  assert.equal(badUpdate.code, 'MEMORY_ARGUMENT')
  const badFence = await env.call({
    action: 'update', file: 'always-on.md', scope: 'project', old_string: '规则一', new_string: '```',
  })
  assert.equal(badFence.ok, false)
  assert.equal(await readFile(join(env.context.rootDir, 'always-on.md'), 'utf8'), before)

  const goodUpdate = await env.call({
    action: 'update', file: 'always-on.md', scope: 'project', old_string: '规则一', new_string: '规则一改',
  })
  assert.equal(goodUpdate.ok, true, JSON.stringify(goodUpdate))

  await env.context.projectStore.setStatus('always-on.md', 'invalid')
  const invalidAdd = await env.call({ ...baseArgs, body: '规则二' })
  assert.equal(invalidAdd.ok, false)
  assert.equal(invalidAdd.code, 'MEMORY_INVALID')
  assert.match(invalidAdd.error, /restore/u)
})

test('memory tool and service: user-only audit receives project paths', async (t) => {
  const env = await makeEnv(t)
  const otherWorkspace = join(env.base, 'other-workspace')
  const added = await env.call(addArgs({
    file: 'user-path.md', scope: 'user', title: '用户路径', description: '包含项目路径', tags: ['user'],
    body: `项目路径是 ${env.workspacePath} 。`,
  }))
  assert.equal(added.ok, true, JSON.stringify(added))
  const serviceAudit = await env.service.audit('user')
  assert.equal(serviceAudit.ok, true, JSON.stringify(serviceAudit))
  assert.ok(serviceAudit.issues.some((issue) => issue.code === 'SUSPICIOUS_USER_CONTENT'), JSON.stringify(serviceAudit.issues))

  // A user memory mentioning an unrelated workspace path must not be flagged
  // just because that workspace is registered in the same DSH profile.
  const unrelated = await env.call(addArgs({
    file: 'user-other-path.md', scope: 'user', title: '其他路径', description: '包含其他项目路径', tags: ['user'],
    body: `另一个项目在 ${otherWorkspace} 。`,
  }))
  assert.equal(unrelated.ok, true, JSON.stringify(unrelated))
  const after = await env.service.audit('user')
  assert.equal(after.ok, true, JSON.stringify(after))
  assert.equal(
    after.issues.some((issue) => issue.code === 'SUSPICIOUS_USER_CONTENT' && issue.file === 'user-other-path.md'),
    false,
    JSON.stringify(after.issues),
  )
})

test('memory tool: supersedes frees active count and index budget before the check', async (t) => {
  const env = await makeEnv(t, { maxActivePerScope: 1, indexLines: 1 })
  const old = await env.call(addArgs({ file: 'old.md', title: '旧', description: '旧', tags: ['a'], body: '旧。' }))
  assert.equal(old.ok, true, JSON.stringify(old))
  const replacement = await env.call(addArgs({
    file: 'new.md', title: '新', description: '新', tags: ['b'], body: '新。', supersedes: 'old',
  }))
  assert.equal(replacement.ok, true, JSON.stringify(replacement))
  assert.equal(replacement.superseded.file, 'old.md')
  const oldRead = await env.call({ action: 'read', file: 'old.md', scope: 'project' })
  assert.equal((await env.context.projectStore.readFile('old.md')).meta.status, 'invalid')
  const index = await readFile(join(env.context.rootDir, 'MEMORY.md'), 'utf8')
  assert.match(index, /new\.md/u)
  assert.equal(index.includes('old.md'), false)
})

test('memory tool: supersedes failure rolls back the new file and reconciles', async (t) => {
  const env = await makeEnv(t)
  const old = await env.call(addArgs({ file: 'old.md', title: '旧', description: '旧', tags: ['a'], body: '旧。' }))
  assert.equal(old.ok, true, JSON.stringify(old))
  const originalSetStatus = env.context.projectStore.setStatus
  env.context.projectStore.setStatus = async () => {
    throw Object.assign(new Error('simulated setStatus failure'), { code: 'MEMORY_IO' })
  }
  let failed
  try {
    failed = await env.call(addArgs({
      file: 'new.md', title: '新', description: '新', tags: ['b'], body: '新。', supersedes: 'old',
    }))
  } finally {
    env.context.projectStore.setStatus = originalSetStatus
  }
  assert.equal(failed.ok, false)
  assert.equal(failed.rolledBack, true)
  assert.equal(failed.code, 'MEMORY_IO')
  assert.match(failed.error, /moved to trash/u)
  await assert.rejects(readFile(join(env.context.rootDir, 'new.md'), 'utf8'))
  const index = await readFile(join(env.context.rootDir, 'MEMORY.md'), 'utf8')
  assert.equal(index.includes('new.md'), false)
  assert.match(index, /old\.md/u)
  const oldRead = await env.call({ action: 'read', file: 'old.md', scope: 'project' })
  assert.equal((await env.context.projectStore.readFile('old.md')).meta.status, 'active')
})

test('memory tool: supersedes rollback failure is reported, not hidden', async (t) => {
  const env = await makeEnv(t)
  const old = await env.call(addArgs({ file: 'old.md', title: '旧', description: '旧', tags: ['a'], body: '旧。' }))
  assert.equal(old.ok, true, JSON.stringify(old))
  env.context.projectStore.setStatus = async () => { throw new Error('setStatus broke') }
  env.context.projectStore.deleteToTrash = async () => { throw new Error('trash broke') }
  const failed = await env.call(addArgs({
    file: 'new.md', title: '新', description: '新', tags: ['b'], body: '新。', supersedes: 'old',
  }))
  assert.equal(failed.ok, false)
  assert.equal(failed.rolledBack, false)
  assert.match(failed.rollbackError, /trash broke/u)
  assert.match(failed.error, /could not be rolled back/u)
  // The unrolled-back new file is on disk and was reconciled into the index.
  assert.match(await readFile(join(env.context.rootDir, 'new.md'), 'utf8'), /新/u)
  assert.match(await readFile(join(env.context.rootDir, 'MEMORY.md'), 'utf8'), /new\.md/u)
})

test('service: maintenance apply surfaces rollback state and rollback errors', async (t) => {
  const env = await makeEnv(t)
  const keep = await env.call(addArgs({ file: 'keep.md', title: '保留', description: '保留', tags: ['a'], body: '保留正文。' }))
  assert.equal(keep.ok, true, JSON.stringify(keep))
  await writeFile(join(env.context.rootDir, 'rest.md'), 'not frontmatter at all\n')
  const restEntry = await env.context.projectStore.readFile('rest.md')
  const planId = 'rollback-plan'
  env.service.plans.set(planId, {
    planId,
    root: 'project:ws1',
    createdAt: Date.now(),
    proposals: [{
      id: 'p1',
      kind: 'merge',
      scope: 'project',
      targets: [
        { file: 'keep.md', scope: 'project', revision: keep.revision },
        { file: 'rest.md', scope: 'project', revision: restEntry.revision },
      ],
      rationale: 'merge',
      changes: { description: '合并后' },
    }],
  })
  const originalWrite = MemoryStore.prototype.writeFile
  MemoryStore.prototype.writeFile = async function writeFileOverride(file, content, options) {
    if (file === 'keep.md') throw new Error('rollback disk full')
    return originalWrite.call(this, file, content, options)
  }
  let result
  try {
    result = await env.service.applyMaintenance('project:ws1', planId, ['p1'])
  } finally {
    MemoryStore.prototype.writeFile = originalWrite
  }
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.applied.length, 0)
  assert.equal(result.errors.length, 1)
  const error = result.errors[0]
  assert.equal(error.id, 'p1')
  assert.equal(error.rolledBack, false)
  assert.match(error.rollbackError, /rollback disk full/u)
  assert.match(error.error, /rollback failed/u)
  assert.deepEqual(error.remaining, ['project:keep.md'])
})

test('service: applyMaintenance requires explicit proposalIds; emptyTrash returns refreshed trash', async (t) => {
  const env = await makeEnv(t)
  await seedForRoutes(env)
  const read = await env.call({ action: 'read', file: 'price-rule.md', scope: 'project' })
  env.service.plans.set('plan-x', {
    planId: 'plan-x',
    root: 'project:ws1',
    createdAt: Date.now(),
    proposals: [{
      id: 'p1', kind: 'update', scope: 'project',
      targets: [{ file: 'price-rule.md', scope: 'project', revision: read.revision }],
      rationale: 'x', changes: { description: '新描述' },
    }],
  })
  const missing = await env.service.applyMaintenance('project:ws1', 'plan-x')
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'MEMORY_ARGUMENT')
  const notArray = await env.service.applyMaintenance('project:ws1', 'plan-x', 'p1')
  assert.equal(notArray.ok, false)
  assert.equal(notArray.code, 'MEMORY_ARGUMENT')
  const empty = await env.service.applyMaintenance('project:ws1', 'plan-x', [])
  assert.equal(empty.ok, true, JSON.stringify(empty))
  assert.deepEqual(empty.applied, [])
  assert.deepEqual(empty.skipped, [])
  assert.deepEqual(empty.errors, [])
  assert.deepEqual(empty.backups, [])

  const second = await env.call(addArgs({ file: 'second.md', title: '二', description: '二', tags: ['x'], body: '二。' }))
  assert.equal(second.ok, true)
  const del1 = await env.service.deleteFile('project:ws1', 'price-rule.md')
  const del2 = await env.service.deleteFile('project:ws1', 'second.md')
  assert.equal(del1.ok, true, JSON.stringify(del1))
  assert.equal(del2.ok, true, JSON.stringify(del2))
  const extraBatch = '20000101-000000'
  await mkdir(join(env.context.rootDir, '.trash', extraBatch), { recursive: true })
  await writeFile(join(env.context.rootDir, '.trash', extraBatch, 'old.md'), 'old')
  const emptied = await env.service.emptyTrash('project:ws1', del1.batch)
  assert.equal(emptied.ok, true, JSON.stringify(emptied))
  assert.ok(Array.isArray(emptied.trash))
  assert.equal(emptied.trash.some((batch) => batch.batch === del1.batch), false)
  assert.ok(emptied.trash.some((batch) => batch.batch === extraBatch))
})

test('service: listFiles reports per-root index and mergedIndex', async (t) => {
  const env = await makeEnv(t)
  const project = await env.call(addArgs())
  assert.equal(project.ok, true, JSON.stringify(project))
  const user = await env.call(addArgs({
    file: 'user-note.md', title: '用户', description: '用户', scope: 'user', tags: ['user'], body: '用户正文。',
  }))
  assert.equal(user.ok, true, JSON.stringify(user))
  const projectFiles = await env.service.listFiles('project:ws1')
  assert.equal(projectFiles.ok, true, JSON.stringify(projectFiles))
  assert.equal(projectFiles.usage.index.lines, 1)
  assert.equal(projectFiles.usage.mergedIndex.lines, 2)
  const userFiles = await env.service.listFiles('user')
  assert.equal(userFiles.ok, true)
  assert.equal(userFiles.usage.index.lines, 1)
  assert.equal(userFiles.usage.mergedIndex.lines, 1)
  assert.equal(userFiles.usage.mergedIndex.chars, userFiles.usage.index.chars)
  assert.equal(
    projectFiles.usage.mergedIndex.chars,
    projectFiles.usage.index.chars + userFiles.usage.index.chars,
  )
})

test('permission: apply_patch targets, case-insensitive MEMORY.md guard and symlink containment', async (t) => {
  const env = await makeEnv(t)
  const fake = fakePermissionCtx()
  installMemoryWritePermission({ ctx: fake.ctx, registry: env.registry, config: env.config, logger: env.logger })
  const pre = fake.listeners.get('tools/pre-execute')[0]
  const post = fake.listeners.get('tools/post-execute')[0]
  const guard = fake.guards[0]
  const next = async () => ({ kind: 'ask' })
  const patchExec = (input) => ({ name: 'apply_patch', arguments: { input }, agent: env.agent, signal: new AbortController().signal })
  const writeExec = (file) => ({ name: 'write', arguments: { file_path: file }, agent: env.agent, signal: new AbortController().signal })
  const relTo = (file) => relative(env.workspacePath, file)
  const patchAdd = (paths) => ['*** Begin Patch', ...paths.flatMap((p) => [`*** Add File: ${p}`, '+body']), '*** End Patch'].join('\n')

  const p1 = relTo(join(env.context.rootDir, 'patched-one.md'))
  const p2 = relTo(join(env.context.rootDir, 'patched-two.md'))
  assert.deepEqual(await pre(patchExec(patchAdd([p1, p2])), next), { kind: 'allow' })
  const outside = relTo(join(env.workspacePath, 'outside.md'))
  assert.deepEqual(await pre(patchExec(patchAdd([p1, outside])), next), { kind: 'ask' })

  const indexPatch = patchAdd([relTo(join(env.context.rootDir, 'MEMORY.md'))])
  assert.deepEqual(await pre(patchExec(indexPatch), next), { kind: 'ask' })
  assert.match(guard(patchExec(indexPatch)), /MEMORY\.md/u)
  assert.match(guard(patchExec(patchAdd([relTo(join(env.context.rootDir, 'memory.md'))]))), /MEMORY\.md/u)
  assert.match(guard(patchExec(patchAdd([relTo(join(env.context.rootDir, 'Memory.MD'))]))), /MEMORY\.md/u)
  const movePatch = [
    '*** Begin Patch',
    `*** Update File: ${relTo(join(env.context.rootDir, 'move-src.md'))}`,
    `*** Move to: ${relTo(join(env.context.rootDir, 'MEMORY.md'))}`,
    '@@',
    '-old',
    '+new',
    '*** End Patch',
  ].join('\n')
  assert.match(guard(patchExec(movePatch)), /MEMORY\.md/u)
  assert.deepEqual(await pre(patchExec(movePatch), next), { kind: 'ask' })
  assert.match(guard(writeExec(join(env.context.rootDir, 'memory.md'))), /MEMORY\.md/u)
  assert.match(guard(writeExec(join(env.context.rootDir, 'MEMORY.MD'))), /MEMORY\.md/u)

  const outsideFile = join(env.base, 'outside.md')
  await writeFile(outsideFile, 'outside')
  await symlink(outsideFile, join(env.context.rootDir, 'escape.md'))
  assert.deepEqual(await pre(writeExec(join(env.context.rootDir, 'escape.md')), next), { kind: 'ask' })
  await symlink(join(env.context.rootDir, 'MEMORY.md'), join(env.context.rootDir, 'alias.md'))
  assert.match(guard(writeExec(join(env.context.rootDir, 'alias.md'))), /MEMORY\.md/u)
  assert.deepEqual(await pre(writeExec(join(env.context.rootDir, 'alias.md')), next), { kind: 'ask' })

  const meta1 = memoryMeta({ name: 'patched-one', title: '补丁一', description: '补丁一' })
  const meta2 = memoryMeta({ name: 'patched-two', title: '补丁二', description: '补丁二' })
  await writeFile(join(env.context.rootDir, 'patched-one.md'), renderMemoryFile(meta1, '一'))
  await writeFile(join(env.context.rootDir, 'patched-two.md'), renderMemoryFile(meta2, '二'))
  const updatePatch = [
    '*** Begin Patch',
    `*** Update File: ${p1}`,
    '@@',
    '-一',
    '+一改',
    `*** Update File: ${p2}`,
    '@@',
    '-二',
    '+二改',
    '*** End Patch',
  ].join('\n')
  const decision = await post(patchExec(updatePatch), { isError: false, content: [] }, async () => ({ kind: 'accept' }))
  assert.equal(decision.kind, 'accept')
  const index = await readFile(join(env.context.rootDir, 'MEMORY.md'), 'utf8')
  assert.match(index, /patched-one\.md/u)
  assert.match(index, /patched-two\.md/u)
  const view = env.context.promptView(limitsFor(env.config))
  assert.match(view, /补丁一/u)
  assert.match(view, /补丁二/u)
})

test('index: cleanup deactivates prompt installation and drains in-flight context setup', async (t) => {
  const mod = await import('../index.js')
  const base = await mkdtemp(join(tmpdir(), 'dsh-memory-unload-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const workspace = join(base, 'workspace')
  await mkdir(workspace, { recursive: true })
  const storage = join(base, 'storage')
  let release
  let pendingOnce = true
  const workspaceRegistry = {
    list: () => [],
    get: () => undefined,
    resolveByPath: (path) => {
      if (pendingOnce) {
        pendingOnce = false
        return new Promise((resolve) => { release = () => resolve({ id: 'ws1', path, title: 'W' }) })
      }
      return Promise.resolve({ id: 'ws1', path, title: 'W' })
    },
  }
  const logger = { warnings: [], warn(message) { this.warnings.push(message) } }
  const sections = []
  const agentScope = {
    systemPrompt: {
      section(definition) { sections.push(definition); return () => {} },
      context() { return () => {} },
    },
  }
  const agent = {
    session: { id: 's-late', header: { cwd: workspace } },
    id: 's-late',
    ctx: {
      inject(services, callback) { callback(agentScope); return { dispose: async () => {} } },
    },
  }
  const disposers = []
  const handlers = new Map()
  const makeScope = () => ({
    tools: { register() { return () => {} }, guard() { return () => {} } },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(handler)
      return () => {}
    },
    agents: { list: () => [] },
    webServer: { register() { return () => {} } },
    llm: { async *stream() {} },
    agentDefaultModel: { currentSelection: () => undefined },
  })
  const outer = {
    logger,
    get: () => workspaceRegistry,
    inject(services, callback) { callback(makeScope()); return { dispose() {} } },
  }
  mod.apply(outer, { storageRoot: storage })
  const created = handlers.get('agent/created')[0]
  const task = created({ agent })
  await new Promise((resolve) => setTimeout(resolve, 10))
  const cleanup = disposers[disposers.length - 1]
  const cleanupPromise = cleanup()
  release()
  await Promise.allSettled([task, cleanupPromise])
  assert.equal(sections.length, 0)

  await created({
    agent: { ...agent, session: { id: 's-after', header: { cwd: workspace } }, id: 's-after' },
  })
  assert.equal(sections.length, 0)
})

/* ------------------------------------------------- working directory fixes */

function fakeWorkingDirectory({ ensure, get } = {}) {
  const calls = []
  return {
    calls,
    async ensure(agent, signal) {
      calls.push({ agent, signal })
      return typeof ensure === 'function' ? ensure(agent, signal) : ensure
    },
    get(session) {
      return typeof get === 'function' ? get(session) : get
    },
  }
}

function writeExecFor(agent, file) {
  return { name: 'write', arguments: { file_path: file }, agent, signal: new AbortController().signal }
}

test('permission: workingDirectory drives relative allow and guard after a move', async (t) => {
  const env = await makeEnv(t)
  const movedDir = join(env.workspacePath, 'sub', 'moved')
  await mkdir(movedDir, { recursive: true })
  const wd = fakeWorkingDirectory({ ensure: () => movedDir, get: () => movedDir })
  const fake = fakePermissionCtx()
  installMemoryWritePermission({
    ctx: fake.ctx,
    registry: env.registry,
    config: env.config,
    logger: env.logger,
    getWorkingDirectory: () => wd,
  })
  const pre = fake.listeners.get('tools/pre-execute')[0]
  const guard = fake.guards[0]
  const next = async () => ({ kind: 'ask' })

  const relMovedAllow = relative(movedDir, join(env.context.rootDir, 'moved-allow.md'))
  const relHeaderAllow = relative(env.workspacePath, join(env.context.rootDir, 'header-only.md'))
  const execAllow = writeExecFor(env.agent, relMovedAllow)
  assert.deepEqual(await pre(execAllow, next), { kind: 'allow' })
  assert.equal(wd.calls.length, 1)
  assert.equal(wd.calls[0].agent, env.agent)
  assert.equal(wd.calls[0].signal, execAllow.signal)

  // The same relative path only resolves inside the root from header.cwd, so
  // it must not be widened once the working directory moved.
  assert.deepEqual(await pre(writeExecFor(env.agent, relHeaderAllow), next), { kind: 'ask' })

  const relMovedIndex = relative(movedDir, join(env.context.rootDir, 'MEMORY.md'))
  const relHeaderIndex = relative(env.workspacePath, join(env.context.rootDir, 'MEMORY.md'))
  assert.match(guard(writeExecFor(env.agent, relMovedIndex)), /MEMORY\.md/u)
  assert.equal(guard(writeExecFor(env.agent, relHeaderIndex)), undefined)

  // A service exposing only ensure still guards the same execution through the
  // cwd cached by pre-execute.
  const ensureOnly = fakeWorkingDirectory({ ensure: () => movedDir })
  delete ensureOnly.get
  const fake2 = fakePermissionCtx()
  installMemoryWritePermission({
    ctx: fake2.ctx,
    registry: env.registry,
    config: env.config,
    logger: env.logger,
    workingDirectory: ensureOnly,
  })
  const pre2 = fake2.listeners.get('tools/pre-execute')[0]
  const guard2 = fake2.guards[0]
  const sameExec = writeExecFor(env.agent, relMovedIndex)
  assert.deepEqual(await pre2(sameExec, next), { kind: 'ask' })
  assert.match(guard2(sameExec), /MEMORY\.md/u)
})

test('permission: missing, failing, or empty workingDirectory falls back to header.cwd', async (t) => {
  const env = await makeEnv(t)
  const next = async () => ({ kind: 'ask' })
  const relAllow = relative(env.workspacePath, join(env.context.rootDir, 'fallback-allow.md'))
  const relIndex = relative(env.workspacePath, join(env.context.rootDir, 'MEMORY.md'))

  const cases = [
    { name: 'missing service', options: {} },
    { name: 'ensure throws', options: { workingDirectory: fakeWorkingDirectory({ ensure: () => { throw new Error('gone') } }) } },
    { name: 'ensure returns empty', options: { workingDirectory: fakeWorkingDirectory({ ensure: () => '', get: () => '' }) } },
    { name: 'ensure returns undefined', options: { workingDirectory: fakeWorkingDirectory({ ensure: () => undefined }) } },
  ]
  for (const entry of cases) {
    const fake = fakePermissionCtx()
    installMemoryWritePermission({ ctx: fake.ctx, registry: env.registry, config: env.config, logger: env.logger, ...entry.options })
    const pre = fake.listeners.get('tools/pre-execute')[0]
    const guard = fake.guards[0]
    assert.deepEqual(await pre(writeExecFor(env.agent, relAllow), next), { kind: 'allow' }, entry.name)
    assert.match(guard(writeExecFor(env.agent, relIndex)), /MEMORY\.md/u, entry.name)
  }
})

test('permission: realpath depth overflow is refused by pre-execute and guard', async (t) => {
  const env = await makeEnv(t)
  const fake = fakePermissionCtx()
  installMemoryWritePermission({ ctx: fake.ctx, registry: env.registry, config: env.config, logger: env.logger })
  const pre = fake.listeners.get('tools/pre-execute')[0]
  const guard = fake.guards[0]
  const next = async () => ({ kind: 'ask' })
  const segments = Array.from({ length: 40 }, (_, index) => `deep-${index}`)

  const deepInside = join(env.context.rootDir, ...segments, 'deep.md')
  assert.deepEqual(await pre(writeExecFor(env.agent, deepInside), next), { kind: 'ask' })
  assert.match(guard(writeExecFor(env.agent, deepInside)), /too deeply/u)

  const deepOutside = join(env.workspacePath, ...segments, 'outside.md')
  assert.deepEqual(await pre(writeExecFor(env.agent, deepOutside), next), { kind: 'ask' })
  assert.equal(guard(writeExecFor(env.agent, deepOutside)), undefined)

  // A symlink chain longer than the resolution limit cannot reach MEMORY.md.
  const chainDir = join(env.context.rootDir, 'chain')
  await mkdir(chainDir)
  let previous = join(env.context.rootDir, 'MEMORY.md')
  for (let index = 0; index < 36; index += 1) {
    const link = join(chainDir, `link-${index}.md`)
    await symlink(previous, link)
    previous = link
  }
  const chainExec = writeExecFor(env.agent, previous)
  assert.deepEqual(await pre(chainExec, next), { kind: 'ask' })
  assert.match(guard(chainExec), /too deeply/u)

  // A normal direct memory file still resolves.
  assert.deepEqual(await pre(writeExecFor(env.agent, join(env.context.rootDir, 'normal.md')), next), { kind: 'allow' })
})

test('memory tool: add with supersedes rejects a missing target', async (t) => {
  const env = await makeEnv(t)
  const missing = await env.call(addArgs({ file: 'dangling.md', supersedes: 'no-such-memory' }))
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'MEMORY_NOT_FOUND')
  await assert.rejects(readFile(join(env.context.rootDir, 'dangling.md'), 'utf8'))
  assert.deepEqual(await readdir(env.context.rootDir), [])

  // A superseded memory in the user scope is found from a project-scope add.
  const oldUser = await env.call(addArgs({
    file: 'old-user.md', scope: 'user', title: '用户旧记忆', description: '用户旧记忆', tags: ['user'], body: '旧。',
  }))
  assert.equal(oldUser.ok, true, JSON.stringify(oldUser))
  const replacement = await env.call(addArgs({
    file: 'new-project.md', title: '新项目记忆', description: '替代用户旧记忆', tags: ['new'], body: '新。', supersedes: 'old-user',
  }))
  assert.equal(replacement.ok, true, JSON.stringify(replacement))
  assert.equal(replacement.superseded.scope, 'user')
  assert.equal(replacement.superseded.file, 'old-user.md')
  const readOld = await env.call({ action: 'read', file: 'old-user.md', scope: 'user' })
  assert.equal((await env.context.userStore.readFile('old-user.md')).meta.status, 'invalid')
})

test('memory tool and service: audit workspacePaths include current workingDirectory', async (t) => {
  const env = await makeEnv(t)
  const movedDir = join(env.base, 'moved-workspace')
  await mkdir(movedDir, { recursive: true })
  const wd = fakeWorkingDirectory({ ensure: () => movedDir, get: () => movedDir })
  const tool = createMemoryTool({ registry: env.registry, config: env.config, logger: env.logger, getWorkingDirectory: () => wd })
  const exec = { agent: env.agent, signal: new AbortController().signal }
  const added = await tool.execute(addArgs({
    file: 'moved-path.md',
    scope: 'user',
    title: '移动目录',
    description: '引用当前工作目录',
    tags: ['paths'],
    body: `当前工作目录是 ${movedDir} 。`,
  }), exec)
  assert.equal(added.ok, true, JSON.stringify(added))

  // A registry with a live working-directory service exposes it without any
  // write hook having run first.
  const wdRegistry = new MemoryContextRegistry({
    config: env.config,
    env: {},
    logger: env.logger,
    getWorkingDirectory: () => wd,
  })
  const context = await wdRegistry.contextFor(env.agent, env.workspaceRegistry)
  assert.equal(context.rootDir, env.context.rootDir)
  assert.ok(wdRegistry.knownWorkingPaths().includes(movedDir))
  assert.ok(wdRegistry.knownWorkingPaths().includes(env.workspacePath))

  // A session without a header cwd takes its directory from the live service.
  const headerless = await wdRegistry.contextFor({ session: { id: 's-headerless', header: {} }, id: 's-headerless' }, env.workspaceRegistry)
  assert.equal(headerless.cwd, movedDir)
})

test('index: passes ctx.get("workingDirectory") to the write permission hook', async (t) => {
  const mod = await import('../index.js')
  const base = await mkdtemp(join(tmpdir(), 'dsh-memory-index-wd-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const workspace = join(base, 'workspace')
  const moved = join(base, 'moved')
  await mkdir(workspace, { recursive: true })
  await mkdir(moved, { recursive: true })
  const storage = join(base, 'storage')
  const workspaceRecord = { id: 'ws1', title: 'Workspace One', defaultEnvironmentId: 'env1' }
  const workspaceRegistry = {
    list: () => [workspaceRecord],
    get: () => workspaceRecord,
    environments: { mainDirectory: (id) => (id === 'env1' ? workspace : undefined) },
    resolveByPath: async (path) => (path === workspace ? workspaceRecord : undefined),
  }
  const ensureCalls = []
  const wd = {
    async ensure(agent, signal) {
      ensureCalls.push({ agent, signal })
      return moved
    },
    get: () => moved,
  }
  const logger = { warn() {} }
  const agentScope = {
    systemPrompt: {
      section() { return () => {} },
      context() { return () => {} },
    },
  }
  const agent = {
    session: { id: 's1', header: { cwd: workspace } },
    id: 's1',
    ctx: {
      inject(services, callback) { callback(agentScope); return { dispose: async () => {} } },
    },
  }
  let preHandler
  const guards = []
  const scope = {
    tools: {
      register() { return () => {} },
      guard(fn) { guards.push(fn); return () => {} },
    },
    effect(fn) { return fn() },
    on(event, handler) {
      if (event === 'tools/pre-execute') preHandler = handler
      return () => {}
    },
    agents: { list: () => [agent] },
    webServer: { register() { return () => {} } },
    llm: { async *stream() {} },
    agentDefaultModel: { currentSelection: () => undefined },
  }
  const outer = {
    logger,
    get(name) {
      if (name === 'workingDirectory') return wd
      if (name === 'workspaceRegistry') return workspaceRegistry
      return undefined
    },
    inject(services, callback) { callback(scope); return { dispose() {} } },
  }
  mod.apply(outer, { storageRoot: storage })
  assert.equal(typeof preHandler, 'function')

  const next = async () => ({ kind: 'ask' })
  const userRoot = join(storage, 'user', 'memory')
  const exec = writeExecFor(agent, relative(moved, join(userRoot, 'from-index.md')))
  let decision
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    decision = await preHandler(exec, next)
    if (decision?.kind === 'allow') break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.deepEqual(decision, { kind: 'allow' })
  assert.ok(ensureCalls.length >= 1)
  assert.equal(ensureCalls[0].agent, agent)
  assert.match(guards[0](writeExecFor(agent, relative(moved, join(userRoot, 'MEMORY.md')))), /MEMORY\.md/u)
})

/* ------------------------------------------------------------- model settings */

test('model settings: precedence, validation, clear and discovery', async (t) => {
  const env = await makeEnv(t, { maintenanceProvider: 'provider-a', maintenanceModel: 'model-a' })
  const llm = fakeModelLlm()
  env.service.setLlm({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'provider-a', model: 'default-model' }) },
  })

  const initial = await env.service.maintenanceModel()
  assert.equal(initial.ok, true, JSON.stringify(initial))
  assert.equal(initial.preference, null)
  assert.equal(initial.effective.source, 'deployment')
  assert.equal(initial.effective.provider, 'provider-a')
  assert.equal(initial.effective.model, 'model-a')
  assert.equal(Object.hasOwn(initial.effective, 'reasoningEffort'), false)

  const saved = await env.service.setMaintenanceModel({
    mode: 'route', provider: 'provider-b', model: 'model-b', reasoningEffort: 'high',
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.equal(saved.effective.source, 'preference')
  assert.equal(saved.effective.reasoningEffort, 'high')
  const prefPath = join(env.storageRoot, 'preferences.json')
  const pref = JSON.parse(await readFile(prefPath, 'utf8'))
  assert.deepEqual(pref, {
    version: 1,
    maintenanceModel: { mode: 'route', provider: 'provider-b', model: 'model-b', reasoningEffort: 'high' },
  })

  const defaulted = await env.service.setMaintenanceModel({ mode: 'default' })
  assert.equal(defaulted.effective.source, 'preference-default')
  assert.equal(defaulted.effective.model, 'default-model')
  assert.equal(defaulted.deployment.model, 'model-a')

  const cleared = await env.service.clearMaintenanceModel()
  assert.equal(cleared.preference, null)
  assert.equal(cleared.effective.source, 'deployment')
  await assert.rejects(() => readFile(prefPath, 'utf8'), err => err.code === 'ENOENT')

  const half = await env.service.setMaintenanceModel({ mode: 'route', provider: 'provider-a' })
  assert.equal(half.ok, false)
  assert.equal(half.code, 'MEMORY_MODEL_ROUTE_INVALID')
  const badEffort = await env.service.setMaintenanceModel({
    mode: 'route', provider: 'provider-a', model: 'model-a', reasoningEffort: 'max',
  })
  assert.equal(badEffort.ok, false)
  assert.equal(badEffort.code, 'MEMORY_MODEL_ROUTE_INVALID')
  const badModel = await env.service.setMaintenanceModel({ mode: 'route', provider: 'provider-a', model: 'nope' })
  assert.equal(badModel.code, 'MEMORY_MODEL_ROUTE_INVALID')
  const badMode = await env.service.setMaintenanceModel({ mode: 'other' })
  assert.equal(badMode.code, 'MEMORY_MODEL_ARGUMENT')

  const noEffort = await env.service.setMaintenanceModel({ mode: 'route', provider: 'provider-a', model: 'model-a' })
  assert.equal(noEffort.ok, true)
  assert.equal(Object.hasOwn(noEffort.effective, 'reasoningEffort'), false)
  await seedForRoutes(env)
  const noEffortPlan = await env.service.planMaintenance('project:ws1')
  assert.equal(noEffortPlan.ok, true, JSON.stringify(noEffortPlan))
  assert.equal(llm.calls.length, 1)
  assert.equal(Object.hasOwn(llm.calls[0], 'reasoningEffort'), false)

  const providers = await env.service.discoverModels({})
  assert.deepEqual(providers.providers.map((item) => item.id), ['provider-a', 'provider-b'])
  const models = await env.service.discoverModels({ provider: 'provider-a' })
  assert.deepEqual(models.models.map((item) => item.id), ['model-a', 'default-model'])
  assert.deepEqual(models.models[0].efforts.map((item) => item.id), ['low', 'high'])
  assert.equal(models.models[0].efforts[0].isDefault, true)
  assert.equal(models.models[0].defaultEffort, 'low')
  const info = await env.service.discoverModels({ provider: 'provider-a', model: 'model-a' })
  assert.equal(info.model.name, 'Model A')
  const unknownProvider = await env.service.discoverModels({ provider: 'missing' })
  assert.equal(unknownProvider.code, 'MEMORY_MODEL_ROUTE_INVALID')
  const modelWithoutProvider = await env.service.discoverModels({ model: 'model-a' })
  assert.equal(modelWithoutProvider.code, 'MEMORY_MODEL_ARGUMENT')
  const unknownModel = await env.service.discoverModels({ provider: 'provider-a', model: 'missing' })
  assert.equal(unknownModel.code, 'MEMORY_MODEL_ROUTE_INVALID')

  env.service.setLlm({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'provider-a', model: 'gone' }) },
  })
  const badDefault = await env.service.setMaintenanceModel({ mode: 'default' })
  assert.equal(badDefault.ok, false)
  assert.equal(badDefault.code, 'MEMORY_MODEL_ROUTE_INVALID')
})

test('model settings: invalid saved preference and legacy deployment do not fall back', async (t) => {
  const env = await makeEnv(t, { maintenanceProvider: 'provider-a', maintenanceModel: 'model-a' })
  const llm = fakeModelLlm()
  env.service.setLlm({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'provider-a', model: 'default-model' }) },
  })
  await mkdir(env.storageRoot, { recursive: true })
  const prefPath = join(env.storageRoot, 'preferences.json')
  await writeFile(prefPath, JSON.stringify({
    version: 1,
    maintenanceModel: { mode: 'route', provider: 'provider-a', model: 'gone' },
  }))

  const invalid = await env.service.maintenanceModel()
  assert.equal(invalid.ok, true)
  assert.equal(invalid.effective, null)
  assert.match(invalid.effectiveError, /not available/u)
  await seedForRoutes(env)
  const plan = await env.service.planMaintenance('project:ws1')
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.proposals, [])
  assert.match(plan.modelError, /not available/u)
  assert.equal(llm.calls.length, 0, 'an invalid preference must not fall back to another route')

  await writeFile(prefPath, '{broken')
  const corrupt = await env.service.maintenanceModel()
  assert.equal(corrupt.ok, true)
  assert.match(corrupt.preferenceError, /not valid JSON/u)
  assert.equal(corrupt.effective, null)

  await rm(prefPath, { force: true })
  env.config.maintenanceProvider = ''
  env.config.maintenanceModel = 'model-a'
  const legacy = await env.service.maintenanceModel()
  assert.equal(legacy.deployment, null)
  assert.match(legacy.deploymentError, /needs both provider and model/u)
  assert.equal(legacy.effective, null)
  assert.match(legacy.effectiveError, /needs both provider and model/u)
  assert.equal(llm.calls.length, 0)
})

test('routes: maintenance model settings and model discovery', async (t) => {
  const env = await makeEnv(t)
  const route = makeRouteCtx()
  installMemoryRoutes({ ctx: route.ctx, service: env.service, logger: env.logger })
  const llm = fakeModelLlm()
  env.service.setLlm({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'provider-a', model: 'default-model' }) },
  })

  let response = await callRoute(route.routes, 'GET', '/memory/maintenance/model')
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, true)
  assert.equal(response.body.effective.source, 'dsh-default')
  response = await callRoute(route.routes, 'GET', '/memory/models')
  assert.deepEqual(response.body.providers.map((item) => item.id), ['provider-a', 'provider-b'])
  response = await callRoute(route.routes, 'GET', '/memory/models?provider=provider-a')
  assert.deepEqual(response.body.models.map((item) => item.id), ['model-a', 'default-model'])
  response = await callRoute(route.routes, 'GET', '/memory/models?provider=provider-a&model=model-a')
  assert.equal(response.body.model.id, 'model-a')
  response = await callRoute(route.routes, 'GET', '/memory/models?provider=missing')
  assert.equal(response.body.ok, false)
  assert.equal(response.body.code, 'MEMORY_MODEL_ROUTE_INVALID')
  response = await callRoute(route.routes, 'GET', '/memory/models?model=model-a')
  assert.equal(response.body.code, 'MEMORY_MODEL_ARGUMENT')

  response = await callRoute(route.routes, 'POST', '/memory/maintenance/model', {
    body: { mode: 'route', provider: 'provider-b', model: 'model-b', reasoningEffort: 'high' },
  })
  assert.equal(response.body.ok, true, JSON.stringify(response.body))
  assert.equal(response.body.effective.source, 'preference')
  assert.equal(response.body.effective.reasoningEffort, 'high')
  response = await callRoute(route.routes, 'POST', '/memory/maintenance/model', { body: { clear: true } })
  assert.equal(response.body.preference, null)
  assert.equal(response.body.effective.source, 'dsh-default')

  response = await callRoute(route.routes, 'POST', '/memory/models', { body: {} })
  assert.equal(response.status, 405)

  env.service.clearLlm()
  response = await callRoute(route.routes, 'GET', '/memory/models')
  assert.equal(response.status, 200)
  assert.equal(response.body.ok, false)
  assert.equal(response.body.code, 'MEMORY_MODEL_UNAVAILABLE')
})

test('service: saved preference drives the next plan and stale plans are skipped', async (t) => {
  const env = await makeEnv(t, { maintenanceProvider: 'provider-a', maintenanceModel: 'model-a' })
  const added = await seedForRoutes(env)
  const llm = fakeModelLlm()
  llm.proposals = [{
    kind: 'update',
    scope: 'project',
    targets: [{ file: 'price-rule.md', scope: 'project' }],
    rationale: 'rename description',
    changes: { description: '整理后的描述' },
  }]
  env.service.setLlm({
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'provider-a', model: 'default-model' }) },
  })
  const saved = await env.service.setMaintenanceModel({
    mode: 'route', provider: 'provider-b', model: 'model-b', reasoningEffort: 'high',
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))

  const plan = await env.service.planMaintenance('project:ws1')
  assert.equal(plan.ok, true, JSON.stringify(plan))
  assert.equal(plan.modelError, undefined)
  assert.equal(plan.proposals.length, 1)
  assert.equal(Object.hasOwn(plan.proposals[0].targets[0], 'revision'), false)
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].provider, 'provider-b')
  assert.equal(llm.calls[0].model, 'model-b')
  assert.equal(llm.calls[0].reasoningEffort, 'high')
  const userPrompt = llm.calls[0].messages[0].content[0].text
  assert.equal(userPrompt.includes(added.revision), false, 'the model prompt never carries the revision')

  const stored = env.service.plans.get(plan.planId)
  assert.equal(stored.proposals[0].targets[0].revision, added.revision)
  const updated = await env.call({
    action: 'update', file: 'price-rule.md', scope: 'project', description: '并发修改',
  })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  const applied = await env.service.applyMaintenance('project:ws1', plan.planId, ['p1'])
  assert.equal(applied.ok, true, JSON.stringify(applied))
  assert.equal(applied.applied.length, 0)
  assert.equal(applied.skipped.length, 1)
  assert.equal(applied.skipped[0].reason, 'stale')
  const entry = await env.context.projectStore.readFile('price-rule.md')
  assert.equal(entry.meta.description, '并发修改')
})


test('routes: consolidation dry-run, apply, stale skip and inferred confirmation', async (t) => {
  const env = await makeEnv(t)
  const route = makeRouteCtx()
  installMemoryRoutes({ ctx: route.ctx, service: env.service, logger: env.logger })
  const first = await env.call(addArgs({ file: 'cons-a.md', title: '同一事实', description: '同一描述', body: '端口 8080。\n路径 /data/cons.mjs。' }))
  const second = await env.call(addArgs({ file: 'cons-b.md', title: '同一事实', description: '同一描述', body: '端口 8080。\n路径 /data/cons.mjs。\n命令 `pnpm test`。' }))
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(second.ok, true, JSON.stringify(second))

  const plan = await callRoute(route.routes, 'POST', '/memory/consolidate/plan', { body: { root: 'project:ws1' } })
  assert.equal(plan.status, 200)
  assert.equal(plan.body.ok, true, JSON.stringify(plan.body))
  assert.ok(plan.body.planId)
  const dedup = plan.body.operations.find((op) => op.kind === 'dedup_exact')
  assert.ok(dedup, JSON.stringify(plan.body.operations))
  assert.equal(dedup.auto, true)
  assert.ok(dedup.targets.every((target) => target.revision === undefined), 'revisions stay in the host plan')

  const applied = await callRoute(route.routes, 'POST', '/memory/consolidate/apply', {
    body: { root: 'project:ws1', planId: plan.body.planId, operationIds: [dedup.id] },
  })
  assert.equal(applied.body.ok, true, JSON.stringify(applied.body))
  assert.equal(applied.body.applied.length, 1)
  assert.equal(applied.body.errors.length, 0)
  assert.ok(applied.body.backups.length >= 1)
  const after = await env.context.projectStore.listEntries({ includeInvalid: true })
  assert.equal(after.find((entry) => entry.file === 'cons-a.md').meta.status, 'invalid')
  assert.ok(after.find((entry) => entry.file === 'cons-b.md').meta.superseded_by)
  const created = after.find((entry) => entry.meta.merged_from)
  assert.ok(created)
  const index = await readFile(join(env.context.rootDir, 'MEMORY.md'), 'utf8')
  assert.match(index, new RegExp(created.meta.title))
  assert.ok(env.context.promptView(limitsFor(env.config)).includes(created.meta.name))
  for (const query of ['8080', 'pnpm test']) {
    const search = await env.call({ action: 'search', query })
    assert.equal(search.ok, true, JSON.stringify(search))
    assert.ok(search.results.some((result) => result.file === created.file), `consolidated entry must remain recallable for ${query}`)
  }

  const again = await callRoute(route.routes, 'POST', '/memory/consolidate/plan', { body: { root: 'project:ws1' } })
  assert.equal(again.body.operations.filter((op) => op.kind === 'dedup_exact').length, 0)

  // A concurrent edit between plan and apply skips the whole operation.
  const a = await env.call(addArgs({ file: 'race-a.md', title: '竞态事实', description: '竞态描述', body: '端口 9090。' }))
  const b = await env.call(addArgs({ file: 'race-b.md', title: '竞态事实', description: '竞态描述', body: '端口 9090。\n路径 /data/race.mjs。' }))
  assert.equal(a.ok, true, JSON.stringify(a))
  assert.equal(b.ok, true, JSON.stringify(b))
  const racePlan = await callRoute(route.routes, 'POST', '/memory/consolidate/plan', { body: { root: 'project:ws1' } })
  const raceOp = racePlan.body.operations.find((op) => op.kind === 'dedup_exact' && op.targets.some((target) => target.file === 'race-a.md'))
  assert.ok(raceOp, JSON.stringify(racePlan.body.operations))
  const edited = await env.call({ action: 'update', file: 'race-a.md', scope: 'project', old_string: '端口 9090。', new_string: '端口 9090。\n人工新增。' })
  assert.equal(edited.ok, true, JSON.stringify(edited))
  const stale = await callRoute(route.routes, 'POST', '/memory/consolidate/apply', {
    body: { root: 'project:ws1', planId: racePlan.body.planId, operationIds: [raceOp.id] },
  })
  assert.equal(stale.body.ok, true, JSON.stringify(stale.body))
  assert.equal(stale.body.applied.length, 0)
  assert.equal(stale.body.skipped.length, 1)
  assert.equal(stale.body.skipped[0].reason, 'stale')
  assert.ok((await env.context.projectStore.readFile('race-a.md')).body.includes('人工新增'))

  // An inferred entry that is stale can be confirmed explicitly.
  const inferredMeta = {
    name: 'inferred-note', title: '推断记忆', description: '由证据归纳', type: 'semantic',
    scope: 'project', layer: 'on-file', tags: ['food'], status: 'active',
    created: '2026-12-20', updated: '2026-12-20', inferred: true, confirmed: false, stale: true,
    inferred_from: ['cons-a'], basis: 'test',
  }
  const inferredText = renderMemoryFile(inferredMeta, '推断正文。')
  const written = await env.context.projectStore.writeFile('inferred-note.md', inferredText)
  const confirmed = await callRoute(route.routes, 'POST', '/memory/consolidate/confirm', {
    body: { root: 'project:ws1', scope: 'project', file: 'inferred-note.md', expectedRevision: written.revision },
  })
  assert.equal(confirmed.body.ok, true, JSON.stringify(confirmed.body))
  const reread = await env.context.projectStore.readFile('inferred-note.md')
  assert.equal(reread.meta.confirmed, 'true')
  assert.equal(reread.meta.stale, 'false')
  const promptAfterConfirm = env.context.promptView(limitsFor(env.config))
  assert.ok(promptAfterConfirm.includes('inferred-note'))
})

test('service: scheduled write consolidation applies only automatic operations', async (t) => {
  const env = await makeEnv(t)
  await env.call(addArgs({ file: 'auto-a.md', title: '自动事实', description: '自动描述', body: '端口 7070。' }))
  await env.call(addArgs({ file: 'auto-b.md', title: '自动事实', description: '自动描述', body: '端口 7070。\n路径 /data/auto.mjs。' }))
  const run = env.service.scheduleAutoConsolidation(env.context, 'write')
  assert.ok(run)
  await run
  const entries = await env.context.projectStore.listEntries({ includeInvalid: true })
  assert.ok(entries.some((entry) => entry.meta.merged_from))
  assert.equal(entries.find((entry) => entry.file === 'auto-a.md').meta.status, 'invalid')
})


test('service: scheduled consolidation excludes the just-written target until the next pass', async (t) => {
  const env = await makeEnv(t)
  await env.call(addArgs({ file: 'exclude-a.md', title: '排除事实', description: '排除描述', body: '端口 6060。' }))
  await env.call(addArgs({ file: 'exclude-b.md', title: '排除事实', description: '排除描述', body: '端口 6060。\n路径 /data/exclude.mjs。' }))
  await env.service.scheduleAutoConsolidation(env.context, 'write', {
    excludeTargets: [{ scope: 'project', file: 'exclude-a.md' }],
  })
  let entries = await env.context.projectStore.listEntries({ includeInvalid: true })
  assert.equal(entries.find((entry) => entry.file === 'exclude-a.md').meta.status, 'active')
  assert.equal(entries.some((entry) => entry.meta.merged_from), false)
  const run = env.service.scheduleAutoConsolidation(env.context, 'write')
  assert.ok(run)
  await run
  entries = await env.context.projectStore.listEntries({ includeInvalid: true })
  assert.equal(entries.find((entry) => entry.file === 'exclude-a.md').meta.status, 'invalid')
  assert.ok(entries.some((entry) => entry.meta.merged_from))
})

test('routes: consolidation rewrites links to archived memories after apply', async (t) => {
  const env = await makeEnv(t)
  const route = makeRouteCtx()
  installMemoryRoutes({ ctx: route.ctx, service: env.service, logger: env.logger })
  await env.call(addArgs({ file: 'dup-a.md', title: '同一事实', description: '同一描述', body: '端口 8181。\n路径 /data/dup.mjs。' }))
  await env.call(addArgs({ file: 'dup-b.md', title: '同一事实', description: '同一描述', body: '端口 8181。\n路径 /data/dup.mjs。\n命令 `pnpm test`。' }))
  await env.call(addArgs({ file: 'referrer.md', title: '引用者', description: '引用重复事实', body: '详见 [[dup-a]]。' }))

  const plan = await callRoute(route.routes, 'POST', '/memory/consolidate/plan', { body: { root: 'project:ws1' } })
  assert.equal(plan.body.ok, true, JSON.stringify(plan.body))
  const dedup = plan.body.operations.find((op) => op.kind === 'dedup_exact')
  assert.ok(dedup, JSON.stringify(plan.body.operations))

  const applied = await callRoute(route.routes, 'POST', '/memory/consolidate/apply', {
    body: { root: 'project:ws1', planId: plan.body.planId, operationIds: [dedup.id] },
  })
  assert.equal(applied.body.ok, true, JSON.stringify(applied.body))
  assert.equal(applied.body.rewrites.errors.length, 0, JSON.stringify(applied.body.rewrites))
  const createdFile = applied.body.applied[0].detail.created.split(':')[1]
  const created = await env.context.projectStore.readFile(createdFile)
  const referrer = await env.context.projectStore.readFile('referrer.md')
  assert.ok(referrer.body.includes(`[[${created.meta.name}]]`), referrer.body)
  assert.equal(referrer.body.includes('[[dup-a]]'), false)

  const audit = await callRoute(route.routes, 'GET', '/memory/audit?root=project:ws1')
  assert.equal(audit.body.ok, true, JSON.stringify(audit.body))
  assert.equal(audit.body.issues.some((issue) => issue.code === 'LINK_TO_INVALID'), false)
})
