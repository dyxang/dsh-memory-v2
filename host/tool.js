/**
 * The `memory` tool: the validated write path and the read/search/audit view of
 * both memory scopes visible to one agent.
 *
 * Failure contract: every failure is a returned `{ ok: false, action, error }`
 * value, never a throw. Argument and business errors are silent; unexpected
 * failures also emit `logger.warn`.
 *
 * @module dsh-memory/host/tool
 */

import {
  ALWAYS_ON_FILE,
  LAYERS,
  SCOPES,
  TYPES,
  limitsFor,
} from '../src/constants.js'
import { isAlwaysOnFile, isSafeMemoryFile } from '../src/paths.js'
import {
  isSlug,
  parseLinks,
  renderMemoryFile,
  rulesFromBody,
  today,
  validateMemoryMeta,
} from '../src/format.js'
import { buildGraph, neighborsFor } from '../src/graph.js'
import { auditMemory } from '../src/audit.js'
import {
  alwaysOnBudgetUsage,
  budgetSummary,
  indexBudgetUsage,
  memoryError,
  withEntry,
} from './budget.js'
import { resolveWorkingDirectory, workingDirectoryService, headerCwd } from './cwd.js'

const ACTION_DESCRIPTION = 'Manage persistent file-based memory. One memory is one Markdown file with YAML frontmatter (name, title, description, type, scope, layer, tags, status, created, updated). Scope `user` is shared across every workspace; scope `project` belongs to this workspace. Layer `always-on` is injected as text every turn and lives in that scope\'s always-on.md (one rule per line); `on-file` memories inject only an index pointer and their body is read on demand. The MEMORY.md index is maintained by the host, never write it yourself. Actions: list (entries by scope), read (body, revision, links, backlinks, same-tag neighbors), add (create an on-file memory, or append rules to always-on.md when layer is always-on), update (replace one exact body fragment old_string -> new_string and/or change title/description/tags), search (substring query plus tag/scope/type/layer filters), discard (mark an on-file memory invalid; always-on rules must be edited instead), audit (read-only structural report). Writes over budget are rejected; merge or discard before adding more. You may discard memories but never delete them; deletion happens only in the settings UI. Pass scope when a bare file name exists in both scopes (always-on.md does).'

const PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['list', 'read', 'add', 'update', 'search', 'discard', 'audit'],
      description: 'The memory operation to run.',
    },
    file: {
      type: 'string',
      description: 'Bare Markdown file name inside the memory root, e.g. "price-adjustment-grouping-rule.md" or "always-on.md". Never a directory, never "..", never "MEMORY.md".',
    },
    title: { type: 'string', description: 'Short human title; required by add, may be changed by update.' },
    description: { type: 'string', description: 'One-line summary used in the index and for recall; required by add, may be changed by update.' },
    type: { type: 'string', enum: ['semantic', 'episodic', 'procedural'], description: 'Cognitive type. Required by add; cannot be changed by update.' },
    scope: { type: 'string', enum: ['user', 'project'], description: 'Memory scope. Required by add; optional selector for read/update/search/discard/list/audit.' },
    layer: { type: 'string', enum: ['always-on', 'on-file'], description: 'Injection layer. Required by add; for always-on, body lines are appended to that scope\'s always-on.md.' },
    tags: { type: 'array', items: { type: 'string' }, description: 'Lowercase kebab-case tags, at least one, unique. Required by add; may be changed by update.' },
    body: { type: 'string', description: 'Complete Markdown body (without frontmatter). Required by add; for always-on it is one rule per line.' },
    supersedes: { type: 'string', description: 'Name of an older memory this one replaces; the old memory is marked invalid after a successful add.' },
    old_string: { type: 'string', description: 'Exact text to replace in the body for update; must match exactly once.' },
    new_string: { type: 'string', description: 'Replacement text for old_string; may be empty. Required with old_string.' },
    expected_revision: { type: 'string', description: 'Revision returned by read; update and discard refuse a stale file instead of overwriting newer content.' },
    query: { type: 'string', description: 'Case-insensitive substring for search over file name, title, description, tags and body.' },
    tag: { type: 'string', description: 'Exact tag filter for search (and list).' },
    status: { type: 'string', enum: ['active', 'invalid', 'all'], description: 'Status filter for list; defaults to active.' },
    expand: { type: 'integer', description: 'Set to 1 in search to include one-hop neighbor pointers for each result.' },
  },
  required: ['action'],
  additionalProperties: false,
}

/**
 * Build the memory tool definition.
 * @param {{registry: import('./context.js').MemoryContextRegistry, config: Record<string, unknown>, logger?: {warn: (message: string) => void}, workingDirectory?: object, getWorkingDirectory?: () => object | undefined}} options
 * @returns {object}
 */
export function createMemoryTool({ registry, config, logger, workingDirectory, getWorkingDirectory }) {
  return {
    name: 'memory',
    description: ACTION_DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    /**
     * @param {Record<string, unknown>} args
     * @param {{agent?: {session?: {id?: string}, id?: string}}} [exec]
     */
    async execute(args, exec) {
      const action = typeof args?.action === 'string' ? args.action.trim() : ''
      if (action.length === 0) return { ok: false, action: '', error: 'action is required' }
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
      const memory = typeof sessionId === 'string' ? registry.get(sessionId) : undefined
      if (memory === undefined) {
        return { ok: false, action, error: 'memory is not available for this session' }
      }
      const limits = limitsFor(config)
      try {
        switch (action) {
          case 'list': return await actionList({ memory, args })
          case 'read': return await actionRead({ memory, args })
          case 'add': return await actionAdd({ memory, args, limits, sessionId, registry })
          case 'update': return await actionUpdate({ memory, args, limits, registry })
          case 'search': return await actionSearch({ memory, args })
          case 'discard': return await actionDiscard({ memory, args, registry })
          case 'audit': return await actionAudit({ memory, args, limits, registry, exec, workingDirectory, getWorkingDirectory })
          default: return { ok: false, action, error: `unknown action: ${action}` }
        }
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : undefined
        const message = error instanceof Error ? error.message : String(error)
        if (code === undefined || !code.startsWith('MEMORY_')) {
          logger?.warn?.(`dsh-memory: memory tool ${action} failed: ${message}`)
        }
        return {
          ok: false,
          action,
          error: message,
          ...(code === undefined ? {} : { code }),
          ...(typeof error?.rolledBack === 'boolean' ? { rolledBack: error.rolledBack } : {}),
          ...(typeof error?.rollbackError === 'string' ? { rollbackError: error.rollbackError } : {}),
          ...(Array.isArray(error?.remaining) && error.remaining.length > 0 ? { remaining: error.remaining } : {}),
        }
      }
    },
  }
}

/* ------------------------------------------------------------------ actions */

async function actionList({ memory, args }) {
  const scope = optionalScope(args.scope)
  const status = enumValue(args.status, ['active', 'invalid', 'all'], 'status') ?? 'active'
  const type = enumValue(args.type, TYPES, 'type')
  const layer = enumValue(args.layer, LAYERS, 'layer')
  const tag = optionalString(args.tag, 'tag')
  const entriesByScope = await entriesFor(memory)
  const entries = []
  for (const target of targetsFor(memory)) {
    if (scope !== undefined && target.scope !== scope) continue
    for (const entry of entriesByScope[target.scope]) {
      const meta = entry.meta ?? {}
      const active = entry.valid !== false && meta.status === 'active'
      if (status === 'active' && !active) continue
      if (status === 'invalid' && active) continue
      if (type !== undefined && meta.type !== type) continue
      if (layer !== undefined && meta.layer !== layer) continue
      if (tag !== undefined && !(Array.isArray(meta.tags) && meta.tags.includes(tag))) continue
      entries.push({
        scope: target.scope,
        file: entry.file,
        name: meta.name ?? null,
        title: meta.title ?? null,
        description: meta.description ?? null,
        type: meta.type ?? null,
        layer: meta.layer ?? null,
        tags: Array.isArray(meta.tags) ? meta.tags : [],
        status: meta.status ?? null,
        valid: entry.valid !== false,
        revision: entry.revision,
        updated: meta.updated ?? null,
        links: parseLinks(entry.body ?? '').length,
      })
    }
  }
  return { ok: true, action: 'list', scope: scope ?? 'all', entries }
}

async function actionRead({ memory, args }) {
  const file = memoryFileName(args.file)
  const scope = optionalScope(args.scope)
  const found = await findEntry(memory, file, scope)
  const { entry } = found
  const entriesByScope = await entriesFor(memory)
  const graph = buildGraph({ userEntries: entriesByScope.user, projectEntries: entriesByScope.project })
  const node = graph.nodes?.find((candidate) => candidate.scope === found.scope && candidate.file === file)
  const empty = { outLinks: [], backlinks: [], sameTag: [], totals: {} }
  const neighbors = node === undefined ? empty : (neighborsFor(graph, node.id) ?? empty)
  return {
    ok: true,
    action: 'read',
    file,
    scope: found.scope,
    content: entry.content,
    meta: entry.meta,
    body: entry.body,
    revision: entry.revision,
    valid: entry.valid !== false,
    errors: entry.errors ?? [],
    links: neighbors.outLinks ?? [],
    backlinks: neighbors.backlinks ?? [],
    neighbors: {
      outLinks: neighbors.outLinks ?? [],
      backlinks: neighbors.backlinks ?? [],
      sameTag: neighbors.sameTag ?? [],
      totals: neighbors.totals ?? {},
    },
  }
}

async function actionAdd({ memory, args, limits, sessionId, registry }) {
  const layer = requiredEnum(args.layer, LAYERS, 'layer')
  const scope = requiredEnum(args.scope, SCOPES, 'scope')
  const type = requiredEnum(args.type, TYPES, 'type')
  const title = requiredString(args.title, 'title')
  const description = requiredString(args.description, 'description')
  const tags = requiredTags(args.tags)
  const body = requiredBody(args.body)
  const source = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'manual'
  const target = storeForScope(memory, scope)

  if (layer === 'always-on') {
    if (typeof args.file === 'string' && args.file.trim().length > 0 && args.file.trim() !== ALWAYS_ON_FILE) {
      throw argument(`layer always-on writes to ${ALWAYS_ON_FILE}; omit file or pass ${ALWAYS_ON_FILE}`)
    }
    const newRules = rulesFromBody(body)
    if (newRules.length === 0) throw argument('body must contain at least one rule line')
    assertAlwaysOnRules(newRules, 'rules')
    let existing
    try {
      existing = await target.store.readFile(ALWAYS_ON_FILE)
    } catch (error) {
      if (error?.code !== 'MEMORY_NOT_FOUND') throw error
    }
    let meta
    let prospectiveBody
    let expectedRevision
    if (existing !== undefined) {
      if (existing.valid === false) throw memoryError('MEMORY_INVALID', `${ALWAYS_ON_FILE} has invalid frontmatter; fix it before adding rules`)
      if (existing.meta?.status !== 'active') {
        throw memoryError('MEMORY_INVALID', `${ALWAYS_ON_FILE} is marked invalid (discarded); restore it before adding rules`)
      }
      const currentRules = rulesFromBody(existing.body ?? '')
      const merged = [...currentRules]
      for (const rule of newRules) if (!merged.includes(rule)) merged.push(rule)
      if (merged.length === currentRules.length) {
        return {
          ok: true,
          action: 'add',
          file: ALWAYS_ON_FILE,
          scope,
          layer,
          revision: existing.revision,
          entry: existing,
          changed: false,
          usage: await usageSnapshot(memory, limits),
        }
      }
      prospectiveBody = merged.join('\n')
      meta = { ...existing.meta, updated: today() }
      expectedRevision = existing.revision
    } else {
      meta = {
        name: 'always-on',
        title,
        description,
        type,
        scope,
        layer: 'always-on',
        tags,
        status: 'active',
        created: today(),
        updated: today(),
        source,
      }
      const validation = validateMemoryMeta(meta, { scope, file: ALWAYS_ON_FILE })
      if (!validation.ok) throw argument(validation.errors.join('; ') || 'invalid memory metadata')
      prospectiveBody = dedupe(newRules).join('\n')
    }
    assertAlwaysOnBudget(rulesFromBody(prospectiveBody), scope, limits, 'add')
    const content = renderMemoryFile(meta, prospectiveBody)
    await target.store.writeFile(ALWAYS_ON_FILE, content, expectedRevision === undefined ? {} : { expectedRevision })
    const written = await target.store.readFile(ALWAYS_ON_FILE)
    const warnings = await reconcileStores(memory, registry)
    return withWarnings({
      ok: true,
      action: 'add',
      file: ALWAYS_ON_FILE,
      scope,
      layer,
      revision: written.revision,
      entry: written,
      changed: true,
      usage: await usageSnapshot(memory, limits),
    }, warnings)
  }

  // On-file memory.
  const file = memoryFileName(args.file)
  if (file === ALWAYS_ON_FILE) throw argument(`use layer: always-on to append rules to ${ALWAYS_ON_FILE}`)
  const name = file.replace(/\.md$/u, '')
  if (!isSlug(name)) throw argument('file name must be a lowercase kebab-case slug ending in .md')
  const supersedes = optionalString(args.supersedes, 'supersedes')
  if (supersedes !== undefined) {
    if (!isSlug(supersedes)) throw argument('supersedes must be a memory name slug')
    if (supersedes === 'always-on') throw argument('always-on rules cannot be superseded; edit them with update')
    if (supersedes === name) throw argument('a memory cannot supersede itself')
  }
  const meta = {
    name,
    title,
    description,
    type,
    scope,
    layer: 'on-file',
    tags,
    status: 'active',
    created: today(),
    updated: today(),
    source,
    ...(supersedes === undefined ? {} : { supersedes }),
  }
  const validation = validateMemoryMeta(meta, { scope, file })
  if (!validation.ok) throw argument(validation.errors.join('; ') || 'invalid memory metadata')
  if (body.length > limits.bodyChars) {
    throw memoryError('MEMORY_BUDGET', `memory body would exceed the per-memory budget: ${body.length}/${limits.bodyChars} characters; shorten it or split into linked memories`)
  }
  const entriesByScope = await entriesFor(memory)
  const existing = [...entriesByScope.user, ...entriesByScope.project]
    .find((entry) => entry.file === file || entry.meta?.name === name)
  if (existing !== undefined) {
    throw memoryError('MEMORY_EXISTS', `a memory named ${name} already exists; use update or discard it first`)
  }
  // The superseded memory is about to leave the index and the active count, so
  // budgets are checked against the state after that transition.
  let supersedeTarget
  if (supersedes !== undefined) {
    for (const candidate of targetsFor(memory)) {
      const old = entriesByScope[candidate.scope].find((entry) => entry.meta?.name === supersedes)
      if (old === undefined || old.file === file) continue
      supersedeTarget = { ...candidate, entry: old }
      break
    }
    if (supersedeTarget === undefined) {
      throw memoryError('MEMORY_NOT_FOUND', `superseded memory ${supersedes} was not found in the user or project scope; create it first or omit supersedes`)
    }
  }
  const oldFreesActive = supersedeTarget !== undefined
    && supersedeTarget.scope === scope
    && isActiveOnFileEntry(supersedeTarget.entry)
    ? 1
    : 0
  const activeCount = activeOnFileCount(entriesByScope[scope]) - oldFreesActive
  if (activeCount >= limits.maxActivePerScope) {
    throw memoryError('MEMORY_BUDGET', `active on-file memories in ${scope} would exceed the limit: ${activeCount}/${limits.maxActivePerScope}; merge or discard memories first`)
  }
  let budgetEntries = entriesByScope
  if (supersedeTarget !== undefined && isActiveOnFileEntry(supersedeTarget.entry)) {
    budgetEntries = withEntry(entriesByScope, supersedeTarget.scope, {
      ...supersedeTarget.entry,
      meta: { ...supersedeTarget.entry.meta, status: 'invalid' },
    })
  }
  const nextEntries = withEntry(budgetEntries, scope, { file, meta, body, valid: true, revision: '' })
  assertIndexBudget(nextEntries, limits, 'add')
  const content = renderMemoryFile(meta, body)
  let written
  let superseded
  let warnings = []
  try {
    await target.store.writeFile(file, content)
    written = await target.store.readFile(file)
    if (supersedeTarget !== undefined) {
      const old = supersedeTarget.entry
      if (old.meta?.status !== 'invalid') {
        try {
          const updatedOld = await supersedeTarget.store.setStatus(old.file, 'invalid', old.revision)
          superseded = { scope: supersedeTarget.scope, file: old.file, revision: updatedOld.revision }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          let rolledBack = false
          let rollbackError
          try {
            await target.store.deleteToTrash(file)
            rolledBack = true
          } catch (rollbackFailure) {
            rollbackError = rollbackFailure instanceof Error ? rollbackFailure.message : String(rollbackFailure)
          }
          const failure = memoryError(
            typeof error?.code === 'string' ? error.code : 'MEMORY_SUPERSEDE_FAILED',
            `adding ${file} succeeded but marking ${old.file} invalid failed: ${message}; new file ${rolledBack ? 'was moved to trash' : 'could not be rolled back'}${rollbackError === undefined ? '' : ` (rollback failed: ${rollbackError})`}`,
          )
          failure.rolledBack = rolledBack
          if (rollbackError !== undefined) failure.rollbackError = rollbackError
          throw failure
        }
      } else {
        superseded = { scope: supersedeTarget.scope, file: old.file, revision: old.revision }
      }
    }
  } finally {
    // Whether the write succeeded, failed, or was rolled back, the index and
    // the cached prompt view must reflect what is actually on disk.
    warnings = await reconcileStores(memory, registry)
  }
  return withWarnings({
    ok: true,
    action: 'add',
    file,
    scope,
    layer: 'on-file',
    revision: written.revision,
    entry: written,
    ...(superseded === undefined ? {} : { superseded }),
    usage: await usageSnapshot(memory, limits),
  }, warnings)
}

async function actionUpdate({ memory, args, limits, registry }) {
  const file = memoryFileName(args.file)
  const scope = optionalScope(args.scope)
  const found = await findEntry(memory, file, scope)
  const entry = found.entry
  if (entry.valid === false) {
    throw memoryError('MEMORY_INVALID', `${file} has invalid frontmatter; discard it and add a corrected memory`)
  }
  if (args.type !== undefined && args.type !== entry.meta?.type) {
    throw argument('update cannot change type; add a new memory and discard the old one instead')
  }
  if (args.layer !== undefined && args.layer !== entry.meta?.layer) {
    throw argument('update cannot change layer; add a new memory in the other layer and discard the old one instead')
  }
  const expected = expectedRevisionFrom(args)
  if (expected !== undefined && expected !== entry.revision) {
    throw memoryError('MEMORY_STALE', `memory ${file} has changed since revision ${expected}; read it again before updating`)
  }
  let nextBody
  if (args.old_string !== undefined) {
    if (typeof args.old_string !== 'string' || args.old_string.length === 0) {
      throw argument('old_string must be a non-empty string')
    }
    if (typeof args.new_string !== 'string') throw argument('new_string must be a string when old_string is given')
    const current = entry.body ?? ''
    const first = current.indexOf(args.old_string)
    if (first < 0) throw memoryError('MEMORY_ANCHOR', 'old_string was not found in the memory body')
    if (current.indexOf(args.old_string, first + args.old_string.length) >= 0) {
      throw memoryError('MEMORY_ANCHOR', 'old_string matches more than once; include more surrounding text so it matches exactly once')
    }
    nextBody = current.slice(0, first) + args.new_string + current.slice(first + args.old_string.length)
  } else if (args.new_string !== undefined) {
    throw argument('old_string is required when new_string is given')
  }

  const title = args.title === undefined ? undefined : requiredString(args.title, 'title')
  const description = args.description === undefined ? undefined : requiredString(args.description, 'description')
  const tags = args.tags === undefined ? undefined : requiredTags(args.tags)
  if (nextBody === undefined && title === undefined && description === undefined && tags === undefined) {
    throw argument('update needs old_string/new_string or at least one of title, description, tags')
  }
  const prospectiveMeta = {
    ...entry.meta,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(tags === undefined ? {} : { tags }),
    updated: today(),
  }
  const validation = validateMemoryMeta(prospectiveMeta, { scope: found.scope, file })
  if (!validation.ok) throw argument(validation.errors.join('; ') || 'invalid memory metadata')

  const effectiveBody = nextBody ?? entry.body ?? ''
  if (isAlwaysOnFile(file)) {
    if (nextBody !== undefined) {
      const resultingRules = rulesFromBody(nextBody)
      assertAlwaysOnRules(resultingRules, 'rules')
      assertAlwaysOnBudget(resultingRules, found.scope, limits, 'update')
    } else {
      assertAlwaysOnBudget(rulesFromBody(effectiveBody), found.scope, limits, 'update')
    }
  } else {
    if (effectiveBody.length > limits.bodyChars) {
      throw memoryError('MEMORY_BUDGET', `memory body would exceed the per-memory budget: ${effectiveBody.length}/${limits.bodyChars} characters; shorten it or split into linked memories`)
    }
    const entriesByScope = await entriesFor(memory)
    const nextEntries = withEntry(entriesByScope, found.scope, {
      ...entry,
      meta: prospectiveMeta,
      body: effectiveBody,
    })
    assertIndexBudget(nextEntries, limits, 'update')
  }

  const patch = {}
  if (nextBody !== undefined) patch.body = nextBody
  if (title !== undefined) patch.title = title
  if (description !== undefined) patch.description = description
  if (tags !== undefined) patch.tags = tags
  if (expected !== undefined) patch.expectedRevision = expected
  const updated = await found.store.updateFile(file, patch)
  const warnings = await reconcileStores(memory, registry)
  return withWarnings({
    ok: true,
    action: 'update',
    file,
    scope: found.scope,
    revision: updated.revision,
    entry: updated,
    usage: await usageSnapshot(memory, limits),
  }, warnings)
}

async function actionSearch({ memory, args }) {
  if (args.query !== undefined && typeof args.query !== 'string') throw argument('query must be a string')
  const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
  if (args.query !== undefined && args.query.trim().length === 0) throw argument('query must not be empty')
  const tag = optionalString(args.tag, 'tag')
  const scope = optionalScope(args.scope)
  const type = enumValue(args.type, TYPES, 'type')
  const layer = enumValue(args.layer, LAYERS, 'layer')
  if (query.length === 0 && tag === undefined && scope === undefined && type === undefined && layer === undefined) {
    throw argument('search needs at least one condition: query, tag, scope, type or layer')
  }
  const expand = args.expand === 1 || args.expand === true || args.expand === '1'
  const entriesByScope = await entriesFor(memory)
  const graph = expand
    ? buildGraph({ userEntries: entriesByScope.user, projectEntries: entriesByScope.project })
    : undefined
  const results = []
  for (const target of targetsFor(memory)) {
    if (scope !== undefined && target.scope !== scope) continue
    for (const entry of entriesByScope[target.scope]) {
      const meta = entry.meta ?? {}
      if (entry.valid === false || meta.status !== 'active') continue
      if (tag !== undefined && !(Array.isArray(meta.tags) && meta.tags.includes(tag))) continue
      if (type !== undefined && meta.type !== type) continue
      if (layer !== undefined && meta.layer !== layer) continue
      const tags = Array.isArray(meta.tags) ? meta.tags : []
      if (query.length > 0) {
        const haystack = [
          entry.file,
          meta.name,
          meta.title,
          meta.description,
          tags.join(' '),
          entry.body,
        ].filter((part) => typeof part === 'string').join('\n').toLowerCase()
        if (!haystack.includes(query)) continue
      }
      const result = {
        scope: target.scope,
        file: entry.file,
        name: meta.name ?? null,
        title: meta.title ?? null,
        description: meta.description ?? null,
        type: meta.type ?? null,
        layer: meta.layer ?? null,
        tags,
        status: meta.status ?? null,
        revision: entry.revision,
      }
      if (expand && graph !== undefined) {
        const node = graph.nodes?.find((candidate) => candidate.scope === target.scope && candidate.file === entry.file)
        const neighbors = node === undefined ? undefined : neighborsFor(graph, node.id)
        result.neighbors = {
          outLinks: neighbors?.outLinks ?? [],
          backlinks: neighbors?.backlinks ?? [],
          sameTag: neighbors?.sameTag ?? [],
          totals: neighbors?.totals ?? {},
        }
      }
      results.push(result)
    }
  }
  return { ok: true, action: 'search', count: results.length, results }
}

async function actionDiscard({ memory, args, registry }) {
  const file = memoryFileName(args.file)
  if (isAlwaysOnFile(file)) {
    throw argument('always-on rules cannot be discarded; edit the rule lines with update or delete them in the settings UI')
  }
  const scope = optionalScope(args.scope)
  const found = await findEntry(memory, file, scope)
  if (found.entry.meta?.layer === 'always-on') {
    throw argument('always-on rules cannot be discarded; edit the rule lines with update or delete them in the settings UI')
  }
  const expected = expectedRevisionFrom(args)
  if (expected !== undefined && expected !== found.entry.revision) {
    throw memoryError('MEMORY_STALE', `memory ${file} has changed since revision ${expected}; read it again before discarding`)
  }
  const updated = await found.store.setStatus(file, 'invalid', expected)
  const warnings = await reconcileStores(memory, registry)
  return withWarnings({
    ok: true,
    action: 'discard',
    file,
    scope: found.scope,
    revision: updated.revision,
    status: 'invalid',
    entry: updated,
  }, warnings)
}

async function actionAudit({ memory, args, limits, registry, exec, workingDirectory, getWorkingDirectory }) {
  const scope = optionalScope(args.scope)
  const roots = []
  for (const target of targetsFor(memory)) {
    if (scope !== undefined && target.scope !== scope) continue
    const [entries, indexText, usage] = await Promise.all([
      target.store.listEntries({ includeInvalid: true }),
      target.store.readIndex().catch(() => ''),
      target.store.usage(),
    ])
    roots.push({
      scope: target.scope,
      rootDir: target.rootDir,
      ...(target.scope === 'project' ? { workspacePath: memory.cwd } : {}),
      entries,
      indexText: typeof indexText === 'string' ? indexText : '',
      usage,
    })
  }
  const workspacePaths = new Set()
  if (typeof memory.cwd === 'string' && memory.cwd.length > 0) workspacePaths.add(memory.cwd)
  const workingDirectorySvc = workingDirectoryService({ workingDirectory, getWorkingDirectory })
  if (exec?.agent !== undefined && exec?.agent !== null && (workingDirectorySvc !== undefined || headerCwd(exec.agent) !== undefined)) {
    const liveCwd = await resolveWorkingDirectory(exec.agent, exec.signal, { workingDirectory, getWorkingDirectory })
    if (typeof liveCwd === 'string' && liveCwd.length > 0) {
      workspacePaths.add(liveCwd)
      if (typeof registry.noteWorkingDirectory === 'function') registry.noteWorkingDirectory(memory.sessionId, liveCwd)
    }
  }
  for (const path of registry.knownWorkingPaths?.() ?? []) {
    if (typeof path === 'string' && path.length > 0) workspacePaths.add(path)
  }
  for (const { context } of registry.listContexts()) {
    if (typeof context.cwd === 'string' && context.cwd.length > 0) workspacePaths.add(context.cwd)
  }
  const audit = auditMemory({
    roots,
    limits,
    cwd: memory.cwd,
    workspacePaths: [...workspacePaths],
  })
  return {
    ok: true,
    action: 'audit',
    scope: scope ?? 'all',
    issues: audit.issues ?? [],
    counts: audit.counts ?? { errors: 0, warnings: 0 },
  }
}

/* ------------------------------------------------------------------ helpers */

function renderResult(value) {
  if (value !== null && typeof value === 'object' && value.ok === false) {
    return `memory ${value.action ?? ''} failed: ${value.error ?? 'unknown error'}`.replace(/\s+/g, ' ').trim()
  }
  return JSON.stringify(value)
}

function argument(message) {
  return memoryError('MEMORY_ARGUMENT', message)
}

/**
 * Always-on rules are injected verbatim as one line each; a heading or a code
 * fence would leak structure into the system prompt.
 * @param {string[]} rules
 * @param {string} label
 */
function assertAlwaysOnRules(rules, label) {
  for (const rule of rules) {
    if (rule.startsWith('#')) {
      throw argument(`always-on ${label} must not contain Markdown headings (a line starting with #): ${JSON.stringify(rule.slice(0, 80))}`)
    }
    if (rule.includes('```')) {
      throw argument(`always-on ${label} must not contain code fences (\`\`\`): ${JSON.stringify(rule.slice(0, 80))}`)
    }
  }
}

function requiredString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) throw argument(`${name} is required`)
  return value.trim()
}

function optionalString(value, name) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw argument(`${name} must be a string`)
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function requiredBody(value) {
  if (typeof value !== 'string' || value.trim().length === 0) throw argument('body is required')
  return value
}

function optionalScope(value) {
  if (value === undefined || value === null || value === '') return undefined
  if (value !== 'user' && value !== 'project') throw argument('scope must be user or project')
  return value
}

function enumValues(values) {
  if (Array.isArray(values)) return values
  if (values !== null && typeof values === 'object') return Object.values(values)
  return []
}

function enumValue(value, values, name) {
  if (value === undefined || value === null) return undefined
  const allowed = enumValues(values)
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw argument(`${name} must be one of: ${allowed.join(', ')}`)
  }
  return value
}

function requiredEnum(value, values, name) {
  const resolved = enumValue(value, values, name)
  if (resolved === undefined) throw argument(`${name} is required`)
  return resolved
}

function requiredTags(value) {
  if (!Array.isArray(value) || value.length === 0) throw argument('tags must be a non-empty array of lowercase kebab-case tags')
  const tags = value.map((tag) => {
    if (typeof tag !== 'string') throw argument('every tag must be a string')
    return tag.trim()
  })
  if (tags.some((tag) => tag.length === 0)) throw argument('tags must not contain empty strings')
  return tags
}

function expectedRevisionFrom(args) {
  const value = args.expected_revision ?? args.expectedRevision
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw argument('expected_revision must be a string')
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function memoryFileName(value) {
  if (typeof value !== 'string' || value.trim().length === 0) throw argument('file is required')
  const file = value.trim()
  if (!isSafeMemoryFile(file)) throw argument('file must be a bare .md memory file name, not MEMORY.md')
  return file
}

function targetsFor(memory) {
  const targets = []
  if (memory.userStore !== undefined) {
    targets.push({ scope: 'user', store: memory.userStore, rootDir: memory.userRootDir })
  }
  targets.push({ scope: 'project', store: memory.projectStore, rootDir: memory.rootDir })
  return targets
}

function storeForScope(memory, scope) {
  if (scope === 'user') {
    if (memory.userStore === undefined) throw argument('user memory is not available')
    return { scope: 'user', store: memory.userStore, rootDir: memory.userRootDir }
  }
  return { scope: 'project', store: memory.projectStore, rootDir: memory.rootDir }
}

async function entriesFor(memory) {
  const [user, project] = await Promise.all([
    memory.userStore === undefined ? Promise.resolve([]) : memory.userStore.listEntries({ includeInvalid: true }),
    memory.projectStore.listEntries({ includeInvalid: true }),
  ])
  return { user, project }
}

async function findEntry(memory, file, scope) {
  const filtered = targetsFor(memory).filter((target) => scope === undefined || target.scope === scope)
  if (filtered.length === 0) throw argument(`unknown scope: ${String(scope)}`)
  const found = []
  for (const target of filtered) {
    try {
      const entry = await target.store.readFile(file)
      found.push({ ...target, entry })
    } catch (error) {
      if (error?.code === 'MEMORY_NOT_FOUND') continue
      throw error
    }
  }
  if (found.length === 0) {
    throw memoryError('MEMORY_NOT_FOUND', `memory ${file} was not found${scope === undefined ? '' : ` in the ${scope} scope`}`)
  }
  if (found.length > 1) {
    throw memoryError('MEMORY_AMBIGUOUS', `memory ${file} exists in both scopes; pass scope to choose one`)
  }
  return found[0]
}

function isActiveOnFileEntry(entry) {
  return entry?.valid !== false
    && entry.meta?.status === 'active'
    && entry.meta?.layer === 'on-file'
}

function activeOnFileCount(entries) {
  return (entries ?? []).filter(isActiveOnFileEntry).length
}

function assertIndexBudget(entriesByScope, limits, action) {
  const usage = indexBudgetUsage(entriesByScope, limits.index)
  if (usage.overBudget) {
    throw memoryError('MEMORY_BUDGET', `${action} would exceed the merged memory index budget (${budgetSummary('index', usage)}); merge or discard memories first`)
  }
  return usage
}

function assertAlwaysOnBudget(rules, scope, limits, action) {
  const usage = alwaysOnBudgetUsage(rules, limits.alwaysOn[scope])
  if (usage.overBudget) {
    throw memoryError('MEMORY_BUDGET', `${action} would exceed the always-on budget for ${scope} (${budgetSummary('always-on', usage)}); merge or delete rules first`)
  }
  return usage
}

async function reconcileStores(memory, registry) {
  const warnings = []
  for (const target of targetsFor(memory)) {
    try {
      await target.store.reconcileIndex()
    } catch (error) {
      warnings.push(`index rebuild failed for ${target.scope}: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      await registry.refreshForRoot(target.rootDir)
    } catch (error) {
      warnings.push(`prompt cache refresh failed for ${target.scope}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return warnings
}

function withWarnings(result, warnings) {
  return warnings.length === 0 ? result : { ...result, warnings }
}

async function usageSnapshot(memory, limits) {
  const entriesByScope = await entriesFor(memory)
  const index = indexBudgetUsage(entriesByScope, limits.index)
  const alwaysOn = {}
  for (const target of targetsFor(memory)) {
    let rules = []
    try {
      rules = await target.store.alwaysOnRules()
    } catch {
      rules = []
    }
    alwaysOn[target.scope] = alwaysOnBudgetUsage(Array.isArray(rules) ? rules : [], limits.alwaysOn[target.scope])
  }
  return { alwaysOn, index }
}

function dedupe(values) {
  const result = []
  for (const value of values) if (!result.includes(value)) result.push(value)
  return result
}
