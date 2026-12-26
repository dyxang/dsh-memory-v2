// The model-facing memory context. Storage metadata that only the host or the
// settings page acts on stays out of this projection.

import { DEFAULT_LIMITS } from './constants.js'
import { isMetaTrue } from './format.js'

function cleanLines(lines) {
  return (Array.isArray(lines) ? lines : []).map(line => String(line ?? '').trim()).filter(Boolean)
}

function limitsOf(limits) {
  return {
    alwaysOn: {
      user: { ...DEFAULT_LIMITS.alwaysOn.user, ...(limits?.alwaysOn?.user ?? {}) },
      project: { ...DEFAULT_LIMITS.alwaysOn.project, ...(limits?.alwaysOn?.project ?? {}) },
    },
    index: { ...DEFAULT_LIMITS.index, ...(limits?.index ?? {}) },
  }
}

function keepLines(lines, budget) {
  const lineLimit = Number.isFinite(budget?.lines) ? budget.lines : Infinity
  const charLimit = Number.isFinite(budget?.chars) ? budget.chars : Infinity
  const kept = []
  let chars = 0
  for (const line of lines) {
    if (kept.length + 1 > lineLimit || chars + line.length > charLimit) break
    kept.push(line)
    chars += line.length
  }
  return { kept, omitted: lines.length - kept.length }
}

function memoryName(entry) {
  const meta = entry?.meta && typeof entry.meta === 'object' ? entry.meta : {}
  const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : ''
  if (name) return name
  return typeof entry?.file === 'string' ? entry.file.replace(/\.md$/i, '') : ''
}

function memoryLine(entry, scope) {
  const meta = entry?.meta && typeof entry.meta === 'object' ? entry.meta : {}
  const name = memoryName(entry)
  if (!name) return ''
  const description = typeof meta.description === 'string' ? meta.description.trim() : ''
  const tags = Array.isArray(meta.tags)
    ? meta.tags.filter(tag => typeof tag === 'string' && tag.trim()).map(tag => `#${tag.trim()}`)
    : []
  const parts = [description, tags.join(' ')].filter(Boolean)
  const line = parts.length > 0 ? `${name} — ${parts.join(' ')}` : name
  return scope === 'user' ? `[user] ${line}` : line
}

function toIndexLines(entries, scope) {
  return (Array.isArray(entries) ? entries : [])
    .filter(entry => {
      const meta = entry?.meta ?? {}
      if (entry?.valid === false || meta.status !== 'active' || meta.layer !== 'on-file') return false
      // Unconfirmed inferences and stale entries stay searchable but are not
      // injected into every prompt until the user confirms or refreshes them.
      if (isMetaTrue(meta.inferred) && !isMetaTrue(meta.confirmed)) return false
      if (isMetaTrue(meta.stale)) return false
      return true
    })
    .map(entry => memoryLine(entry, scope))
    .filter(Boolean)
}

export function formatAgentPromptView({
  user = {},
  project = {},
  limits = DEFAULT_LIMITS,
  includeRules = true,
  includeIndex = true,
} = {}) {
  const lim = limitsOf(limits)
  const showRules = includeRules !== false
  const showIndex = includeIndex !== false
  const out = []

  if (showRules) {
    const userRules = keepLines(cleanLines(user.alwaysOnRules), lim.alwaysOn.user)
    const projectRules = keepLines(cleanLines(project.alwaysOnRules), lim.alwaysOn.project)
    out.push('## Always on — how you work')
    out.push('')
    out.push('### User — all workspaces')
    out.push(...userRules.kept)
    if (userRules.omitted > 0) out.push(`_(${userRules.omitted} more user rules omitted; manage them in Memory settings)_`)
    out.push('')
    out.push('### This workspace')
    out.push(...projectRules.kept)
    if (projectRules.omitted > 0) out.push(`_(${projectRules.omitted} more workspace rules omitted; manage them in Memory settings)_`)
  }

  if (showIndex) {
    if (out.length > 0) out.push('')
    const lines = [...toIndexLines(user.entries, 'user'), ...toIndexLines(project.entries, 'project')]
    const kept = keepLines(lines, lim.index)
    out.push('## On file — descriptions for recall')
    out.push(...kept.kept)
    if (kept.omitted > 0) out.push(`_(${kept.omitted} more memories omitted; call memory with action list to see them)_`)
  }

  return out.join('\n')
}
