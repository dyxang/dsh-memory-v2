/**
 * Resolve the directory relative file paths resolve against, matching DSH's
 * fs tools (`ctx.workingDirectory.ensure(agent, signal)`).
 *
 * The working-directory service is optional: when it is absent, fails, or
 * returns an empty path, callers fall back to the immutable session header
 * cwd and finally the process cwd.
 *
 * @module dsh-memory/host/cwd
 */

/**
 * Look up the optional working-directory service from explicit options, a
 * getter, or the Cordis context.
 * @param {{ctx?: object, workingDirectory?: object, getWorkingDirectory?: () => object | undefined}} [options]
 * @returns {object | undefined}
 */
export function workingDirectoryService(options) {
  if (options?.workingDirectory !== undefined && options.workingDirectory !== null) {
    return options.workingDirectory
  }
  if (typeof options?.getWorkingDirectory === 'function') {
    try {
      const service = options.getWorkingDirectory()
      if (service !== undefined && service !== null) return service
    } catch {
      /* fall through to the context lookup */
    }
  }
  const ctx = options?.ctx
  if (ctx !== undefined && ctx !== null) {
    try {
      if (typeof ctx.get === 'function') {
        const service = ctx.get('workingDirectory')
        if (service !== undefined && service !== null) return service
      }
    } catch {
      /* a missing service is not an error */
    }
    try {
      if (ctx.workingDirectory !== undefined && ctx.workingDirectory !== null) {
        return ctx.workingDirectory
      }
    } catch {
      /* a missing service is not an error */
    }
  }
  return undefined
}

/**
 * @param {unknown} agent
 * @returns {string | undefined}
 */
export function headerCwd(agent) {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
}

/**
 * The current working directory for a tool call: validate it through the
 * service first, then fall back to the session header cwd and process cwd.
 * @param {object | undefined} agent
 * @param {AbortSignal | undefined} signal
 * @param {{ctx?: object, workingDirectory?: object, getWorkingDirectory?: () => object | undefined}} [options]
 * @returns {Promise<string>}
 */
export async function resolveWorkingDirectory(agent, signal, options) {
  const service = workingDirectoryService(options)
  if (service !== undefined && agent !== undefined && agent !== null && typeof service.ensure === 'function') {
    try {
      const cwd = await service.ensure(agent, signal)
      if (typeof cwd === 'string' && cwd.length > 0) return cwd
    } catch {
      /* fall back to the immutable header cwd */
    }
  }
  return headerCwd(agent) ?? process.cwd()
}

/**
 * Synchronous best-effort variant for hooks that cannot await (DSH guards are
 * synchronous). Uses the committed directory from `get(session)` first, then
 * an earlier ensured value, then the session header cwd.
 * @param {object | undefined} agent
 * @param {{ctx?: object, workingDirectory?: object, getWorkingDirectory?: () => object | undefined}} [options]
 * @param {string} [cached] a directory already ensured for this agent or call
 * @returns {string}
 */
export function currentWorkingDirectory(agent, options, cached) {
  const service = workingDirectoryService(options)
  if (service !== undefined && agent?.session !== undefined && agent?.session !== null && typeof service.get === 'function') {
    try {
      const cwd = service.get(agent.session)
      if (typeof cwd === 'string' && cwd.length > 0) return cwd
    } catch {
      /* fall back to the ensured value or header cwd */
    }
  }
  if (typeof cached === 'string' && cached.length > 0) return cached
  return headerCwd(agent) ?? process.cwd()
}
