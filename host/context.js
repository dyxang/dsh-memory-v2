/**
 * Per-agent memory context: resolves one agent's project memory root and
 * keeps a short-TTL cached prompt view for the synchronous system-prompt
 * providers.
 *
 * @module dsh-memory/host/context
 */

import { MemoryStore } from '../src/store.js'
import {
  resolveProjectMemoryRoot,
  resolveStorageRoot,
  resolveUserMemoryRoot,
} from '../src/paths.js'
import { formatPromptView } from '../src/layers.js'
import { limitsFor } from '../src/constants.js'
import { nonEmptyLines } from '../src/format.js'
import { workingDirectoryService } from './cwd.js'

/** How long a cached prompt view may be served before a background refresh. */
const PROMPT_TTL_MS = 5_000

/**
 * @typedef {object} AgentMemoryContextOptions
 * @property {string} rootDir project memory root
 * @property {string} [userRootDir] cross-project user memory root
 * @property {string} sessionId
 * @property {string} cwd
 * @property {string} [workspaceId]
 * @property {object} [session] the live session, for reading the current working directory
 * @property {Record<string, unknown>} [config] needed for limit lookup
 * @property {{injectRules?: boolean, injectIndex?: boolean}} [promptFlags] which layers the injected view carries
 */

export class AgentMemoryContext {
  /**
   * @param {AgentMemoryContextOptions} options
   */
  constructor({ rootDir, userRootDir, sessionId, cwd, workspaceId, session, config, promptFlags }) {
    this.rootDir = rootDir
    this.userRootDir = typeof userRootDir === 'string' && userRootDir.length > 0 ? userRootDir : undefined
    this.sessionId = sessionId
    this.cwd = cwd
    this.workspaceId = workspaceId
    this.session = session
    this.config = config
    this.promptFlags = normalizePromptFlags(promptFlags, config)
    this.projectStore = new MemoryStore({ rootDir, scope: 'project', sessionId })
    this.userStore = this.userRootDir === undefined
      ? undefined
      : new MemoryStore({ rootDir: this.userRootDir, scope: 'user', sessionId })
    this.promptCache = { text: '', at: 0, loading: false, generation: 0 }
  }

  /** Clear the cached view and cancel any in-flight refresh's write-back. */
  invalidate() {
    this.promptCache.generation += 1
    this.promptCache.text = ''
    this.promptCache.at = 0
  }

  /**
   * The cached prompt view. A stale cache triggers a background refresh and
   * returns the previous copy synchronously, because prompt providers are
   * synchronous.
   * @param {{ alwaysOn: Record<string, {lines: number, chars: number}>, index: {lines: number, chars: number}, bodyChars: number, maxActivePerScope: number }} [limits]
   * @returns {string}
   */
  promptView(limits) {
    const now = Date.now()
    if (now - this.promptCache.at > PROMPT_TTL_MS && !this.promptCache.loading) {
      this.promptCache.loading = true
      const generation = this.promptCache.generation
      void this.readPromptView(limits ?? limitsFor(this.config))
        .then((text) => {
          if (generation !== this.promptCache.generation) return
          this.promptCache.text = text
          this.promptCache.at = Date.now()
        })
        .catch(() => { /* a failed refresh keeps the previous copy */ })
        .finally(() => { this.promptCache.loading = false })
    }
    return this.promptCache.text
  }

  /**
   * Rebuild the cached prompt view and await it.
   * @param {object} [limits]
   * @returns {Promise<string>}
   */
  async refreshPromptView(limits) {
    const effective = limits ?? limitsFor(this.config)
    const generation = this.promptCache.generation
    try {
      const text = await this.readPromptView(effective)
      if (generation !== this.promptCache.generation) {
        // A write invalidated the cache while this read was in flight: never
        // restore the older view over the cleared one.
        this.promptCache.at = 0
        return this.promptCache.text
      }
      this.promptCache.text = text
      this.promptCache.at = Date.now()
      return text
    } catch {
      return this.promptCache.text
    }
  }

  /**
   * Build the layered prompt view from both stores.
   * @param {object} limits
   * @returns {Promise<string>}
   */
  async readPromptView(limits) {
    const [project, user] = await Promise.all([
      this.sourceFor(this.projectStore),
      this.userStore === undefined
        ? Promise.resolve({ alwaysOnRules: [], indexLines: [] })
        : this.sourceFor(this.userStore),
    ])
    return formatPromptView({
      user,
      project,
      limits,
      includeRules: this.promptFlags.injectRules,
      includeIndex: this.promptFlags.injectIndex,
    })
  }

  /**
   * @param {MemoryStore} store
   * @returns {Promise<{alwaysOnRules: string[], indexLines: string[]}>}
   */
  async sourceFor(store) {
    const [rules, indexText] = await Promise.all([
      store.alwaysOnRules().catch(() => []),
      store.readIndex().catch(() => ''),
    ])
    return {
      alwaysOnRules: Array.isArray(rules) ? rules : [],
      indexLines: nonEmptyLines(typeof indexText === 'string' ? indexText : '').map((line) => line.trim()),
    }
  }
}

/**
 * Owns the storage root and every agent's memory context.
 */
export class MemoryContextRegistry {
  /**
   * @param {{config: Record<string, unknown>, env?: Record<string, string | undefined>, logger?: {warn: (message: string) => void}, promptFlags?: {injectRules?: boolean, injectIndex?: boolean}, workingDirectory?: object, getWorkingDirectory?: () => object | undefined}} options
   */
  constructor({ config, env = process.env, logger, promptFlags, workingDirectory, getWorkingDirectory }) {
    this.config = config
    this.logger = logger
    this.promptFlags = normalizePromptFlags(promptFlags, config)
    this.workingDirectory = workingDirectory
    this.getWorkingDirectory = getWorkingDirectory
    this.storageRoot = resolveStorageRoot(config, env)
    this.userRootDir = resolveUserMemoryRoot({ storageRoot: this.storageRoot })
    /** @type {Map<string, AgentMemoryContext>} */
    this.contexts = new Map()
    /** @type {Map<string, {promise: Promise<AgentMemoryContext>, token: {canceled: boolean}}>} */
    this.pending = new Map()
    /** Latest working directory observed for a session, e.g. from a write hook. */
    this.liveCwds = new Map()
    /** Memory roots whose index was already rebuilt by this process. */
    this.reconciled = new Set()
  }

  /**
   * Resolve, cache, and warm one agent's memory context.
   * @param {{session?: {id?: string, header?: {cwd?: string}}, id?: string, ctx?: unknown}} agent
   * @param {{resolveByPath?: (path: string) => Promise<{id?: string} | undefined>}} [workspaceRegistry]
   * @returns {Promise<AgentMemoryContext>}
   */
  async contextFor(agent, workspaceRegistry) {
    const sessionId = agent?.session?.id ?? agent?.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      const error = new Error('agent has no session id')
      error.code = 'MEMORY_ARGUMENT'
      throw error
    }
    const cached = this.contexts.get(sessionId)
    if (cached !== undefined) return cached
    const inFlight = this.pending.get(sessionId)
    if (inFlight !== undefined) return inFlight.promise
    const token = { canceled: false }
    const promise = this.resolveContext(sessionId, agent, workspaceRegistry, token)
    this.pending.set(sessionId, { promise, token })
    try {
      return await promise
    } finally {
      const current = this.pending.get(sessionId)
      if (current?.token === token) this.pending.delete(sessionId)
    }
  }

  /**
   * @param {string} sessionId
   * @param {{session?: {header?: {cwd?: string}}}} agent
   * @param {{resolveByPath?: (path: string) => Promise<{id?: string} | undefined>}} [workspaceRegistry]
   * @param {{canceled: boolean}} [token]
   * @returns {Promise<AgentMemoryContext>}
   */
  async resolveContext(sessionId, agent, workspaceRegistry, token = { canceled: false }) {
    // The project memory root is keyed to the session's original workspace
    // identity, which the immutable session header retains even after a host
    // `workingDirectory.set` move. Relative file paths resolve against the
    // live working directory in the write hooks instead. A session without a
    // header cwd may still have a committed working directory.
    let cwd = nonBlank(agent?.session?.header?.cwd)
    if (cwd === undefined) {
      const service = workingDirectoryService({ workingDirectory: this.workingDirectory, getWorkingDirectory: this.getWorkingDirectory })
      if (service !== undefined && typeof service.get === 'function' && agent?.session !== undefined && agent?.session !== null) {
        try {
          cwd = nonBlank(service.get(agent.session))
        } catch {
          cwd = undefined
        }
      }
    }
    if (cwd === undefined) cwd = process.cwd()
    this.liveCwds.set(sessionId, cwd)
    let workspaceId
    try {
      const workspace = await workspaceRegistry?.resolveByPath?.(cwd)
      workspaceId = typeof workspace?.id === 'string' && workspace.id.length > 0 ? workspace.id : undefined
    } catch {
      workspaceId = undefined
    }
    if (token.canceled) throw canceledError()
    const rootDir = resolveProjectMemoryRoot({
      storageRoot: this.storageRoot,
      workspacePath: cwd,
      workspaceId,
    })
    const context = new AgentMemoryContext({
      rootDir,
      userRootDir: this.userRootDir,
      sessionId,
      cwd,
      workspaceId,
      session: agent?.session,
      config: this.config,
      promptFlags: this.promptFlags,
    })
    this.contexts.set(sessionId, context)
    if (context.userStore !== undefined) await this.ensureAndReconcile(context.userStore, this.userRootDir)
    if (token.canceled) throw canceledError()
    await this.ensureAndReconcile(context.projectStore, rootDir)
    if (token.canceled) throw canceledError()
    await context.refreshPromptView(limitsFor(this.config))
    if (token.canceled) throw canceledError()
    return context
  }

  /**
   * Create a root when needed and rebuild its index once per process.
   * @param {MemoryStore} store
   * @param {string} rootDir
   */
  async ensureAndReconcile(store, rootDir) {
    try {
      await store.ensureRoot()
    } catch (error) {
      this.logger?.warn?.(`dsh-memory: cannot create memory root ${rootDir}: ${describeError(error)}`)
      return
    }
    if (this.reconciled.has(rootDir)) return
    this.reconciled.add(rootDir)
    try {
      await store.reconcileIndex()
    } catch (error) {
      this.reconciled.delete(rootDir)
      this.logger?.warn?.(`dsh-memory: index rebuild failed for ${rootDir}: ${describeError(error)}`)
    }
  }

  /**
   * @param {string} sessionId
   * @returns {AgentMemoryContext | undefined}
   */
  get(sessionId) {
    return this.contexts.get(sessionId)
  }

  /**
   * @param {string} sessionId
   */
  drop(sessionId) {
    const pending = this.pending.get(sessionId)
    if (pending !== undefined) pending.token.canceled = true
    this.pending.delete(sessionId)
    this.contexts.delete(sessionId)
    this.liveCwds.delete(sessionId)
  }

  /**
   * Record the working directory a write hook just resolved for a session.
   * @param {string} sessionId
   * @param {string} cwd
   */
  noteWorkingDirectory(sessionId, cwd) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    const value = nonBlank(cwd)
    if (value !== undefined) this.liveCwds.set(sessionId, value)
  }

  /**
   * The live working directory of a session: the working-directory service's
   * committed directory when available, otherwise the last ensured value.
   * @param {string} sessionId
   * @returns {string | undefined}
   */
  liveWorkingDirectory(sessionId) {
    const context = this.contexts.get(sessionId)
    if (context === undefined) return undefined
    const service = workingDirectoryService({ workingDirectory: this.workingDirectory, getWorkingDirectory: this.getWorkingDirectory })
    if (service !== undefined && typeof service.get === 'function' && context.session !== undefined && context.session !== null) {
      try {
        const cwd = service.get(context.session)
        const value = nonBlank(cwd)
        if (value !== undefined) return value
      } catch {
        /* fall back to the last ensured directory */
      }
    }
    return this.liveCwds.get(sessionId)
  }

  /**
   * Every workspace path known to this process, including live working
   * directories that differ from a session's original project.
   * @returns {string[]}
   */
  knownWorkingPaths() {
    const paths = new Set()
    for (const sessionId of this.contexts.keys()) {
      const context = this.contexts.get(sessionId)
      const base = nonBlank(context?.cwd)
      if (base !== undefined) paths.add(base)
      const live = this.liveWorkingDirectory(sessionId)
      if (live !== undefined) paths.add(live)
    }
    for (const cwd of this.liveCwds.values()) {
      const value = nonBlank(cwd)
      if (value !== undefined) paths.add(value)
    }
    return [...paths]
  }

  /** @returns {Array<{sessionId: string, context: AgentMemoryContext}>} */
  listContexts() {
    return [...this.contexts.entries()].map(([sessionId, context]) => ({ sessionId, context }))
  }

  /**
   * Rebuild every context that reads this root, then await the fresh views.
   * Writes call this instead of invalidating a single cache so the next
   * synchronous prompt read already sees the new memory.
   * @param {string} rootDir
   * @returns {Promise<void>}
   */
  async refreshForRoot(rootDir) {
    const pending = []
    for (const context of this.contexts.values()) {
      if (context.rootDir !== rootDir && context.userRootDir !== rootDir) continue
      context.invalidate()
      pending.push(context.refreshPromptView(limitsFor(this.config)))
    }
    await Promise.all(pending)
  }

  /** Drop every cached prompt view, keeping the contexts themselves. */
  invalidateAll() {
    for (const context of this.contexts.values()) context.invalidate()
  }

  /** Drop every cached context and cancel pending resolutions. */
  dispose() {
    for (const entry of this.pending.values()) entry.token.canceled = true
    this.contexts.clear()
    this.pending.clear()
    this.liveCwds.clear()
    this.reconciled.clear()
  }
}

/**
 * @param {{injectRules?: boolean, injectIndex?: boolean} | undefined} promptFlags
 * @param {Record<string, unknown> | undefined} [config]
 * @returns {{injectRules: boolean, injectIndex: boolean}}
 */
function normalizePromptFlags(promptFlags, config) {
  const rules = promptFlags?.injectRules ?? config?.injectRules
  const index = promptFlags?.injectIndex ?? config?.injectIndex
  return {
    injectRules: rules !== false,
    injectIndex: index !== false,
  }
}

/**
 * @returns {Error & {code: string}}
 */
function canceledError() {
  const error = new Error('memory context resolution was canceled')
  error.code = 'MEMORY_CANCELED'
  return error
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function nonBlank(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}
