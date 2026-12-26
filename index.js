/**
 * dsh-memory — file-based persistent agent memory for DeepSeek Harness.
 *
 * Host half: resolves each agent's project memory root, registers the
 * `memory` tool and write policy, injects the Memory section and MemoryIndex
 * context for every agent, and serves the settings routes. Every registration
 * is tied to a Cordis effect or event so unloading cleans up.
 *
 * @module dsh-memory
 */

import {
  MEMORY_INDEX_ORDER,
  MEMORY_SECTION_ORDER,
  limitsFor,
  normalizeConfig,
} from './src/constants.js'
import { buildMemoryContent } from './src/prompt.js'
import { MemoryContextRegistry } from './host/context.js'
import { installMemoryWritePermission } from './host/permission.js'
import { installMemoryRoutes } from './host/routes.js'
import { MemoryService } from './host/service.js'
import { createMemoryTool } from './host/tool.js'

/** Core services without which this plugin cannot function. */
export const inject = ['agents', 'systemPrompt', 'tools']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [configInput]
 */
export function apply(ctx, configInput) {
  const logger = ctx.logger
  const config = normalizeConfig(configInput)
  const promptFlags = {
    injectRules: config.injectRules !== false,
    injectIndex: config.injectIndex !== false,
  }
  const getWorkspaceRegistry = () => {
    try {
      if (typeof ctx.get === 'function') return ctx.get('workspaceRegistry')
      return ctx.workspaceRegistry
    } catch {
      return undefined
    }
  }
  const getWorkingDirectory = () => {
    try {
      if (typeof ctx.get === 'function') return ctx.get('workingDirectory')
      return ctx.workingDirectory
    } catch {
      return undefined
    }
  }
  const registry = new MemoryContextRegistry({ config, env: process.env, logger, promptFlags, getWorkingDirectory })
  const service = new MemoryService({ config, registry, logger, getWorkspaceRegistry })

  // The settings routes stay available when the plugin is disabled, so the
  // page can explain why memory is not being injected. The routes rely on the
  // web server's required authentication (auth: 'required').
  ctx.inject(['webServer', 'connection'], (scope) => {
    installMemoryRoutes({ ctx: scope, service, logger })
  })

  if (config.enabled === false) return

  ctx.inject(['llm', 'agentDefaultModel'], (scope) => {
    service.setLlm({ llm: scope.llm, agentDefaultModel: scope.agentDefaultModel })
    scope.effect(() => () => service.clearLlm(), 'dsh-memory: release model route')
  })

  ctx.inject(['agents', 'systemPrompt', 'tools'], (scope) => {
    let active = true
    /** @type {Set<Promise<unknown>>} */
    const pendingTasks = new Set()
    const track = (task) => {
      pendingTasks.add(task)
      void task.then(() => pendingTasks.delete(task), () => pendingTasks.delete(task))
      return task
    }

    const scheduleConsolidation = (context, options = {}) => {
      const run = service.scheduleAutoConsolidation(context, 'write', options)
      if (run && typeof run.then === 'function') {
        track(run)
        run.catch((error) => logger?.warn?.(`dsh-memory: consolidation failed: ${describeError(error)}`))
      }
    }
    scope.effect(
      () => scope.tools.register(createMemoryTool({ registry, config, logger, onMutated: scheduleConsolidation })),
      'dsh-memory: memory tool',
    )
    installMemoryWritePermission({
      ctx: scope,
      registry,
      config,
      logger,
      getWorkingDirectory,
      onMemoryWritten: scheduleConsolidation,
    })

    /** @type {Map<string, {dispose?: () => unknown}>} */
    const promptFibers = new Map()

    const installPrompt = (agent) => {
      if (!active) return undefined
      const sessionId = agent?.session?.id ?? agent?.id
      if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
      if (promptFibers.has(sessionId)) return promptFibers.get(sessionId)
      if (typeof agent?.ctx?.inject !== 'function') return undefined
      const fiber = agent.ctx.inject(['systemPrompt'], (agentScope) => {
        // The instruction section is registered whenever the plugin is on;
        // injectRules/injectIndex only decide which layers MemoryIndex carries.
        agentScope.systemPrompt.section({
          name: 'Memory',
          order: MEMORY_SECTION_ORDER,
          interpolate: false,
          text: () => {
            const memory = registry.get(sessionId)
            if (memory === undefined) return ''
            return buildMemoryContent()
          },
        })
        agentScope.systemPrompt.context({
          name: 'MemoryIndex',
          order: MEMORY_INDEX_ORDER,
          interpolate: false,
          required: true,
          text: () => registry.get(sessionId)?.promptView(limitsFor(config)) ?? '',
        })
      })
      promptFibers.set(sessionId, fiber)
      return fiber
    }

    const disposePrompt = (sessionId) => {
      const fiber = promptFibers.get(sessionId)
      if (fiber === undefined) return
      promptFibers.delete(sessionId)
      try {
        const result = fiber.dispose?.()
        if (result !== null && typeof result === 'object' && typeof result.catch === 'function') {
          result.catch((error) => {
            logger?.warn?.(`dsh-memory: prompt cleanup failed: ${describeError(error)}`)
          })
        }
      } catch (error) {
        logger?.warn?.(`dsh-memory: prompt cleanup failed: ${describeError(error)}`)
      }
    }

    for (const agent of scope.agents.list()) {
      track(
        registry.contextFor(agent, getWorkspaceRegistry())
          .then(() => {
            if (active) installPrompt(agent)
          })
          .catch((error) => {
            if (active && !isCanceled(error)) logger?.warn?.(`dsh-memory: memory root setup failed: ${describeError(error)}`)
          }),
      )
    }

    scope.on('agent/created', ({ agent }) => {
      const task = (async () => {
        try {
          await registry.contextFor(agent, getWorkspaceRegistry())
        } catch (error) {
          if (active && !isCanceled(error)) logger?.warn?.(`dsh-memory: memory root setup failed: ${describeError(error)}`)
          return
        }
        if (!active) return
        installPrompt(agent)
      })()
      track(task)
      return task
    })

    scope.on('agent/disposed', ({ agent }) => {
      const sessionId = agent?.session?.id ?? agent?.id
      if (typeof sessionId !== 'string') return
      disposePrompt(sessionId)
      registry.drop(sessionId)
    })

    scope.effect(() => async () => {
      active = false
      for (const sessionId of [...promptFibers.keys()]) disposePrompt(sessionId)
      // Cancels pending context resolutions before waiting for their tasks.
      registry.dispose()
      await Promise.allSettled([...pendingTasks])
    }, 'dsh-memory: agent memory contexts')
  })
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

function isCanceled(error) {
  return error?.code === 'MEMORY_CANCELED'
}
