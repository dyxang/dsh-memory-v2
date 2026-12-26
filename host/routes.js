/**
 * HTTP routes for the memory settings page, mounted on `ctx.webServer` with
 * the host's required authentication (`auth: 'required'`, the default rule).
 * The web server admits the request and passes the authenticated Peer before
 * the handler runs; no request-source check lives in this module. Success and
 * business failures are 200 JSON; a wrong method is 405; an unexpected
 * exception is 500 and logged.
 *
 * @module dsh-memory/host/routes
 */

import { memoryError } from './budget.js'

const MAX_BODY_CHARS = 1_000_000

/**
 * Install every memory route for the lifetime of `ctx`.
 * @param {{ctx: object, service: import('./service.js').MemoryService, logger?: {warn: (message: string) => void}}} options
 */
export function installMemoryRoutes({ ctx, service, logger }) {
  // The web server allows one exact route per path, so methods sharing a path
  // are dispatched inside a single handler.
  const handlersByPath = new Map()
  const register = (method, path, run) => {
    const handlers = handlersByPath.get(path) ?? new Map()
    handlers.set(method, run)
    handlersByPath.set(path, handlers)
  }

  register('GET', '/memory/status', () => service.status())

  register('GET', '/memory/files', ({ query }) => service.listFiles(query.get('root') ?? ''))
  register('GET', '/memory/file', ({ query }) => service.readFile(query.get('root') ?? '', query.get('file') ?? ''))

  register('POST', '/memory/file/update', ({ body }) => service.updateFile(body.root, body))
  register('POST', '/memory/file/line-delete', ({ body }) => service.lineDelete(
    body.root,
    body.file,
    body.line,
    body.expectedRevision ?? body.expected_revision,
  ))
  register('POST', '/memory/file/discard', ({ body }) => service.discard(
    body.root,
    body.file,
    body.expectedRevision ?? body.expected_revision,
  ))
  register('POST', '/memory/file/restore', ({ body }) => service.restore(
    body.root,
    body.file,
    body.expectedRevision ?? body.expected_revision,
  ))
  register('POST', '/memory/file/delete', ({ body }) => service.deleteFile(body.root, body.file))

  register('GET', '/memory/trash', ({ query }) => service.listTrash(query.get('root') ?? ''))
  register('POST', '/memory/trash/restore', ({ body }) => service.restoreTrash(body.root, body.batch, body.file))
  register('POST', '/memory/trash/empty', ({ body }) => service.emptyTrash(body.root, body.batch))

  register('GET', '/memory/graph', ({ query }) => service.graph(query.get('root') ?? ''))
  register('GET', '/memory/audit', ({ query }) => service.audit(query.get('root') ?? ''))

  register('GET', '/memory/maintenance/model', () => service.maintenanceModel())
  register('POST', '/memory/maintenance/model', ({ body }) => {
    if (body.clear === true || body.mode === null) return service.clearMaintenanceModel()
    return service.setMaintenanceModel(body)
  })
  register('GET', '/memory/models', ({ query }) => service.discoverModels({
    provider: query.get('provider') ?? '',
    model: query.get('model') ?? '',
  }))

  register('POST', '/memory/maintenance/plan', ({ body }) => service.planMaintenance(body.root))
  register('POST', '/memory/maintenance/apply', ({ body }) => service.applyMaintenance(
    body.root,
    body.planId,
    body.proposalIds,
  ))

  register('POST', '/memory/consolidate/plan', ({ body }) => service.planConsolidation(
    body.root,
    { trigger: typeof body.trigger === 'string' ? body.trigger : 'manual' },
  ))
  register('POST', '/memory/consolidate/apply', ({ body }) => service.applyConsolidation(
    body.root,
    body.planId,
    body.operationIds ?? body.proposalIds,
    { applyAuto: body.applyAuto === true },
  ))
  register('POST', '/memory/consolidate/confirm', ({ body }) => service.confirmInferred(
    body.root,
    body.scope,
    body.file,
    body.expectedRevision ?? body.expected_revision,
  ))

  for (const [path, handlers] of handlersByPath) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path,
      auth: 'required',
      handler: async (req, res) => {
        const actualMethod = String(req?.method ?? 'GET').toUpperCase()
        const run = handlers.get(actualMethod)
        if (typeof run !== 'function') return methodNotAllowed(res)
        try {
          const url = new URL(String(req?.url ?? path), 'http://localhost')
          const body = actualMethod === 'POST' ? await readJsonBody(req) : undefined
          const result = await run({ query: url.searchParams, body: body ?? {} })
          sendJson(res, 200, result ?? { ok: false, error: 'no result' })
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : undefined
          if (code !== undefined && code.startsWith('MEMORY_')) {
            sendJson(res, 200, { ok: false, error: error.message, code })
            return
          }
          logger?.warn?.(`dsh-memory: ${actualMethod} ${path} failed: ${error instanceof Error ? error.message : String(error)}`)
          sendJson(res, 500, { ok: false, error: 'internal server error' })
        }
      },
    }), `dsh-memory: ${path}`)
  }
}

async function readJsonBody(req) {
  if (req === null || req === undefined) return {}
  if (typeof req[Symbol.asyncIterator] === 'function') {
    let raw = ''
    for await (const chunk of req) {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      raw += text
      if (raw.length > MAX_BODY_CHARS) throw memoryError('MEMORY_ARGUMENT', 'request body is too large')
    }
    return parseBody(raw)
  }
  if (typeof req.body === 'string') return parseBody(req.body)
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object') {
    if (Array.isArray(req.body)) throw memoryError('MEMORY_ARGUMENT', 'request body must be a JSON object')
    return req.body
  }
  return {}
}

function parseBody(raw) {
  if (raw.trim().length === 0) return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw memoryError('MEMORY_ARGUMENT', 'request body must be valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw memoryError('MEMORY_ARGUMENT', 'request body must be a JSON object')
  }
  return parsed
}

function sendJson(res, status, body) {
  res.statusCode = status
  res.setHeader?.('content-type', 'application/json; charset=utf-8')
  res.setHeader?.('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

function methodNotAllowed(res) {
  sendJson(res, 405, { ok: false, error: 'method not allowed', code: 'METHOD_NOT_ALLOWED' })
}
