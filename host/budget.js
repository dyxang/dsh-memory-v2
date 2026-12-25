/**
 * Budget estimation shared by the memory tool and the direct-write warning
 * path. The write-prevention side of the budget lives in the tool; this module
 * only answers "how much would this cost".
 *
 * @module dsh-memory/host/budget
 */

import { formatIndexLine } from '../src/format.js'
import { alwaysOnUsage } from '../src/layers.js'

/**
 * @param {unknown} error
 * @param {string} code
 * @returns {Error & {code: string}}
 */
export function memoryError(code, error) {
  const message = error instanceof Error ? error : new Error(String(error))
  message.code = code
  return message
}

/**
 * A memory participates in the index only when it is a valid, active on-file
 * entry. Mirrors the store's reconcileIndex rule.
 * @param {{valid?: boolean, meta?: Record<string, unknown>}} entry
 * @returns {boolean}
 */
export function isIndexedEntry(entry) {
  return entry?.valid !== false
    && entry?.meta?.status === 'active'
    && entry?.meta?.layer === 'on-file'
}

/**
 * @param {{file: string, meta: Record<string, unknown>}} entry
 * @returns {string}
 */
export function indexLineFor(entry) {
  return formatIndexLine(entry.meta, entry.file)
}

/**
 * Sum the index lines of all active on-file entries in both scopes.
 * @param {{user?: Array<object>, project?: Array<object>}} entriesByScope
 * @returns {{lines: number, chars: number}}
 */
export function combinedIndexUsage(entriesByScope) {
  let lines = 0
  let chars = 0
  for (const entries of Object.values(entriesByScope)) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (!isIndexedEntry(entry)) continue
      lines += 1
      chars += String(indexLineFor(entry)).trim().length
    }
  }
  return { lines, chars }
}

/**
 * @param {{user?: Array<object>, project?: Array<object>}} entriesByScope
 * @param {{lines: number, chars: number}} limit
 * @returns {{lines: number, chars: number, lineLimit: number, charLimit: number, overBudget: boolean}}
 */
export function indexBudgetUsage(entriesByScope, limit) {
  const usage = combinedIndexUsage(entriesByScope)
  return {
    ...usage,
    lineLimit: limit.lines,
    charLimit: limit.chars,
    overBudget: usage.lines > limit.lines || usage.chars > limit.chars,
  }
}

/**
 * @param {string[]} rules
 * @param {{lines: number, chars: number}} limit
 * @returns {{lines: number, chars: number, lineLimit: number, charLimit: number, overBudget: boolean}}
 */
export function alwaysOnBudgetUsage(rules, limit) {
  const usage = alwaysOnUsage(rules, limit)
  return {
    lines: usage.lines,
    chars: usage.chars,
    lineLimit: usage.lineLimit ?? limit.lines,
    charLimit: usage.charLimit ?? limit.chars,
    overBudget: usage.overBudget === true || usage.lines > limit.lines || usage.chars > limit.chars,
  }
}

/**
 * Replace or append one entry in a scope's entry list without mutating it.
 * @param {{user?: Array<object>, project?: Array<object>}} entriesByScope
 * @param {'user' | 'project'} scope
 * @param {{file: string}} candidate
 * @returns {{user?: Array<object>, project?: Array<object>}}
 */
export function withEntry(entriesByScope, scope, candidate) {
  const list = Array.isArray(entriesByScope[scope]) ? entriesByScope[scope] : []
  const index = list.findIndex((entry) => entry.file === candidate.file)
  const next = index >= 0
    ? list.map((entry, i) => (i === index ? candidate : entry))
    : [...list, candidate]
  return { ...entriesByScope, [scope]: next }
}

/**
 * A one-line budget summary for an error message or a warning.
 * @param {string} label
 * @param {{lines: number, chars: number, lineLimit: number, charLimit: number}} usage
 * @returns {string}
 */
export function budgetSummary(label, usage) {
  return `${label}: ${usage.lines}/${usage.lineLimit} lines, ${usage.chars}/${usage.charLimit} characters`
}
