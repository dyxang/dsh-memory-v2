/**
 * UI-facing memory operations. Every method resolves a root key
 * (`user`, `project:<workspaceId>`, `session:<sessionId>`) and returns a
 * JSON-friendly `{ ok: true, ... }` or `{ ok: false, error, code? }`.
 * Unexpected storage failures propagate so the HTTP layer can answer 500.
 *
 * @module dsh-memory/host/service
 */

import { basename } from 'node:path'

import { limitsFor } from '../src/constants.js'
import { resolveProjectMemoryRoot } from '../src/paths.js'
import { MemoryStore } from '../src/store.js'
import { buildGraph, buildGraphView, neighborsFor } from '../src/graph.js'
import { auditMemory } from '../src/audit.js'
import { buildMaintenancePrompt, buildMaintenanceRepairPrompt, parseMaintenanceResponse } from '../src/prompt.js'
import { applyProposal } from '../src/maintenance.js'
import { planConsolidation, applyConsolidationOperation, evidenceHash, rewriteArchivedLinks } from '../src/consolidate.js'
import { isAlwaysOnFile, isSafeMemoryFile } from '../src/paths.js'
import { ALWAYS_ON_FILE, SCOPES } from '../src/constants.js'
import { isMetaTrue } from '../src/format.js'
import { memoryError, combinedIndexUsage } from './budget.js'
import { MaintenanceModelSettings } from './model-settings.js'

const PLAN_TTL_MS = 60 * 60 * 1000
const MAX_PLANS = 20

/**
 * Main directory of a workspace: DSH 0.4 stores it in the environments table
 * behind `defaultEnvironmentId`; older registries still carry `path`.
 */
function workspaceDirectory(workspaceRegistry, workspace) {
  const environments = workspaceRegistry?.environments
  const environmentId = workspace?.defaultEnvironmentId
  if (environments !== undefined && typeof environments.mainDirectory === 'function' && typeof environmentId === 'string') {
    try {
      const directory = environments.mainDirectory(environmentId)
      if (typeof directory === 'string' && directory.length > 0) return directory
    } catch {
      // An environment that was removed is handled like a workspace without a directory.
    }
  }
  return typeof workspace?.path === 'string' && workspace.path.length > 0 ? workspace.path : undefined
}

function recordConsolidationLinks(linkMap, operation) {
  if (!operation?.create?.meta?.name) return
  for (const target of operation.targets ?? []) {
    if (typeof target?.name === 'string' && target.name !== '') {
      linkMap.set(target.name, operation.create.meta.name)
    }
  }
}

export class MemoryService {
  /**
   * @param {{config: Record<string, unknown>, registry: import('./context.js').MemoryContextRegistry, logger?: {warn: (message: string) => void}, getWorkspaceRegistry?: () => unknown}} options
   */
  constructor({ config, registry, logger, getWorkspaceRegistry }) {
    this.config = config
    this.registry = registry
    this.logger = logger
    this.getWorkspaceRegistry = typeof getWorkspaceRegistry === 'function' ? getWorkspaceRegistry : () => undefined
    this.llm = undefined
    this.agentDefaultModel = undefined
    /** @type {Map<string, {planId: string, root: string, proposals: Array<object>, createdAt: number}>} */
    this.plans = new Map()
    this.planSeq = 0
    /** @type {Map<string, {planId: string, root: string, operations: Array<object>, createdAt: number}>} */
    this.consolidationPlans = new Map()
    this.consolidationPlanSeq = 0
    /** @type {Map<string, Promise<void>>} */
    this.autoConsolidationRuns = new Map()
    /** @type {Map<string, { excludeKeys: Set<string>, trigger: string }>} */
    this.autoConsolidationPending = new Map()
    this.modelSettings = new MaintenanceModelSettings({
      storageRoot: registry.storageRoot,
      config,
      getLlm: () => this.llm,
      getDefaultModel: () => this.agentDefaultModel,
      logger,
    })
  }

  /**
   * @param {{llm?: unknown, agentDefaultModel?: unknown}} services
   */
  setLlm({ llm, agentDefaultModel }) {
    this.llm = llm
    this.agentDefaultModel = agentDefaultModel
  }

  clearLlm() {
    this.llm = undefined
    this.agentDefaultModel = undefined
  }

  /* ------------------------------------------------------------------ status */

  async status() {
    return this._guard('status', async () => {
      const roots = [{
        key: 'user',
        scope: 'user',
        rootDir: this.registry.userRootDir,
        label: 'User',
      }]
      const seen = new Set(['user'])
      const workspaceRegistry = this._workspaceRegistry()
      let workspaces = []
      try {
        workspaces = workspaceRegistry?.list?.() ?? []
      } catch {
        workspaces = []
      }
      for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
        const id = typeof workspace?.id === 'string' ? workspace.id : undefined
        if (id === undefined) continue
        const key = `project:${id}`
        if (seen.has(key)) continue
        const workspacePath = workspaceDirectory(workspaceRegistry, workspace) ?? id
        const rootDir = resolveProjectMemoryRoot({
          storageRoot: this.registry.storageRoot,
          workspacePath,
          workspaceId: id,
        })
        roots.push({
          key,
          scope: 'project',
          rootDir,
          label: workspace.title || basename(workspacePath) || id,
        })
        seen.add(key)
      }
      for (const { sessionId, context } of this.registry.listContexts()) {
        const key = `session:${sessionId}`
        if (seen.has(key)) continue
        roots.push({ key, scope: 'project', rootDir: context.rootDir, label: `Session ${sessionId}` })
        seen.add(key)
      }
      return { ok: true, storageRoot: this.registry.storageRoot, roots }
    })
  }

  /* ------------------------------------------------------------------- files */

  async listFiles(rootKey) {
    return this._guard('list files', async () => {
      const desc = await this._prepared(rootKey)
      const store = this._targetStore(desc)
      const entries = await store.listEntries({ includeInvalid: true })
      const usage = await store.usage()
      return {
        ok: true,
        root: desc.key,
        scope: desc.scope,
        entries: entries.map((entry) => ({ ...entry, scope: desc.scope })),
        usage: { ...usage, mergedIndex: await this._mergedIndexUsage(desc, store, usage) },
        limits: limitsFor(this.config),
      }
    })
  }

  async readFile(rootKey, file) {
    return this._guard('read file', async () => {
      const desc = await this._prepared(rootKey)
      const name = validFile(file)
      const store = this._targetStore(desc)
      const entry = await store.readFile(name)
      const entriesByScope = await this._entriesFor(desc)
      const graph = buildGraph({ userEntries: entriesByScope.user, projectEntries: entriesByScope.project })
      const node = graph.nodes?.find((candidate) => candidate.scope === desc.scope && candidate.file === name)
      const neighbors = node === undefined ? undefined : neighborsFor(graph, node.id)
      const bodyLines = entry.body === '' ? [] : entry.body.split('\n').map((text, index) => ({ index, text }))
      return {
        ok: true,
        root: desc.key,
        scope: desc.scope,
        file: name,
        content: entry.content,
        meta: entry.meta,
        body: entry.body,
        bodyLines,
        revision: entry.revision,
        valid: entry.valid !== false,
        errors: entry.errors ?? [],
        links: neighbors?.outLinks ?? [],
        backlinks: neighbors?.backlinks ?? [],
        neighbors: {
          outLinks: neighbors?.outLinks ?? [],
          backlinks: neighbors?.backlinks ?? [],
          sameTag: neighbors?.sameTag ?? [],
          totals: neighbors?.totals ?? {},
        },
      }
    })
  }

  async updateFile(rootKey, input = {}) {
    return this._guard('update file', async () => {
      const desc = await this._prepared(rootKey)
      const name = validFile(input.file)
      const store = this._targetStore(desc)
      const patch = {}
      if (input.body !== undefined) {
        if (typeof input.body !== 'string') throw memoryError('MEMORY_ARGUMENT', 'body must be a string')
        patch.body = input.body
      }
      for (const field of ['title', 'description']) {
        if (input[field] !== undefined) {
          if (typeof input[field] !== 'string' || input[field].trim().length === 0) {
            throw memoryError('MEMORY_ARGUMENT', `${field} must be a non-empty string`)
          }
          patch[field] = input[field].trim()
        }
      }
      if (input.tags !== undefined) {
        if (!Array.isArray(input.tags) || input.tags.length === 0) {
          throw memoryError('MEMORY_ARGUMENT', 'tags must be a non-empty array')
        }
        patch.tags = input.tags.map((tag) => {
          if (typeof tag !== 'string') throw memoryError('MEMORY_ARGUMENT', 'every tag must be a string')
          return tag.trim()
        })
      }
      const expected = expectedRevision(input)
      if (expected !== undefined) patch.expectedRevision = expected
      if (Object.keys(patch).length === 0 || (Object.keys(patch).length === 1 && expected !== undefined)) {
        throw memoryError('MEMORY_ARGUMENT', 'nothing to update')
      }
      const updated = await store.updateFile(name, patch)
      await this._reconcile(desc)
      return {
        ok: true,
        root: desc.key,
        scope: desc.scope,
        file: name,
        revision: updated.revision,
        entry: updated,
        usage: await store.usage(),
      }
    })
  }

  async lineDelete(rootKey, file, line, expectedRevisionInput) {
    return this._guard('delete line', async () => {
      const desc = await this._prepared(rootKey)
      const name = validFile(file)
      const index = typeof line === 'number'
        ? line
        : (typeof line === 'string' && /^\d+$/u.test(line.trim()) ? Number(line.trim()) : Number.NaN)
      if (!Number.isInteger(index) || index < 0) {
        throw memoryError('MEMORY_ARGUMENT', 'line must be a non-negative integer')
      }
      const store = this._targetStore(desc)
      const expected = expectedRevisionInput === undefined || expectedRevisionInput === null || expectedRevisionInput === ''
        ? undefined
        : String(expectedRevisionInput)
      const updated = await store.deleteLine(name, index, expected)
      await this._reconcile(desc)
      return {
        ok: true,
        root: desc.key,
        scope: desc.scope,
        file: name,
        revision: updated.revision,
        entry: updated,
        usage: await store.usage(),
      }
    })
  }

  async discard(rootKey, file, expectedRevisionInput) {
    return this._guard('discard file', async () => {
      const desc = await this._prepared(rootKey)
      const name = validFile(file)
      if (isAlwaysOnFile(name)) {
        throw memoryError('MEMORY_ARGUMENT', 'always-on rules cannot be discarded; delete rule lines instead')
      }
      const store = this._targetStore(desc)
      const expected = expectedRevisionInput === undefined || expectedRevisionInput === null || expectedRevisionInput === ''
        ? undefined
        : String(expectedRevisionInput)
      const updated = await store.setStatus(name, 'invalid', expected)
      await this._reconcile(desc)
      return {
        ok: true,
        root: desc.key,
        scope: desc.scope,
        file: name,
        status: 'invalid',
        revision: updated.revision,
        entry: updated,
        usage: await store.usage(),
      }
    })
  }

  async restore(rootKey, file, expectedRevisionInput) {
    return this._guard('restore file', async () => {
      const desc = await this._prepared(rootKey)
      const name = validFile(file)
      const store = this._targetStore(desc)
      const expected = expectedRevisionInput === undefined || expectedRevisionInput === null || expectedRevisionInput === ''
        ? undefined
        : String(expectedRevisionInput)
      const updated = await store.setStatus(name, 'active', expected)
      await this._reconcile(desc)
      return {
        ok: true,
        root: desc.key,
        scope: desc.scope,
        file: name,
        status: 'active',
        revision: updated.revision,
        entry: updated,
        usage: await store.usage(),
      }
    })
  }

  async deleteFile(rootKey, file) {
    return this._guard('delete file', async () => {
      const desc = await this._prepared(rootKey)
      const name = validFile(file)
      const store = this._targetStore(desc)
      const moved = await store.deleteToTrash(name)
      await this._reconcile(desc)
      return {
        ok: true,
        root: desc.key,
        scope: desc.scope,
        file: name,
        batch: moved.batch,
        usage: await store.usage(),
      }
    })
  }

  /* ------------------------------------------------------------------- trash */

  async listTrash(rootKey) {
    return this._guard('list trash', async () => {
      const desc = await this._prepared(rootKey)
      const store = this._targetStore(desc)
      return { ok: true, root: desc.key, scope: desc.scope, batches: await store.listTrash() }
    })
  }

  async restoreTrash(rootKey, batch, file) {
    return this._guard('restore from trash', async () => {
      const desc = await this._prepared(rootKey)
      const name = validFile(file)
      if (typeof batch !== 'string' || batch.trim().length === 0) {
        throw memoryError('MEMORY_ARGUMENT', 'batch is required')
      }
      const store = this._targetStore(desc)
      const restored = await store.restoreTrash(batch.trim(), name)
      await this._reconcile(desc)
      let entry
      try {
        entry = await store.readFile(name)
      } catch {
        entry = undefined
      }
      return {
        ok: true,
        root: desc.key,
        scope: desc.scope,
        file: name,
        batch: restored.batch ?? batch.trim(),
        ...(entry === undefined ? {} : { revision: entry.revision, entry }),
        usage: await store.usage(),
      }
    })
  }

  async emptyTrash(rootKey, batch) {
    return this._guard('empty trash', async () => {
      const desc = await this._prepared(rootKey)
      const store = this._targetStore(desc)
      const target = batch === undefined || batch === null || batch === '' ? undefined : batch
      if (target !== undefined && typeof target !== 'string') {
        throw memoryError('MEMORY_ARGUMENT', 'batch must be a string')
      }
      await store.emptyTrash(target)
      const trash = await store.listTrash()
      return {
        ok: true,
        root: desc.key,
        scope: desc.scope,
        trash,
        batches: trash,
        usage: await store.usage(),
      }
    })
  }

  /* ------------------------------------------------------------- graph/audit */

  async graph(rootKey) {
    return this._guard('graph', async () => {
      const desc = await this._prepared(rootKey)
      const entriesByScope = await this._entriesFor(desc)
      const graph = buildGraphView({ userEntries: entriesByScope.user, projectEntries: entriesByScope.project })
      return { ok: true, root: desc.key, scope: desc.scope, graph }
    })
  }

  async audit(rootKey) {
    return this._guard('audit', async () => {
      const desc = await this._prepared(rootKey)
      const auditDesc = desc.scope === 'user' ? this._activeSessionProjectDesc() ?? desc : desc
      const { audit } = await this._auditFor(auditDesc)
      return { ok: true, root: desc.key, scope: desc.scope, issues: audit.issues, counts: audit.counts }
    })
  }

  _activeSessionProjectDesc() {
    for (const { sessionId } of this.registry.listContexts()) {
      const desc = this._resolveRoot(`session:${sessionId}`)
      if (typeof desc.cwd === 'string' && desc.cwd.length > 0) return desc
    }
    return undefined
  }

  /* ------------------------------------------------------------- maintenance */

  async maintenanceModel() {
    return this._guard('maintenance model', async () => ({
      ok: true,
      ...(await this.modelSettings.describe()),
    }))
  }

  async setMaintenanceModel(input) {
    return this._guard('maintenance model', async () => ({
      ok: true,
      ...(await this.modelSettings.save(input)),
    }))
  }

  async clearMaintenanceModel() {
    return this._guard('maintenance model', async () => ({
      ok: true,
      ...(await this.modelSettings.clear()),
    }))
  }

  async discoverModels(query) {
    return this._guard('maintenance model discovery', async () => ({
      ok: true,
      ...(await this.modelSettings.discover(query)),
    }))
  }

  async planMaintenance(rootKey) {
    return this._guard('maintenance plan', async () => {
      const desc = await this._prepared(rootKey)
      const { roots, audit } = await this._auditFor(desc)
      const limits = limitsFor(this.config)
      const memories = []
      for (const root of roots) {
        for (const entry of root.entries) {
          if (entry.valid === false) continue
          if (entry.meta?.status !== 'active') continue
          memories.push({ ...entry, scope: root.scope })
        }
      }
      const prompt = buildMaintenancePrompt({ memories, audit, limits })
      const revisions = new Map(memories.map((entry) => [
        `${entry.scope}:${entry.file}`,
        typeof entry.revision === 'string' ? entry.revision : '',
      ]))
      const reviewed = {
        memories: memories.length,
        auditIssues: Array.isArray(audit.issues) ? audit.issues.length : 0,
        errors: audit.counts?.errors ?? 0,
        warnings: audit.counts?.warnings ?? 0,
      }
      let proposals = []
      let modelError
      let model
      let emptyReason
      let modelAttempts = 0
      if (memories.length === 0) {
        emptyReason = 'no-memories'
      } else {
        try {
          const requestModel = async (callPrompt) => {
            modelAttempts += 1
            return this._requestModel(callPrompt, (route) => {
              model = {
                provider: route.provider,
                model: route.model,
                ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
                source: route.source,
                attempts: modelAttempts,
              }
            })
          }
          const parseText = (text) => {
            const parsed = parseMaintenanceResponse(text)
            return {
              parsed,
              errors: Array.isArray(parsed.errors) ? parsed.errors : [],
              count: Array.isArray(parsed.proposals) ? parsed.proposals.length : 0,
            }
          }
          let text = await requestModel(prompt)
          let outcome = parseText(text)
          // A response that produces no usable proposal is retried once with
          // the validation errors and the rejected JSON, so a formatting slip
          // does not force the user to rerun maintenance by hand.
          if (outcome.count === 0 && outcome.errors.length > 0) {
            const repairPrompt = buildMaintenanceRepairPrompt({ prompt, response: text, errors: outcome.errors })
            text = await requestModel(repairPrompt)
            outcome = parseText(text)
          }
          proposals = (Array.isArray(outcome.parsed.proposals) ? outcome.parsed.proposals : []).map((proposal) => ({
            ...proposal,
            targets: (Array.isArray(proposal.targets) ? proposal.targets : []).map((target) => ({
              ...target,
              revision: revisions.get(`${target.scope}:${target.file}`) ?? '',
            })),
          }))
          if (outcome.errors.length > 0) {
            modelError = outcome.errors.map((error) => (typeof error === 'string' ? error : String(error?.message ?? JSON.stringify(error)))).join('; ')
          }
          if (proposals.length === 0) {
            emptyReason = modelError === undefined ? 'model-empty' : 'model-error'
          }
        } catch (error) {
          if (model !== undefined) model = { ...model, attempts: modelAttempts }
          modelError = error instanceof Error ? error.message : String(error)
          emptyReason = 'model-error'
        }
      }
      this._prunePlans()
      const planId = `plan-${Date.now().toString(36)}-${++this.planSeq}`
      this.plans.set(planId, {
        planId,
        root: desc.key,
        proposals,
        createdAt: Date.now(),
      })
      // The revision snapshot stays inside the plan; the browser only needs the
      // target identity and never sees the internal token.
      const publicProposals = proposals.map((proposal) => ({
        ...proposal,
        targets: (Array.isArray(proposal.targets) ? proposal.targets : []).map(({ revision, ...target }) => target),
      }))
      return {
        ok: true,
        root: desc.key,
        planId,
        audit,
        reviewed,
        proposals: publicProposals,
        ...(model === undefined ? {} : { model }),
        ...(emptyReason === undefined ? {} : { emptyReason }),
        ...(modelError === undefined ? {} : { modelError }),
      }
    })
  }

  async applyMaintenance(rootKey, planId, proposalIds) {
    return this._guard('maintenance apply', async () => {
      const desc = await this._prepared(rootKey)
      this._prunePlans()
      if (typeof planId !== 'string' || planId.length === 0) {
        throw memoryError('MEMORY_ARGUMENT', 'planId is required')
      }
      const plan = this.plans.get(planId)
      if (plan === undefined) {
        throw memoryError('MEMORY_PLAN_NOT_FOUND', `unknown or expired maintenance plan: ${planId}`)
      }
      if (plan.root !== desc.key) {
        throw memoryError('MEMORY_ARGUMENT', `plan ${planId} was created for root ${plan.root}, not ${desc.key}`)
      }
      if (!Array.isArray(proposalIds)) {
        throw memoryError('MEMORY_ARGUMENT', 'proposalIds must be an explicit array of proposal ids')
      }
      const wanted = new Set(proposalIds.map(String))
      const selected = plan.proposals.filter((proposal) => wanted.has(String(proposal.id)))
      if (wanted.size > 0 && selected.length === 0) {
        throw memoryError('MEMORY_ARGUMENT', 'none of the requested proposals belong to this plan')
      }
      if (selected.length === 0) {
        return { ok: true, root: desc.key, planId, applied: [], skipped: [], errors: [], backups: [] }
      }

      const backups = []
      try {
        for (const target of this._targets(desc)) {
          const dir = await target.store.backup('maintenance')
          backups.push({ scope: target.scope, rootDir: target.rootDir, dir })
        }
      } catch (error) {
        throw memoryError('MEMORY_BACKUP_FAILED', `maintenance backup failed: ${error instanceof Error ? error.message : String(error)}`)
      }

      const stores = { userStore: desc.userStore, projectStore: desc.projectStore }
      const applied = []
      const skipped = []
      const errors = []
      for (const proposal of selected) {
        let result
        try {
          result = await applyProposal(proposal, stores)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (typeof error?.code !== 'string' || !error.code.startsWith('MEMORY_')) {
            this.logger?.warn?.(`dsh-memory: apply proposal ${proposal.id} failed: ${message}`)
          }
          result = { ok: false, error: message }
        }
        if (result?.ok === true) {
          applied.push({ id: proposal.id, kind: proposal.kind, detail: result.applied ?? null })
        } else if (result?.skipped !== undefined) {
          skipped.push({
            id: proposal.id,
            kind: proposal.kind,
            reason: result.skipped?.reason ?? 'stale',
            detail: result.skipped ?? null,
          })
        } else {
          const rolledBack = typeof result?.rolledBack === 'boolean' ? result.rolledBack : undefined
          const rollbackError = typeof result?.rollbackError === 'string' ? result.rollbackError : undefined
          const remaining = Array.isArray(result?.remaining) && result.remaining.length > 0
            ? result.remaining
            : undefined
          let message = typeof result?.error === 'string' ? result.error : 'apply failed'
          if (rolledBack === false) {
            message += `; rollback failed${rollbackError === undefined ? '' : `: ${rollbackError}`}${remaining === undefined ? '' : `; remaining: ${remaining.join(', ')}`}`
          } else if (rollbackError !== undefined) {
            message += `; rollback failed: ${rollbackError}`
          } else if (rolledBack === true) {
            message += ' (changes rolled back)'
          }
          errors.push({
            id: proposal.id,
            kind: proposal.kind,
            error: message,
            ...(rolledBack === undefined ? {} : { rolledBack }),
            ...(rollbackError === undefined ? {} : { rollbackError }),
            ...(remaining === undefined ? {} : { remaining }),
          })
        }
      }

      for (const target of this._targets(desc)) {
        try {
          await target.store.reconcileIndex()
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.logger?.warn?.(`dsh-memory: index rebuild after maintenance failed for ${target.scope}: ${message}`)
          errors.push({ id: null, kind: 'reconcile', scope: target.scope, error: message })
        }
        try {
          await this.registry.refreshForRoot(target.rootDir)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.logger?.warn?.(`dsh-memory: prompt cache refresh after maintenance failed for ${target.scope}: ${message}`)
        }
      }
      return {
        ok: true,
        root: desc.key,
        planId,
        applied,
        skipped,
        errors,
        backups,
      }
    })
  }

  /* ----------------------------------------------------------- consolidation */

  async planConsolidation(rootKey, { trigger = 'manual' } = {}) {
    return this._guard('consolidation plan', async () => {
      const desc = await this._prepared(rootKey)
      const entriesByScope = {}
      for (const target of this._targets(desc)) {
        entriesByScope[target.scope] = await target.store.listEntries({ includeInvalid: true })
      }
      const plan = planConsolidation({ entriesByScope, limits: limitsFor(this.config) })
      this._pruneConsolidationPlans()
      const planId = `consolidate-${Date.now().toString(36)}-${++this.consolidationPlanSeq}`
      this.consolidationPlans.set(planId, {
        planId,
        root: desc.key,
        operations: plan.operations,
        createdAt: Date.now(),
      })
      const operations = plan.operations.map((operation) => ({
        ...operation,
        targets: (Array.isArray(operation.targets) ? operation.targets : []).map(({ revision, _entry, ...target }) => target),
      }))
      return {
        ok: true,
        root: desc.key,
        planId,
        trigger,
        reviewed: plan.counts?.reviewed ?? 0,
        counts: plan.counts ?? {},
        operations,
      }
    })
  }

  async applyConsolidation(rootKey, planId, operationIds, { applyAuto = false } = {}) {
    return this._guard('consolidation apply', async () => {
      const desc = await this._prepared(rootKey)
      this._pruneConsolidationPlans()
      if (typeof planId !== 'string' || planId.length === 0) {
        throw memoryError('MEMORY_ARGUMENT', 'planId is required')
      }
      const plan = this.consolidationPlans.get(planId)
      if (plan === undefined) {
        throw memoryError('MEMORY_PLAN_NOT_FOUND', `unknown or expired consolidation plan: ${planId}`)
      }
      if (plan.root !== desc.key) {
        throw memoryError('MEMORY_ARGUMENT', `plan ${planId} was created for root ${plan.root}, not ${desc.key}`)
      }
      if (operationIds !== undefined && !Array.isArray(operationIds)) {
        throw memoryError('MEMORY_ARGUMENT', 'operationIds must be an explicit array of operation ids')
      }
      const wanted = new Set((operationIds ?? []).map(String))
      const selected = plan.operations.filter((operation) => {
        if (applyAuto && operation.auto === true) return true
        return wanted.has(String(operation.id))
      })
      if (wanted.size > 0 && selected.length === 0 && !applyAuto) {
        throw memoryError('MEMORY_ARGUMENT', 'none of the requested operations belong to this plan')
      }
      if (selected.length === 0) {
        return { ok: true, root: desc.key, planId, applied: [], skipped: [], errors: [], backups: [], rewrites: { rewritten: [], errors: [] } }
      }
      const backups = []
      try {
        for (const target of this._targets(desc)) {
          const dir = await target.store.backup('maintenance')
          backups.push({ scope: target.scope, rootDir: target.rootDir, dir })
        }
      } catch (error) {
        throw memoryError('MEMORY_BACKUP_FAILED', `consolidation backup failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      const stores = { userStore: desc.userStore, projectStore: desc.projectStore }
      const applied = []
      const skipped = []
      const errors = []
      const linkMap = new Map()
      for (const operation of selected) {
        let result
        try {
          result = await applyConsolidationOperation(operation, stores)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (typeof error?.code !== 'string' || !error.code.startsWith('MEMORY_')) {
            this.logger?.warn?.(`dsh-memory: apply consolidation ${operation.id} failed: ${message}`)
          }
          result = { ok: false, error: message }
        }
        if (result?.ok === true) {
          applied.push({ id: operation.id, kind: operation.kind, detail: result.applied ?? null })
          recordConsolidationLinks(linkMap, operation)
        } else if (result?.skipped !== undefined) {
          skipped.push({
            id: operation.id,
            kind: operation.kind,
            reason: result.skipped?.reason ?? 'stale',
            detail: result.skipped ?? null,
          })
        } else {
          errors.push({
            id: operation.id,
            kind: operation.kind,
            error: typeof result?.error === 'string' ? result.error : 'apply failed',
            ...(typeof result?.rolledBack === 'boolean' ? { rolledBack: result.rolledBack } : {}),
            ...(typeof result?.rollbackError === 'string' ? { rollbackError: result.rollbackError } : {}),
            ...(Array.isArray(result?.remaining) && result.remaining.length > 0 ? { remaining: result.remaining } : {}),
          })
        }
      }
      const rewrites = await this._rewriteArchivedLinks(stores, linkMap)
      for (const failure of rewrites.errors) {
        errors.push({ id: null, kind: 'rewrite', scope: failure.scope, file: failure.file, error: failure.error })
      }
      for (const target of this._targets(desc)) {
        try {
          await target.store.reconcileIndex()
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.logger?.warn?.(`dsh-memory: index rebuild after consolidation failed for ${target.scope}: ${message}`)
          errors.push({ id: null, kind: 'reconcile', scope: target.scope, error: message })
        }
        try {
          await this.registry.refreshForRoot(target.rootDir)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.logger?.warn?.(`dsh-memory: prompt cache refresh after consolidation failed for ${target.scope}: ${message}`)
        }
      }
      return { ok: true, root: desc.key, planId, applied, skipped, errors, backups, rewrites }
    })
  }

  async confirmInferred(rootKey, scope, file, expectedRevisionInput) {
    return this._guard('consolidation confirm', async () => {
      const desc = await this._prepared(rootKey)
      if (!SCOPES.includes(scope)) throw memoryError('MEMORY_ARGUMENT', `invalid scope: ${String(scope)}`)
      const store = scope === 'user' ? desc.userStore : desc.projectStore
      if (!store) throw memoryError('MEMORY_ARGUMENT', `store not available for scope: ${String(scope)}`)
      if (!isSafeMemoryFile(file) || isAlwaysOnFile(file)) throw memoryError('MEMORY_ARGUMENT', 'invalid memory file')
      const expectedRevision = expectedRevisionInput?.expectedRevision ?? expectedRevisionInput?.expected_revision ?? expectedRevisionInput
      if (typeof expectedRevision === 'string' && expectedRevision.trim() === '') {
        throw memoryError('MEMORY_ARGUMENT', 'expectedRevision must not be empty')
      }
      if (expectedRevision !== undefined && typeof expectedRevision !== 'string') {
        throw memoryError('MEMORY_ARGUMENT', 'expectedRevision must be a string')
      }
      const entry = await store.readFile(file)
      if (!entry.valid || entry.meta?.status !== 'active') {
        throw memoryError('MEMORY_INVALID', `memory is not active: ${file}`)
      }
      if (!isMetaTrue(entry.meta?.inferred)) {
        throw memoryError('MEMORY_ARGUMENT', `memory is not an inferred entry: ${file}`)
      }
      if (expectedRevision !== undefined && entry.revision !== expectedRevision) {
        throw memoryError('MEMORY_STALE', `memory changed since read: ${file}`)
      }
      // Re-anchor the evidence fingerprint at confirmation time so the same
      // unchanged evidence does not immediately mark the entry stale again.
      const allEntries = await store.listEntries({ includeInvalid: true })
      const names = Array.isArray(entry.meta?.inferred_from) ? entry.meta.inferred_from : []
      const evidenceEntries = names
        .map((name) => allEntries.find((candidate) => (candidate.meta?.name ?? candidate.file.replace(/\.md$/i, '')) === name))
        .filter(Boolean)
      const patch = { confirmed: true, stale: false }
      if (evidenceEntries.length > 0) patch.evidence_hash = evidenceHash(evidenceEntries)
      const updated = await store.patchMeta(file, patch, entry.revision)
      const targets = this._targets(desc)
      for (const target of targets) {
        try {
          await target.store.reconcileIndex()
        } catch {
          /* the entry is already saved; the next reconcile will catch up */
        }
        try {
          await this.registry.refreshForRoot(target.rootDir)
        } catch {
          /* prompt cache refresh is best effort */
        }
      }
      return {
        ok: true,
        root: desc.key,
        scope,
        file,
        revision: updated.revision,
        confirmed: true,
      }
    })
  }

  // Deterministic auto operations are safe to run after a write or when the
  // index approaches its cap. Proposals (merge_similar / abstract) are never
  // applied here; the user still reviews them manually.
  scheduleAutoConsolidation(memory, trigger = 'write', { excludeTargets = [], excludeKeys = [] } = {}) {
    if (!memory || !memory.projectStore) return undefined
    const key = String(memory.rootDir ?? '');
    const pending = this.autoConsolidationPending.get(key) ?? { excludeKeys: new Set(), trigger }
    for (const target of Array.isArray(excludeTargets) ? excludeTargets : []) {
      if (!target || typeof target.file !== 'string') continue
      if (target.scope !== 'user' && target.scope !== 'project') continue
      pending.excludeKeys.add(`${target.scope}:${target.file.replace(/\.md$/i, '')}`)
    }
    for (const item of Array.isArray(excludeKeys) ? excludeKeys : []) pending.excludeKeys.add(String(item))
    pending.trigger = trigger
    this.autoConsolidationPending.set(key, pending)
    if (this.autoConsolidationRuns.has(key)) return this.autoConsolidationRuns.get(key);
    const run = (async () => {
      let next = this.autoConsolidationPending.get(key)
      while (next !== undefined) {
        this.autoConsolidationPending.delete(key)
        await this._runAutoConsolidation(memory, next.trigger, [...next.excludeKeys])
        next = this.autoConsolidationPending.get(key)
      }
    })().finally(() => {
      this.autoConsolidationRuns.delete(key)
      const queued = this.autoConsolidationPending.get(key)
      if (queued === undefined) return
      this.autoConsolidationPending.delete(key)
      // A write arrived while the previous pass was finishing; run it with its
      // own exclusion set instead of leaving the request unhandled.
      this.scheduleAutoConsolidation(memory, queued.trigger, { excludeKeys: [...queued.excludeKeys] })
    })
    this.autoConsolidationRuns.set(key, run)
    return run
  }

  // Rewrite links to archived memories after consolidation. Link rewrite is
  // best effort: a failure must not abort index rebuild or prompt refresh.
  async _rewriteArchivedLinks(stores, linkMap) {
    if (linkMap.size === 0) return { rewritten: [], errors: [] }
    try {
      return await rewriteArchivedLinks(stores, linkMap, {
        bodyChars: limitsFor(this.config).bodyChars,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.logger?.warn?.(`dsh-memory: link rewrite failed: ${message}`)
      return { rewritten: [], errors: [{ scope: null, file: null, error: message }] }
    }
  }

  async _runAutoConsolidation(memory, trigger, excludeKeys) {
    try {
      const entriesByScope = {}
      if (memory.userStore) entriesByScope.user = await memory.userStore.listEntries({ includeInvalid: true })
      if (memory.projectStore) entriesByScope.project = await memory.projectStore.listEntries({ includeInvalid: true })
      if (trigger === 'index-pressure') {
        const limits = limitsFor(this.config)
        const usage = combinedIndexUsage(entriesByScope)
        const lines = usage.lines
        const chars = usage.chars
        const nearLines = limits.index.lines > 0 && lines >= Math.floor(limits.index.lines * 0.8)
        const nearChars = limits.index.chars > 0 && chars >= Math.floor(limits.index.chars * 0.8)
        if (!nearLines && !nearChars) return
      }
      const plan = planConsolidation({ entriesByScope, excludeKeys, limits: limitsFor(this.config) })
      const stores = { userStore: memory.userStore, projectStore: memory.projectStore }
      const linkMap = new Map()
      for (const operation of plan.operations) {
        if (operation.auto !== true) continue
        try {
          const result = await applyConsolidationOperation(operation, stores)
          if (result?.ok === true) recordConsolidationLinks(linkMap, operation)
        } catch (error) {
          this.logger?.warn?.(`dsh-memory: auto consolidation ${operation.kind} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (linkMap.size > 0) {
        const rewrites = await this._rewriteArchivedLinks(stores, linkMap)
        for (const failure of rewrites.errors) {
          this.logger?.warn?.(
            `dsh-memory: auto link rewrite failed for ${failure.scope}:${failure.file ?? ''}: ${failure.error}`,
          )
        }
      }
      for (const store of [memory.userStore, memory.projectStore]) {
        if (!store) continue
        try {
          await store.reconcileIndex()
        } catch (error) {
          this.logger?.warn?.(`dsh-memory: index rebuild after auto consolidation failed: ${error instanceof Error ? error.message : String(error)}`)
        }
        try {
          await this.registry.refreshForRoot(store.rootDir)
        } catch {
          /* prompt cache refresh is best effort */
        }
      }
    } catch (error) {
      this.logger?.warn?.(`dsh-memory: auto consolidation failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /* --------------------------------------------------------------- internals */

  async _guard(label, task) {
    try {
      return await task()
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : undefined
      if (code !== undefined && code.startsWith('MEMORY_')) {
        return { ok: false, error: error instanceof Error ? error.message : String(error), code }
      }
      this.logger?.warn?.(`dsh-memory: ${label} failed: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
  }

  _workspaceRegistry() {
    try {
      return this.getWorkspaceRegistry()
    } catch {
      return undefined
    }
  }

  _resolveRoot(rootKey) {
    if (typeof rootKey !== 'string' || rootKey.trim().length === 0) {
      throw memoryError('MEMORY_ARGUMENT', 'root is required')
    }
    const key = rootKey.trim()
    if (key === 'user') {
      return {
        key: 'user',
        scope: 'user',
        rootDir: this.registry.userRootDir,
        projectRootDir: undefined,
        userRootDir: this.registry.userRootDir,
        cwd: undefined,
        label: 'User',
        userStore: new MemoryStore({ rootDir: this.registry.userRootDir, scope: 'user' }),
        projectStore: undefined,
      }
    }
    if (key.startsWith('session:')) {
      const sessionId = key.slice('session:'.length)
      const context = this.registry.get(sessionId)
      if (context === undefined) {
        throw memoryError('MEMORY_UNKNOWN_ROOT', `unknown session root: ${sessionId}`)
      }
      return this._projectDesc(key, context.rootDir, context.workspaceId, context.cwd, `Session ${sessionId}`)
    }
    if (key.startsWith('project:')) {
      const workspaceId = key.slice('project:'.length)
      const workspaceRegistry = this._workspaceRegistry()
      let workspace
      try {
        workspace = workspaceRegistry?.get?.(workspaceId)
      } catch {
        workspace = undefined
      }
      if (workspace === undefined) {
        try {
          const list = workspaceRegistry?.list?.()
          workspace = Array.isArray(list) ? list.find((candidate) => candidate?.id === workspaceId) : undefined
        } catch {
          workspace = undefined
        }
      }
      const workspacePath = workspace === undefined ? undefined : workspaceDirectory(workspaceRegistry, workspace)
      if (workspacePath !== undefined) {
        const rootDir = resolveProjectMemoryRoot({
          storageRoot: this.registry.storageRoot,
          workspacePath,
          workspaceId,
        })
        return this._projectDesc(key, rootDir, workspaceId, workspacePath, workspace.title || basename(workspacePath) || workspaceId)
      }
      const existing = this.registry.listContexts().find(({ context }) => context.workspaceId === workspaceId)
      if (existing !== undefined) {
        return this._projectDesc(key, existing.context.rootDir, workspaceId, existing.context.cwd, basename(existing.context.cwd) || `Project ${workspaceId}`)
      }
      throw memoryError('MEMORY_UNKNOWN_ROOT', `unknown workspace root: ${workspaceId}`)
    }
    throw memoryError('MEMORY_UNKNOWN_ROOT', `unknown memory root: ${key}`)
  }

  _projectDesc(key, projectRootDir, workspaceId, cwd, label) {
    const userRootDir = this.registry.userRootDir
    return {
      key,
      scope: 'project',
      rootDir: projectRootDir,
      projectRootDir,
      userRootDir,
      cwd,
      workspaceId,
      label,
      projectStore: new MemoryStore({ rootDir: projectRootDir, scope: 'project' }),
      userStore: new MemoryStore({ rootDir: userRootDir, scope: 'user' }),
    }
  }

  async _prepared(rootKey) {
    const desc = this._resolveRoot(rootKey)
    for (const target of this._targets(desc)) {
      await target.store.ensureRoot()
    }
    return desc
  }

  _targets(desc) {
    const targets = []
    if (desc.userStore !== undefined) {
      targets.push({ scope: 'user', store: desc.userStore, rootDir: desc.userRootDir })
    }
    if (desc.projectStore !== undefined) {
      targets.push({
        scope: 'project',
        store: desc.projectStore,
        rootDir: desc.projectRootDir,
        workspacePath: typeof desc.cwd === 'string' ? desc.cwd : desc.rootDir,
      })
    }
    return targets
  }

  _targetStore(desc) {
    if (desc.scope === 'user') {
      if (desc.userStore === undefined) throw memoryError('MEMORY_ARGUMENT', 'user memory is not available')
      return desc.userStore
    }
    return desc.projectStore
  }

  async _entriesFor(desc) {
    const [user, project] = await Promise.all([
      desc.userStore === undefined ? Promise.resolve([]) : desc.userStore.listEntries({ includeInvalid: true }),
      desc.projectStore === undefined ? Promise.resolve([]) : desc.projectStore.listEntries({ includeInvalid: true }),
    ])
    return { user, project }
  }

  async _reconcile(desc) {
    for (const target of this._targets(desc)) {
      await target.store.reconcileIndex()
    }
    for (const target of this._targets(desc)) {
      await this.registry.refreshForRoot(target.rootDir)
    }
  }

  async _mergedIndexUsage(desc, selectedStore, selectedUsage) {
    let lines = 0
    let chars = 0
    for (const store of [desc.userStore, desc.projectStore]) {
      if (store === undefined) continue
      const usage = store === selectedStore ? selectedUsage : await store.usage()
      lines += usage.index?.lines ?? 0
      chars += usage.index?.chars ?? 0
    }
    return { lines, chars }
  }

  _activeProjectPaths(desc) {
    const paths = new Set()
    if (typeof desc.cwd === 'string' && desc.cwd.length > 0) paths.add(desc.cwd)
    for (const target of this._targets(desc)) {
      if (target.scope === 'project' && typeof target.workspacePath === 'string' && target.workspacePath.length > 0) {
        paths.add(target.workspacePath)
      }
    }
    if (desc.scope === 'project' && typeof desc.cwd === 'string' && desc.cwd.length > 0) {
      // A session may change its working directory after creation; include that
      // active directory, but never paths from other sessions or workspaces.
      if (typeof this.registry.liveWorkingDirectory === 'function') {
        for (const sessionId of this.registry.contexts?.keys?.() ?? []) {
          const live = this.registry.liveWorkingDirectory(sessionId)
          if (live === desc.cwd) {
            paths.add(live)
            break
          }
        }
      }
    }
    return [...paths]
  }

  async _auditFor(desc) {
    const limits = limitsFor(this.config)
    const roots = []
    for (const target of this._targets(desc)) {
      const [entries, indexText, usage] = await Promise.all([
        target.store.listEntries({ includeInvalid: true }),
        target.store.readIndex().catch(() => ''),
        target.store.usage(),
      ])
      roots.push({
        scope: target.scope,
        rootDir: target.rootDir,
        ...(target.scope === 'project' && typeof target.workspacePath === 'string'
          ? { workspacePath: target.workspacePath }
          : {}),
        entries,
        indexText: typeof indexText === 'string' ? indexText : '',
        usage,
      })
    }
    const workspacePaths = this._activeProjectPaths(desc)
    const cwd = typeof desc.cwd === 'string' && desc.cwd.length > 0 ? desc.cwd : workspacePaths[0]
    const audit = auditMemory({ roots, limits, cwd: desc.cwd, workspacePaths })
    return { roots, audit }
  }

  _prunePlans() {
    const now = Date.now()
    for (const [id, plan] of this.plans) {
      if (now - plan.createdAt > PLAN_TTL_MS) this.plans.delete(id)
    }
    while (this.plans.size > MAX_PLANS) {
      const oldest = [...this.plans.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]
      if (oldest === undefined) break
      this.plans.delete(oldest[0])
    }
  }

  _pruneConsolidationPlans() {
    const now = Date.now()
    for (const [id, plan] of this.consolidationPlans) {
      if (now - plan.createdAt > PLAN_TTL_MS) this.consolidationPlans.delete(id)
    }
    while (this.consolidationPlans.size > MAX_PLANS) {
      const oldest = [...this.consolidationPlans.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]
      if (oldest === undefined) break
      this.consolidationPlans.delete(oldest[0])
    }
  }

  async _requestModel(prompt, onRoute) {
    const llm = this.llm
    if (llm === undefined || llm === null || typeof llm.stream !== 'function') {
      throw memoryError('MEMORY_MODEL_UNAVAILABLE', 'the llm service is not available')
    }
    const route = await this.modelSettings.resolveRoute()
    if (typeof onRoute === 'function') onRoute(route)
    const options = {
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      system: prompt.system,
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: prompt.user }],
      }],
    }
    let text = ''
    let failure
    try {
      for await (const chunk of llm.stream(options)) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
          continue
        }
        if (chunk?.type === 'finish') {
          const kind = finishKind(chunk.reason)
          if (kind === 'error' || kind === 'aborted') failure = describeFinish(chunk.reason)
          break
        }
      }
    } catch (error) {
      if (error?.name === 'AbortError') throw memoryError('MEMORY_MODEL_FAILED', 'the model call was aborted')
      throw memoryError('MEMORY_MODEL_FAILED', error instanceof Error ? error.message : String(error))
    }
    if (failure !== undefined) throw memoryError('MEMORY_MODEL_FAILED', failure)
    return text
  }
}

function validFile(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw memoryError('MEMORY_ARGUMENT', 'file is required')
  }
  const file = value.trim()
  if (!isSafeMemoryFile(file)) {
    throw memoryError('MEMORY_ARGUMENT', 'file must be a bare .md memory file name, not MEMORY.md')
  }
  return file
}

function expectedRevision(input) {
  const value = input?.expectedRevision ?? input?.expected_revision
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw memoryError('MEMORY_ARGUMENT', 'expectedRevision must be a string')
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function finishKind(reason) {
  if (typeof reason === 'string') return reason
  if (reason !== null && typeof reason === 'object' && typeof reason.kind === 'string') return reason.kind
  return undefined
}

function describeFinish(reason) {
  if (typeof reason === 'string') return reason
  if (reason === null || typeof reason !== 'object') return 'unknown finish reason'
  const failure = reason.failure
  const code = typeof failure?.code === 'string' ? failure.code : undefined
  const message = typeof failure?.message === 'string' ? failure.message.trim() : undefined
  if (message === undefined || message.length === 0 || message === code) return code ?? 'unknown finish reason'
  return code === undefined ? message : `${code}: ${message}`
}

// Re-exported for callers that want to verify the always-on constant without
// reaching into core constants.
export { ALWAYS_ON_FILE, isAlwaysOnFile }
