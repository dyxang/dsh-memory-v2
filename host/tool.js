/**
 * The `memory` tool: the validated write path and the compact read/search view
 * of both memory scopes visible to one agent.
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
  normalizeBody,
  renderMemoryFile,
  rulesFromBody,
  today,
  validateMemoryMeta,
} from '../src/format.js'
import { buildGraph, neighborsFor } from '../src/graph.js'
import {
  alwaysOnBudgetUsage,
  budgetSummary,
  indexBudgetUsage,
  memoryError,
  withEntry,
} from './budget.js'

const ACTION_DESCRIPTION = 'Persistent memory across sessions. `user` scope applies in every workspace; `project` scope applies here. `always-on` memories are short rules injected every turn; `on-file` memories show a description and are read on demand. Actions: list, read, add, update, search, discard. Update replaces one exact body fragment with old_string/new_string or changes title, description, or tags. Add supersedes an older memory when given. Discard hides a memory without deleting it. Copy an existing memory instead of duplicating facts, and merge before the memory budget fills.'

const PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['list', 'read', 'add', 'update', 'search', 'discard'],
      description: 'The memory operation to run.',
    },
    file: {
      type: 'string',
      description: 'Bare Markdown file name inside the memory root, e.g. "price-adjustment-grouping-rule.md" or "always-on.md". Never a directory, never "..", never "MEMORY.md".',
    },
    title: { type: 'string', description: 'Short human title; required by add, may be changed by update.' },
    description: { type: 'string', description: 'One-line summary used in the index and for recall; required by add, may be changed by update.' },
    type: { type: 'string', enum: ['semantic', 'episodic', 'procedural'], description: 'Cognitive type. Required by add; cannot be changed by update.' },
    scope: { type: 'string', enum: ['user', 'project'], description: 'Memory scope. Required by add; optional selector for read/update/search/discard/list.' },
    layer: { type: 'string', enum: ['always-on', 'on-file'], description: 'Injection layer. Required by add; for always-on, body lines are appended to that scope\'s always-on.md.' },
    tags: { type: 'array', items: { type: 'string' }, description: 'Lowercase kebab-case tags, at least one, unique. Required by add; may be changed by update.' },
    body: { type: 'string', description: 'Complete Markdown body (without frontmatter). Blank lines are removed before storing. Required by add; for always-on it is one rule per line.' },
    supersedes: { type: 'string', description: 'Name of an older memory this one replaces; the old memory is marked invalid after a successful add.' },
    old_string: { type: 'string', description: 'Exact text to replace in the body for update; must match exactly once.' },
    new_string: { type: 'string', description: 'Replacement text for old_string; may be empty. Required with old_string.' },
    query: { type: 'string', description: 'Case-insensitive substring for search over file name, title, description, tags and body.' },
    tag: { type: 'string', description: 'Exact tag filter for search (and list).' },
    status: { type: 'string', enum: ['active', 'invalid', 'all'], description: 'Status filter for list; defaults to active.' },
    related: { type: 'boolean', description: 'For read, include direct links, backlinks, and memories sharing a tag.' },
  },
  required: ['action'],
  additionalProperties: false,
}

/**
 * Build the memory tool definition.
 * @param {{registry: import('./context.js').MemoryContextRegistry, config: Record<string, unknown>, logger?: {warn: (message: string) => void}}} options
 * @returns {object}
 */
export function createMemoryTool({ registry, config, logger, onMutated }) {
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
      let result
      try {
        switch (action) {
          case 'list': result = await actionList({ memory, args }); break
          case 'read': result = await actionRead({ memory, args }); break
          case 'add': result = await actionAdd({ memory, args, limits, sessionId, registry }); break
          case 'update': result = await actionUpdate({ memory, args, limits, registry }); break
          case 'search': result = await actionSearch({ memory, args }); break
          case 'discard': result = await actionDiscard({ memory, args, registry }); break
          default: result = { ok: false, action, error: `unknown action: ${action}` }
        }
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : undefined
        const message = error instanceof Error ? error.message : String(error)
        if (code === undefined || !code.startsWith('MEMORY_')) {
          logger?.warn?.(`dsh-memory: memory tool ${action} failed: ${message}`)
          return { ok: false, action, error: 'the memory operation failed unexpectedly; details are in the host log' }
        }
        return {
          ok: false,
          action,
          error: message,
          code,
          ...(typeof error?.rolledBack === 'boolean' ? { rolledBack: error.rolledBack } : {}),
          ...(typeof error?.rollbackError === 'string' ? { rollbackError: error.rollbackError } : {}),
          ...(Array.isArray(error?.remaining) && error.remaining.length > 0 ? { remaining: error.remaining } : {}),
        }
      }
      if (result?.ok === true && (action === 'add' || action === 'update' || action === 'discard') && typeof onMutated === 'function') {
        try {
          // Maintenance runs after the write is committed and never blocks or
          // changes the tool result; failures are logged by the scheduler.
          onMutated(memory, result && typeof result.file === 'string' ? { excludeTargets: [{ scope: result.scope, file: result.file }] } : {})
        } catch (error) {
          logger?.warn?.(`dsh-memory: consolidation scheduling failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return result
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
        updated: meta.updated ?? null,
      })
    }
  }
  return { ok: true, action: 'list', scope: scope ?? 'all', status, entries }
}

async function actionRead({ memory, args }) {
  const file = memoryFileName(args.file)
  const scope = optionalScope(args.scope)
  const found = await findEntry(memory, file, scope)
  const { entry } = found
  const meta = entry.meta ?? {}
  const result = {
    ok: true,
    action: 'read',
    file,
    scope: found.scope,
    title: meta.title ?? null,
    description: meta.description ?? null,
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    body: entry.body ?? '',
  }
  if (args.related === true) {
    const entriesByScope = await entriesFor(memory)
    const graph = buildGraph({ userEntries: entriesByScope.user, projectEntries: entriesByScope.project })
    const node = graph.nodes?.find((candidate) => candidate.scope === found.scope && candidate.file === file)
    const neighbors = node === undefined ? { outLinks: [], backlinks: [], sameTag: [] } : (neighborsFor(graph, node.id) ?? {})
    const names = (items) => (Array.isArray(items) ? items : [])
      .map((item) => ({ file: item.file, scope: item.scope, name: item.name, title: item.title }))
    result.related = {
      links: names(neighbors.outLinks),
      backlinks: names(neighbors.backlinks),
      sameTag: names(neighbors.sameTag),
    }
  }
  return result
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
  const storedBody = normalizeBody(body)
  if (storedBody.length === 0) throw argument('body must contain at least one non-empty line')
  if (storedBody.length > limits.bodyChars) {
    throw memoryError('MEMORY_BUDGET', `memory body would exceed the per-memory budget: ${storedBody.length}/${limits.bodyChars} characters; shorten it or split into linked memories`)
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
  const nextEntries = withEntry(budgetEntries, scope, { file, meta, body: storedBody, valid: true, revision: '' })
  assertIndexBudget(nextEntries, limits, 'add')
  const content = renderMemoryFile(meta, storedBody)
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

async function actionUpdate(options) {
  return retryStale(() => actionUpdateOnce(options))
}

async function actionUpdateOnce({ memory, args, limits, registry }) {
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

  const effectiveBody = normalizeBody(nextBody ?? entry.body ?? '')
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
  patch.expectedRevision = entry.revision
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
  const entriesByScope = await entriesFor(memory)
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
      results.push({
        scope: target.scope,
        file: entry.file,
        name: meta.name ?? null,
        description: meta.description ?? null,
        tags,
      })
    }
  }
  return { ok: true, action: 'search', count: results.length, results }
}

async function actionDiscard(options) {
  return retryStale(() => actionDiscardOnce(options))
}

async function actionDiscardOnce({ memory, args, registry }) {
  const file = memoryFileName(args.file)
  if (isAlwaysOnFile(file)) {
    throw argument('always-on rules cannot be discarded; edit the rule lines with update or delete them in the settings UI')
  }
  const scope = optionalScope(args.scope)
  const found = await findEntry(memory, file, scope)
  if (found.entry.meta?.layer === 'always-on') {
    throw argument('always-on rules cannot be discarded; edit the rule lines with update or delete them in the settings UI')
  }
  if (found.entry.meta?.status === 'invalid') {
    return {
      ok: true,
      action: 'discard',
      file,
      scope: found.scope,
      revision: found.entry.revision,
      status: 'invalid',
      entry: found.entry,
      alreadyInvalid: true,
    }
  }
  const updated = await found.store.setStatus(file, 'invalid', found.entry.revision)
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


/* ------------------------------------------------------------------ helpers */

/** A concurrent edit invalidates our private revision; redo from a fresh read. */
async function retryStale(task, attempts = 4) {
  let last
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await task()
    } catch (error) {
      if (error?.code !== 'MEMORY_STALE') throw error
      last = error
    }
  }
  throw last
}

function renderResult(value) {
  const action = typeof value?.action === 'string' ? value.action : ''
  if (value === null || typeof value !== 'object' || value.ok === false) {
    const message = typeof value?.error === 'string' && value.error.length > 0 ? value.error : 'the operation failed'
    return `memory ${action} failed: ${message}`
  }
  switch (action) {
    case 'read': {
      const scope = value.scope === 'user' ? '[user] ' : ''
      const file = typeof value.file === 'string' ? value.file : ''
      const lines = [`${scope}${file}`]
      if (typeof value.title === 'string' && value.title.length > 0) lines.push(value.title)
      if (typeof value.description === 'string' && value.description.length > 0) lines.push(value.description)
      if (Array.isArray(value.tags) && value.tags.length > 0) lines.push('tags: ' + value.tags.join(', '))
      lines.push('', String(value.body ?? ''))
      if (value.related && typeof value.related === 'object') {
        for (const [label, key] of [['links', 'links'], ['backlinks', 'backlinks'], ['same tag', 'sameTag']]) {
          const names = (Array.isArray(value.related[key]) ? value.related[key] : [])
            .map((item) => entryReference(item))
            .filter(Boolean)
          if (names.length > 0) lines.push('', `${label}: ${names.join(', ')}`)
        }
      }
      return lines.join('\n')
    }
    case 'list': {
      const entries = Array.isArray(value.entries) ? value.entries : []
      if (entries.length === 0) return 'no memories found'
      return entries.map((entry) => entryLine(entry, false, value.status !== 'active')).join('\n')
    }
    case 'search': {
      const results = Array.isArray(value.results) ? value.results : []
      if (results.length === 0) return 'no memories found'
      return results.map((entry) => entryLine(entry, false, false)).join('\n')
    }
    case 'add':
    case 'update': {
      const verb = action === 'add' ? 'added' : 'updated'
      const line = `${verb} ${entryLine(value, true)}`
      const superseded = value.superseded && typeof value.superseded === 'object'
        ? `; marked ${entryReference(value.superseded)} invalid`
        : ''
      return line + superseded
    }
    case 'discard': {
      const verb = value.alreadyInvalid === true ? 'already discarded' : 'discarded'
      return `${verb} ${entryLine(value, true)}`
    }
    default:
      return typeof value.summary === 'string' ? value.summary : `${action || 'memory'} completed`
  }
}

function entryReference(entry) {
  if (entry === null || typeof entry !== 'object') return ''
  const name = typeof entry.name === 'string' && entry.name.length > 0
    ? entry.name
    : (typeof entry.file === 'string' ? entry.file.replace(/\.md$/i, '') : '')
  if (!name) return ''
  return entry.scope === 'user' ? `[user] ${name}` : name
}

function entryLine(entry, includeFile, showStatus) {
  const scope = entry?.scope === 'user' ? '[user] ' : ''
  const file = typeof entry?.file === 'string' ? entry.file : ''
  const name = typeof entry?.name === 'string' && entry.name.length > 0
    ? entry.name
    : file.replace(/\.md$/i, '')
  const identity = includeFile ? file : name
  const head = identity ? `${scope}${identity}` : scope.trim()
  const title = includeFile && typeof entry?.title === 'string' && entry.title.length > 0 ? ` — ${entry.title}` : ''
  const description = typeof entry?.description === 'string' && entry.description.length > 0 ? entry.description : ''
  const tags = Array.isArray(entry?.tags) && entry.tags.length > 0 ? entry.tags.map((tag) => `#${tag}`).join(' ') : ''
  const details = [description, tags].filter(Boolean).join(' ')
  const status = showStatus && entry?.status === 'invalid' ? ' (invalid)' : ''
  return [head + title, details].filter(Boolean).join(' — ') + status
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
