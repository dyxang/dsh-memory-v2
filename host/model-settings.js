/**
 * User-selected model route for memory maintenance. The preference lives next
 * to the memory roots, never inside them, and is resolved afresh before every
 * model call so a changed route needs no restart.
 *
 * @module dsh-memory/host/model-settings
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { atomicWriteFile, ensureDir, withRootLock } from '../src/fs.js'
import { memoryError } from './budget.js'

const PREFERENCE_VERSION = 1

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function routeFrom(value, mode = 'route') {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const provider = text(source.provider)
  const model = text(source.model)
  const reasoningEffort = text(source.reasoningEffort ?? source.reasoning_effort)
  return {
    mode,
    ...(provider.length === 0 ? {} : { provider }),
    ...(model.length === 0 ? {} : { model }),
    ...(reasoningEffort.length === 0 ? {} : { reasoningEffort }),
  }
}

function assertRoute(route, label) {
  if (route.mode !== 'route') return
  if (!route.provider || !route.model) {
    throw memoryError('MEMORY_MODEL_ROUTE_INVALID', `${label} needs both provider and model; choose a model or follow the DSH default`)
  }
}

/** Validate and detach one UI preference payload. `null` means clear the preference. */
export function normalizePreference(input) {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw memoryError('MEMORY_MODEL_ARGUMENT', 'model preference must be an object or null')
  }
  if (input.mode === 'default') return { mode: 'default' }
  if (input.mode !== 'route') {
    throw memoryError('MEMORY_MODEL_ARGUMENT', 'model preference mode must be "default", "route", or null')
  }
  const route = routeFrom(input)
  assertRoute(route, 'model route')
  return route
}

function providerOf(llm) {
  if (llm === undefined || llm === null) return undefined
  try {
    return typeof llm.listProviders === 'function' ? llm.listProviders() : undefined
  } catch {
    return undefined
  }
}

function effortMetadata(model) {
  const efforts = Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : []
  const defaultEffort = typeof model?.reasoning?.defaultEffort === 'string' ? model.reasoning.defaultEffort : undefined
  return { efforts, defaultEffort }
}

function describeModel(model) {
  const { efforts, defaultEffort } = effortMetadata(model)
  return {
    id: text(model?.id),
    name: text(model?.name) || text(model?.id),
    ...(typeof model?.description === 'string' && model.description.length > 0 ? { description: model.description } : {}),
    efforts: efforts.map((effort) => ({
      id: text(effort?.id),
      name: text(effort?.name) || text(effort?.id),
      ...(effort?.id === defaultEffort ? { isDefault: true } : {}),
      ...(typeof effort?.description === 'string' && effort.description.length > 0 ? { description: effort.description } : {}),
    })),
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
  }
}

export class MaintenanceModelSettings {
  /**
   * @param {{storageRoot: string, config: Record<string, unknown>, getLlm: () => any, getDefaultModel: () => any, logger?: {warn: (message: string) => void}}} options
   */
  constructor({ storageRoot, config, getLlm, getDefaultModel, logger }) {
    this.storageRoot = storageRoot
    this.config = config
    this.getLlm = getLlm
    this.getDefaultModel = getDefaultModel
    this.logger = logger
    this.path = path.join(storageRoot, 'preferences.json')
  }

  async readPreference() {
    let raw
    try {
      raw = await fs.readFile(this.path, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw memoryError('MEMORY_MODEL_PREFERENCE', `could not read the model preference: ${error instanceof Error ? error.message : String(error)}`)
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw memoryError('MEMORY_MODEL_PREFERENCE', 'the saved model preference is not valid JSON; choose the model again in Memory settings')
    }
    const saved = parsed && typeof parsed === 'object' ? parsed.maintenanceModel : undefined
    if (saved === undefined || saved === null) return null
    try {
      return normalizePreference(saved)
    } catch (error) {
      throw memoryError('MEMORY_MODEL_PREFERENCE', `the saved model preference is invalid: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async writePreference(preference) {
    if (preference === null) {
      await withRootLock(this.storageRoot, async () => {
        try {
          await fs.unlink(this.path)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
      })
      return null
    }
    await ensureDir(this.storageRoot)
    await withRootLock(this.storageRoot, async () => {
      await atomicWriteFile(this.path, `${JSON.stringify({
        version: PREFERENCE_VERSION,
        maintenanceModel: preference,
      }, null, 2)}\n`)
    })
    return preference
  }

  deploymentRoute() {
    const provider = text(this.config?.maintenanceProvider)
    const model = text(this.config?.maintenanceModel)
    const reasoningEffort = text(this.config?.maintenanceReasoningEffort)
    if (!provider && !model && !reasoningEffort) return null
    const route = {
      mode: 'route',
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    }
    assertRoute(route, 'plugin maintenance model configuration')
    return route
  }

  defaultRoute() {
    let selection
    try {
      selection = typeof this.getDefaultModel()?.currentSelection === 'function'
        ? this.getDefaultModel().currentSelection()
        : undefined
    } catch {
      selection = undefined
    }
    const provider = text(selection?.provider)
    const model = text(selection?.model)
    if (!provider || !model) {
      throw memoryError('MEMORY_MODEL_UNAVAILABLE', 'no model is available; choose one under Settings → Memory → Maintenance model')
    }
    const reasoningEffort = text(selection?.reasoningEffort)
    return { mode: 'route', provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
  }

  async validateRoute(route) {
    const llm = this.getLlm()
    if (llm === undefined || llm === null) {
      throw memoryError('MEMORY_MODEL_UNAVAILABLE', 'model selection is unavailable because the LLM service is not running')
    }
    if (typeof llm.resolveModelInfo !== 'function') {
      throw memoryError('MEMORY_MODEL_UNAVAILABLE', 'this LLM service cannot resolve model details')
    }
    let info
    try {
      info = await llm.resolveModelInfo(route.provider, route.model, undefined)
    } catch (error) {
      throw memoryError('MEMORY_MODEL_ROUTE_INVALID', `model ${route.provider}/${route.model} is not available: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (route.reasoningEffort !== undefined) {
      const allowed = effortMetadata(info).efforts.map((effort) => text(effort?.id))
      if (!allowed.includes(route.reasoningEffort)) {
        throw memoryError('MEMORY_MODEL_ROUTE_INVALID', `model ${route.provider}/${route.model} does not offer reasoning effort "${route.reasoningEffort}"`)
      }
    }
    return describeModel(info)
  }

  /** Resolve the route for the next maintenance call. Never silently falls back from a chosen route. */
  async resolveRoute() {
    const preference = await this.readPreference()
    if (preference !== null && preference.mode === 'default') {
      const route = this.defaultRoute()
      await this.validateRoute(route)
      return { ...route, source: 'preference-default' }
    }
    if (preference !== null && preference.mode === 'route') {
      await this.validateRoute(preference)
      return { ...preference, source: 'preference' }
    }
    const deployment = this.deploymentRoute()
    if (deployment !== null) {
      await this.validateRoute(deployment)
      return { ...deployment, source: 'deployment' }
    }
    const route = this.defaultRoute()
    await this.validateRoute(route)
    return { ...route, source: 'dsh-default' }
  }

  /** Describe the current choice for the settings page without throwing for an unavailable route. */
  async describe() {
    let preference = null
    let preferenceError
    try {
      preference = await this.readPreference()
    } catch (error) {
      preferenceError = error instanceof Error ? error.message : String(error)
    }
    let deployment = null
    let deploymentError
    try {
      deployment = this.deploymentRoute()
    } catch (error) {
      deploymentError = error instanceof Error ? error.message : String(error)
    }
    let effective = null
    let effectiveError
    if (preferenceError === undefined) {
      try {
        effective = await this.resolveRoute()
      } catch (error) {
        effectiveError = error instanceof Error ? error.message : String(error)
      }
    } else {
      effectiveError = preferenceError
    }
    return {
      preference,
      deployment,
      effective,
      ...(preferenceError === undefined ? {} : { preferenceError }),
      ...(deploymentError === undefined ? {} : { deploymentError }),
      ...(effectiveError === undefined ? {} : { effectiveError }),
    }
  }

  /** Save one user choice. A route is validated before it can become the next default. */
  async save(input) {
    const preference = normalizePreference(input)
    if (preference?.mode === 'route') await this.validateRoute(preference)
    if (preference?.mode === 'default') await this.validateRoute(this.defaultRoute())
    await this.writePreference(preference)
    return this.describe()
  }

  async clear() {
    await this.writePreference(null)
    return this.describe()
  }

  /** Model metadata for the settings page. */
  async discover({ provider, model } = {}) {
    const llm = this.getLlm()
    if (llm === undefined || llm === null) {
      throw memoryError('MEMORY_MODEL_UNAVAILABLE', 'model selection is unavailable because the LLM service is not running')
    }
    const wantedProvider = text(provider)
    const wantedModel = text(model)
    if (wantedModel && !wantedProvider) {
      throw memoryError('MEMORY_MODEL_ARGUMENT', 'model requires provider')
    }
    const providers = providerOf(llm)
    if (!wantedProvider) {
      return {
        providers: (Array.isArray(providers) ? providers : []).map((item) => ({
          id: text(item?.id),
          name: text(item?.name) || text(item?.id),
        })),
      }
    }
    if (typeof llm.listModels !== 'function') {
      throw memoryError('MEMORY_MODEL_UNAVAILABLE', 'this LLM service cannot list models')
    }
    const known = Array.isArray(providers) && providers.some((item) => text(item?.id) === wantedProvider)
    if (Array.isArray(providers) && !known) {
      throw memoryError('MEMORY_MODEL_ROUTE_INVALID', `LLM provider "${wantedProvider}" is not registered`)
    }
    if (!wantedModel) {
      let models
      try {
        models = await llm.listModels(wantedProvider)
      } catch (error) {
        throw memoryError('MEMORY_MODEL_UNAVAILABLE', `could not list models for "${wantedProvider}": ${error instanceof Error ? error.message : String(error)}`)
      }
      return { models: (Array.isArray(models) ? models : []).map(describeModel) }
    }
    if (typeof llm.resolveModelInfo !== 'function') {
      throw memoryError('MEMORY_MODEL_UNAVAILABLE', 'this LLM service cannot resolve reasoning efforts')
    }
    let info
    try {
      info = await llm.resolveModelInfo(wantedProvider, wantedModel, undefined)
    } catch (error) {
      throw memoryError('MEMORY_MODEL_ROUTE_INVALID', `model ${wantedProvider}/${wantedModel} is not available: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { model: describeModel(info) }
  }
}
