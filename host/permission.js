/**
 * Memory write permission, the MEMORY.md guard, and index maintenance after a
 * direct `write`, `edit`, or `apply_patch` call.
 *
 *  - `tools/pre-execute` widens a write/edit/apply_patch whose every target is
 *    a safe direct `.md` child inside a memory root to `{ kind: 'allow' }` when
 *    `allowMemoryWrites` is on; every other call falls through to `next()`.
 *  - `tools.guard` denies a direct write to `MEMORY.md` (case-insensitive),
 *    including through apply_patch targets.
 *  - `tools/post-execute` rebuilds the index of every touched memory root,
 *    awaits a fresh cached prompt view, and appends budget warnings for
 *    direct writes that cannot be rejected up front.
 *
 * Paths are resolved through their nearest existing ancestor's realpath, so a
 * symlink inside a memory root cannot widen a write to a file outside it.
 * Relative targets resolve against the session's live working directory
 * (matching DSH fs tools) and fall back to the immutable header cwd.
 *
 * @module dsh-memory/host/permission
 */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import { ALWAYS_ON_FILE, MEMORY_INDEX_NAME, limitsFor } from '../src/constants.js'
import { isSafeMemoryFile } from '../src/paths.js'
import {
  alwaysOnBudgetUsage,
  budgetSummary,
  indexBudgetUsage,
} from './budget.js'
import { currentWorkingDirectory, resolveWorkingDirectory } from './cwd.js'

const INDEX_LOWER = MEMORY_INDEX_NAME.toLowerCase()
const UNRESOLVED_TARGET_MESSAGE = 'memory target path is nested too deeply to resolve safely; use a direct .md child of the memory root.'

/**
 * @param {object} exec a ToolExecution
 * @returns {string | undefined} the raw file path argument of a write/edit call
 */
export function memoryWriteTarget(exec) {
  if (exec?.name !== 'write' && exec?.name !== 'edit') return undefined
  const args = exec.arguments
  if (typeof args !== 'object' || args === null) return undefined
  const filePath = args.file_path ?? args.filePath ?? args.path
  return typeof filePath === 'string' && filePath.length > 0 ? filePath : undefined
}

/**
 * Every path a `write`/`edit`/`apply_patch` call may touch. For apply_patch,
 * this reads the patch headers only (Add/Update/Delete File plus the Move to
 * destination), which is enough for the policy and maintenance hooks without
 * applying anything.
 * @param {object} exec
 * @returns {string[]}
 */
export function memoryWriteTargets(exec) {
  if (exec?.name === 'write' || exec?.name === 'edit') {
    const target = memoryWriteTarget(exec)
    return target === undefined ? [] : [target]
  }
  if (exec?.name === 'apply_patch') {
    const input = exec.arguments?.input ?? exec.arguments?.patch
    return parseApplyPatchTargets(input)
  }
  return []
}

/**
 * Extract every file path named by a patch: `*** Add File:`, `*** Update File:`,
 * `*** Delete File:` and `*** Move to:` headers. Added lines are prefixed with
 * `+`, so they cannot be mistaken for a header.
 * @param {unknown} input
 * @returns {string[]}
 */
export function parseApplyPatchTargets(input) {
  if (typeof input !== 'string') return []
  const targets = []
  const header = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/u
  for (const line of input.split(/\r?\n/u)) {
    const match = header.exec(line)
    if (match !== null) targets.push(match[1])
  }
  return targets
}

/**
 * Install the write policy for the lifetime of `ctx`.
 * @param {{ctx: object, registry: import('./context.js').MemoryContextRegistry, config: Record<string, unknown>, logger?: {warn: (message: string) => void}, workingDirectory?: object, getWorkingDirectory?: () => object | undefined}} options
 */
export function installMemoryWritePermission({ ctx, registry, config, logger, workingDirectory, getWorkingDirectory, onMemoryWritten }) {
  const allowWrites = config.allowMemoryWrites !== false
  const cwdOptions = { ctx, workingDirectory, getWorkingDirectory }
  // A guard cannot await, so the cwd ensured by pre/post-execute is cached for
  // the same execution object and, as a last resort, for the same agent.
  const execCwds = new WeakMap()
  const agentCwds = new WeakMap()
  const rememberCwd = (exec, cwd) => {
    if (exec !== null && typeof exec === 'object') execCwds.set(exec, cwd)
    const agent = exec?.agent
    if (agent !== null && typeof agent === 'object') agentCwds.set(agent, cwd)
    const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
    if (typeof sessionId === 'string' && typeof registry.noteWorkingDirectory === 'function') {
      registry.noteWorkingDirectory(sessionId, cwd)
    }
  }

  if (allowWrites) {
    ctx.on('tools/pre-execute', async (exec, next) => {
      const targets = memoryWriteTargets(exec)
      if (targets.length === 0) return next()
      const roots = rootsFor(registry, exec)
      if (roots.length === 0) return next()
      const cwd = await resolveWorkingDirectory(exec?.agent, exec?.signal, cwdOptions)
      rememberCwd(exec, cwd)
      for (const target of targets) {
        let matched = false
        for (const root of roots) {
          const hit = resolveTargetInRoot(target, root.rootDir, cwd)
          if (hit === undefined) continue
          // A path too deep to resolve is never widened to allow.
          if (hit.unresolved === true) return next()
          matched = true
          // Widen only when every target is a safe memory file, never the
          // host-owned index and never a plain .md outside the roots.
          if (hit.kind !== 'memory') return next()
        }
        if (!matched) return next()
      }
      return { kind: 'allow' }
    })
  }

  ctx.effect(() => ctx.tools.guard((exec) => {
    const targets = memoryWriteTargets(exec)
    if (targets.length === 0) return undefined
    const roots = rootsFor(registry, exec)
    if (roots.length === 0) return undefined
    const cwd = execCwds.get(exec) ?? currentWorkingDirectory(exec?.agent, cwdOptions, agentCwds.get(exec?.agent))
    for (const target of targets) {
      for (const root of roots) {
        const hit = resolveTargetInRoot(target, root.rootDir, cwd)
        if (hit === undefined) continue
        if (hit.unresolved === true) return UNRESOLVED_TARGET_MESSAGE
        if (hit.kind === 'index') {
          return `${MEMORY_INDEX_NAME} is the memory index and is maintained by the memory plugin; never write to it directly. Write the memory file instead.`
        }
      }
    }
    return undefined
  }), 'dsh-memory: MEMORY.md guard')

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (result?.isError === true) return decision
    const warnings = await maintainAfterWrite({ exec, registry, config, logger, cwdOptions, rememberCwd, onMemoryWritten })
    if (warnings.length === 0 || decision?.kind !== 'accept' || Object.hasOwn(decision ?? {}, 'value')) return decision
    const existing = Array.isArray(decision.content)
      ? decision.content
      : (Array.isArray(result?.content) ? result.content : [])
    return { ...decision, content: [...existing, { type: 'text', text: warnings.join('\n') }] }
  })
}

/**
 * Resolve one target against a memory root. Returns the real destination and
 * whether it is a safe memory file or a MEMORY.md variant. The nearest
 * existing ancestor is realpath-resolved, so symlinked directories and files
 * that escape the root are rejected.
 * @param {string} target
 * @param {string} rootDir
 * @param {string} cwd
 * @returns {{absolute: string, file: string, kind: 'memory' | 'index'} | {unresolved: true} | undefined}
 */
function resolveTargetInRoot(target, rootDir, cwd) {
  if (typeof rootDir !== 'string' || rootDir.length === 0) return undefined
  const lexical = isAbsolute(target) ? resolve(target) : resolve(cwd, target)
  const absolute = realpathWithMissing(lexical)
  if (absolute === undefined) {
    // A depth overflow inside the lexical root is refused rather than treated
    // as an ordinary miss, so a deep symlink chain cannot reach MEMORY.md.
    return isInsideLexicalRoot(lexical, resolve(rootDir)) ? { unresolved: true } : undefined
  }
  const realRoot = realpathWithMissing(resolve(rootDir))
  if (realRoot === undefined) return undefined
  const rel = relative(realRoot, absolute)
  if (rel.length === 0 || rel === '.' || rel === '..' || isAbsolute(rel)) return undefined
  if (rel.startsWith(`..${sep}`)) return undefined
  if (rel.includes(sep) || rel.includes('/')) return undefined
  const base = basename(rel)
  if (base.toLowerCase() === INDEX_LOWER) return { absolute, file: rel, kind: 'index' }
  if (!isSafeMemoryFile(rel)) return undefined
  return { absolute, file: rel, kind: 'memory' }
}

/**
 * @param {string} target
 * @param {string} rootDir
 * @returns {boolean}
 */
function isInsideLexicalRoot(target, rootDir) {
  const rel = relative(rootDir, target)
  return rel.length > 0 && rel !== '.' && rel !== '..' && !isAbsolute(rel) && !rel.startsWith(`..${sep}`)
}

/**
 * realpath of a path that may not exist yet: resolve the nearest existing
 * ancestor and append the remaining segments. Returns undefined once the
 * resolution depth exceeds the limit so callers fail closed instead of
 * trusting an unresolved absolute path.
 * @param {string} absolute
 * @param {number} [depth]
 * @returns {string | undefined}
 */
function realpathWithMissing(absolute, depth = 0) {
  if (depth > 32) return undefined
  try {
    const stat = lstatSync(absolute)
    if (stat.isSymbolicLink()) {
      const link = readlinkSync(absolute)
      const target = isAbsolute(link) ? link : resolve(dirname(absolute), link)
      return realpathWithMissing(target, depth + 1)
    }
    try {
      return realpathSync(absolute)
    } catch {
      return absolute
    }
  } catch {
    // The path itself is missing; resolve its nearest existing ancestor.
  }
  const parent = resolve(absolute, '..')
  if (parent === absolute) return absolute
  const resolvedParent = realpathWithMissing(parent, depth + 1)
  if (resolvedParent === undefined) return undefined
  return resolve(resolvedParent, basename(absolute))
}

/**
 * The project root and the user root of the executing session.
 * @param {import('./context.js').MemoryContextRegistry} registry
 * @param {object} exec
 * @returns {Array<{scope: 'user' | 'project', rootDir: string, store: object, context: object}>}
 */
function rootsFor(registry, exec) {
  const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id
  const context = typeof sessionId === 'string' ? registry.get(sessionId) : undefined
  if (context === undefined) return []
  const roots = [{ scope: 'project', rootDir: context.rootDir, store: context.projectStore, context }]
  if (context.userStore !== undefined && typeof context.userRootDir === 'string') {
    roots.push({ scope: 'user', rootDir: context.userRootDir, store: context.userStore, context })
  }
  return roots
}

/**
 * Rebuild every touched root's index, await fresh prompt views, and collect
 * post-write warnings.
 * @param {{exec: object, registry: import('./context.js').MemoryContextRegistry, config: Record<string, unknown>, logger?: {warn: (message: string) => void}, cwdOptions: object, rememberCwd: (exec: object, cwd: string) => void}} options
 * @returns {Promise<string[]>}
 */
async function maintainAfterWrite({ exec, registry, config, logger, cwdOptions, rememberCwd, onMemoryWritten }) {
  const targets = memoryWriteTargets(exec)
  if (targets.length === 0) return []
  const roots = rootsFor(registry, exec)
  if (roots.length === 0) return []
  const cwd = await resolveWorkingDirectory(exec?.agent, exec?.signal, cwdOptions)
  rememberCwd(exec, cwd)
  const touchedRoots = new Map()
  const hits = []
  const seenHits = new Set()
  for (const target of targets) {
    for (const root of roots) {
      const hit = resolveTargetInRoot(target, root.rootDir, cwd)
      if (hit === undefined || hit.kind !== 'memory') continue
      touchedRoots.set(root.rootDir, root)
      const key = `${root.rootDir}\0${hit.file}`
      if (!seenHits.has(key)) {
        seenHits.add(key)
        hits.push({ root, file: hit.file })
      }
      break
    }
  }
  for (const [rootDir, root] of touchedRoots) {
    try {
      await root.store.reconcileIndex()
    } catch (error) {
      logger?.warn?.(`dsh-memory: index rebuild failed for ${rootDir}: ${describeError(error)}`)
    }
    try {
      await registry.refreshForRoot(rootDir)
    } catch (error) {
      logger?.warn?.(`dsh-memory: prompt cache refresh failed for ${rootDir}: ${describeError(error)}`)
    }
  }
  if (typeof onMemoryWritten === 'function' && touchedRoots.size > 0) {
    const first = [...touchedRoots.values()][0]
    try {
      onMemoryWritten(first.context, {
        excludeTargets: hits.map(({ root, file }) => ({ scope: root.scope, file })),
      })
    } catch (error) {
      logger?.warn?.(`dsh-memory: consolidation scheduling failed: ${describeError(error)}`)
    }
  }
  const warnings = []
  const limits = limitsFor(config)
  for (const { root, file } of hits) {
    try {
      warnings.push(...await budgetWarnings({ root, file, limits }))
    } catch (error) {
      logger?.warn?.(`dsh-memory: post-write budget check failed for ${file}: ${describeError(error)}`)
    }
  }
  return warnings
}

/**
 * Warnings for a direct write that already happened: the index, the always-on
 * layer, the written body, and the active-memory count.
 * @param {{root: {scope: 'user' | 'project', rootDir: string, store: object, context: object}, file: string, limits: object}} options
 * @returns {Promise<string[]>}
 */
async function budgetWarnings({ root, file, limits }) {
  const warnings = []
  const userStore = root.context.userStore
  const projectStore = root.context.projectStore
  const [userEntries, projectEntries] = await Promise.all([
    userStore === undefined ? Promise.resolve([]) : userStore.listEntries({ includeInvalid: true }),
    projectStore === undefined ? Promise.resolve([]) : projectStore.listEntries({ includeInvalid: true }),
  ])
  const entriesByScope = { user: userEntries, project: projectEntries }
  const index = indexBudgetUsage(entriesByScope, limits.index)
  if (index.overBudget) {
    warnings.push(`memory: the merged index is over budget after writing ${file} (${budgetSummary('index', index)}). Merge or discard memories before adding more.`)
  }

  if (file === ALWAYS_ON_FILE) {
    const rules = await root.store.alwaysOnRules().catch(() => [])
    const usage = alwaysOnBudgetUsage(Array.isArray(rules) ? rules : [], limits.alwaysOn[root.scope])
    if (usage.overBudget) {
      warnings.push(`memory: the ${root.scope} always-on layer is over budget after editing ${file} (${budgetSummary('always-on', usage)}). Merge or delete rules before adding more.`)
    }
    return warnings
  }

  let entry
  try {
    entry = await root.store.readFile(file)
  } catch {
    return warnings
  }
  if (entry.valid === false) return warnings
  if (entry.meta?.layer === 'on-file' && entry.meta?.status === 'active') {
    if (typeof entry.body === 'string' && entry.body.length > limits.bodyChars) {
      warnings.push(`memory: ${file} body is ${entry.body.length}/${limits.bodyChars} characters, over the per-memory budget.`)
    }
    const activeCount = (entriesByScope[root.scope] ?? []).filter((candidate) => candidate.valid !== false
      && candidate.meta?.status === 'active'
      && candidate.meta?.layer === 'on-file').length
    if (activeCount > limits.maxActivePerScope) {
      warnings.push(`memory: ${root.scope} has ${activeCount}/${limits.maxActivePerScope} active on-file memories. Merge or discard some before adding more.`)
    }
  }
  return warnings
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}
