// Prompt builders for the injected Memory section and maintenance proposals, plus tolerant JSON parsing.

import { DEFAULT_LIMITS, SCOPES } from './constants.js';
import { isTag } from './format.js';
import { isSafeMemoryFile } from './paths.js';

const PROPOSAL_KINDS = ['update', 'retag', 'link', 'merge', 'discard', 'delete', 'move-scope'];

function mergeLimits(limits) {
  return {
    alwaysOn: {
      user: { ...DEFAULT_LIMITS.alwaysOn.user, ...(limits?.alwaysOn?.user ?? {}) },
      project: { ...DEFAULT_LIMITS.alwaysOn.project, ...(limits?.alwaysOn?.project ?? {}) },
    },
    index: { ...DEFAULT_LIMITS.index, ...(limits?.index ?? {}) },
    bodyChars: limits?.bodyChars ?? DEFAULT_LIMITS.bodyChars,
    maxActivePerScope: limits?.maxActivePerScope ?? DEFAULT_LIMITS.maxActivePerScope,
  };
}

export function buildMemoryContent() {
  return [
    '## Memory',
    '',
    'You have persistent memory stored as Markdown files. Use the `memory` tool to recall or change it; do not edit memory files directly. Save durable facts, decisions, preferences, and reusable methods that will matter in a later session. Do not save temporary task state.',
    '',
    '`user` scope applies in every workspace; `project` scope belongs to this workspace only. Keep cross-workspace facts in `user` and workspace-specific facts in `project`.',
    '',
    '`always-on` rules are injected every turn for every task, so use them only for short rules that must always apply. `on-file` memories inject a name, description, and tags; read the body only when that description is relevant to the task.',
    '',
    'Keep memories concise and searchable. Update an existing memory instead of duplicating it. Relate memories with shared tags or `[[name]]` links. Discard obsolete memories; deletion belongs to the user in Memory settings. The tool enforces size limits and reports how to recover when a write is too large.',
  ].join('\n')
}

function normalizeMemoryList(memories) {
  const out = [];
  const push = (entry, scopeHint) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : {};
    const scope = entry.scope ?? meta.scope ?? scopeHint ?? '';
    const status = meta.status ?? entry.status ?? 'active';
    const layer = meta.layer ?? entry.layer ?? 'on-file';
    if (status !== 'active' || layer !== 'on-file') return;
    const body = typeof entry.body === 'string'
      ? entry.body
      : (typeof entry.content === 'string' ? entry.content : '');
    out.push({
      scope,
      file: entry.file ?? '',
      title: meta.title ?? entry.title ?? '',
      description: meta.description ?? entry.description ?? '',
      type: meta.type ?? entry.type ?? '',
      tags: Array.isArray(meta.tags)
        ? [...meta.tags]
        : (Array.isArray(entry.tags) ? [...entry.tags] : []),
      body,
    });
  };
  if (Array.isArray(memories)) {
    for (const entry of memories) push(entry);
  } else if (memories && typeof memories === 'object') {
    for (const [key, scope] of [['user', 'user'], ['project', 'project'], ['userEntries', 'user'], ['projectEntries', 'project']]) {
      if (!Array.isArray(memories[key])) continue;
      for (const entry of memories[key]) push(entry, scope);
    }
  }
  return out;
}

function normalizeAuditIssues(audit) {
  if (Array.isArray(audit)) return audit;
  if (audit && Array.isArray(audit.issues)) return audit.issues;
  return [];
}

export function buildMaintenancePrompt({ memories, audit, limits = DEFAULT_LIMITS } = {}) {
  const lim = mergeLimits(limits);
  const system = [
    'You are a memory maintenance reviewer. Review the supplied long-term memories and propose minimal, concrete edits. Base every proposal only on the supplied memories and audit issues; never invent facts or use outside knowledge.',
    '',
    'Return ONLY one JSON object, with no prose and no Markdown code fences, in exactly this shape:',
    '{"proposals":[{"id":"p1","kind":"update","scope":"project","targets":[{"file":"name.md","scope":"project"}],"rationale":"...","changes":{"title":"...","description":"...","tags":["..."],"body":"...","toScope":"user"}}]}',
    '',
    'Rules:',
    '- `proposals` is an array; use an empty array when nothing should change. The host assigns stable ids `p1`, `p2`, ... in order.',
    '- `kind` is one of: `update`, `retag`, `link`, `merge`, `discard`, `delete`, `move-scope`.',
    '- `targets` names the exact `file` and `scope` of every memory you touch; `targets[0]` is the primary target.',
    '- `changes` may contain only `title`, `description`, `tags`, `body`, `toScope`.',
    '- `update`: rewrite title/description/tags/body of targets[0]. `retag`: change tags. `link`: add `[[name]]` links by rewriting body while preserving the original meaning.',
    '- `merge`: targets[0] is kept and updated with the merged content; every other target becomes `invalid`.',
    '- `discard`: mark all targets `invalid` (recoverable). Use for obsolete, superseded, or duplicate memories.',
    '- `delete`: move all targets to trash (the user confirms). Prefer `discard` unless the content is clearly junk.',
    '- `move-scope`: move targets[0] to `changes.toScope` (`user` or `project`). User scope is only for facts that hold in every workspace.',
    '- Fix audit issues where possible: link or merge isolated memories, repair dangling links, add tags, shorten oversized bodies, and merge duplicates.',
    '- Every proposal needs a `rationale` grounded in the supplied memories or audit issues.',
    '- Keep the original language of each memory. Do not change `name`, `type`, `layer`, or `status` directly.',
    '- Output valid JSON only.',
  ].join('\n');

  const issues = normalizeAuditIssues(audit);
  const memoryList = normalizeMemoryList(memories);
  const userLines = [];
  userLines.push('## Budgets');
  userLines.push(
    `- always-on: user ${lim.alwaysOn.user.lines} lines / ${lim.alwaysOn.user.chars} chars; project ${lim.alwaysOn.project.lines} lines / ${lim.alwaysOn.project.chars} chars`,
  );
  userLines.push(`- merged index: ${lim.index.lines} lines / ${lim.index.chars} chars`);
  userLines.push(`- single on-file body: ${lim.bodyChars} chars`);
  userLines.push(`- active on-file memories per scope: ${lim.maxActivePerScope}`);
  userLines.push('');
  userLines.push('## Audit issues');
  if (issues.length === 0) {
    userLines.push('(none)');
  } else {
    for (const issue of issues) {
      if (!issue || typeof issue !== 'object') continue;
      const location = [issue.scope, issue.file].filter(Boolean).join('/');
      const severity = issue.severity ?? 'warn';
      const code = issue.code ?? 'ISSUE';
      const message = issue.message ?? '';
      userLines.push(`- [${severity}] ${code}${location ? ` ${location}` : ''}: ${message}`.trimEnd());
    }
  }
  userLines.push('');
  userLines.push('## Memories (JSON)');
  userLines.push(JSON.stringify(memoryList, null, 2));
  return { system, user: userLines.join('\n') };
}

function findBalancedObject(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

// Scan for the first `{...}` block that parses as a JSON object (tolerates prose and code fences).
function extractFirstJsonObject(text) {
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf('{', pos);
    if (start === -1) return null;
    const raw = findBalancedObject(text, start);
    if (raw) {
      try {
        const value = JSON.parse(raw);
        if (value && typeof value === 'object' && !Array.isArray(value)) return { raw, value };
      } catch {
        // keep scanning after this balanced block
      }
      pos = start + raw.length;
    } else {
      pos = start + 1;
    }
  }
  return null;
}

function validateChanges(rawChanges) {
  const changes = {};
  if (rawChanges === undefined || rawChanges === null) return { changes };
  if (typeof rawChanges !== 'object' || Array.isArray(rawChanges)) {
    return { error: 'changes must be an object' };
  }
  if (rawChanges.title !== undefined) {
    if (
      typeof rawChanges.title !== 'string' ||
      rawChanges.title.trim() === '' ||
      /[\r\n]/.test(rawChanges.title)
    ) {
      return { error: 'title must be a non-empty single line' };
    }
    changes.title = rawChanges.title.trim();
  }
  if (rawChanges.description !== undefined) {
    if (
      typeof rawChanges.description !== 'string' ||
      rawChanges.description.trim() === '' ||
      /[\r\n]/.test(rawChanges.description)
    ) {
      return { error: 'description must be a non-empty single line' };
    }
    changes.description = rawChanges.description.trim();
  }
  if (rawChanges.tags !== undefined) {
    if (!Array.isArray(rawChanges.tags) || rawChanges.tags.length === 0) {
      return { error: 'tags must be a non-empty array' };
    }
    const seen = new Set();
    for (const tag of rawChanges.tags) {
      if (typeof tag !== 'string' || !isTag(tag)) return { error: `invalid tag: ${JSON.stringify(tag)}` };
      if (seen.has(tag)) return { error: `duplicate tag: ${tag}` };
      seen.add(tag);
    }
    changes.tags = [...rawChanges.tags];
  }
  if (rawChanges.body !== undefined) {
    if (typeof rawChanges.body !== 'string') return { error: 'body must be a string' };
    changes.body = rawChanges.body;
  }
  if (rawChanges.toScope !== undefined) {
    if (!SCOPES.includes(rawChanges.toScope)) return { error: 'toScope must be "user" or "project"' };
    changes.toScope = rawChanges.toScope;
  }
  return { changes };
}

export function parseMaintenanceResponse(text) {
  const errors = [];
  if (typeof text !== 'string' || text.trim() === '') {
    return { proposals: [], errors: ['empty maintenance response'] };
  }
  const extracted = extractFirstJsonObject(text);
  if (!extracted) return { proposals: [], errors: ['no JSON object found in response'] };
  const data = extracted.value;
  if (!Array.isArray(data.proposals)) {
    return { proposals: [], errors: ['response JSON must contain a "proposals" array'] };
  }
  const proposals = [];
  for (let i = 0; i < data.proposals.length; i++) {
    const raw = data.proposals[i];
    const where = `proposals[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`${where}: must be an object`);
      continue;
    }
    const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
    if (!PROPOSAL_KINDS.includes(kind)) {
      errors.push(`${where}: invalid kind ${JSON.stringify(raw.kind)}`);
      continue;
    }
    if (!Array.isArray(raw.targets) || raw.targets.length === 0) {
      errors.push(`${where}: targets must be a non-empty array`);
      continue;
    }
    const targets = [];
    let targetError = '';
    const seenTargets = new Set();
    for (let j = 0; j < raw.targets.length; j++) {
      const target = raw.targets[j];
      const tw = `${where}.targets[${j}]`;
      if (!target || typeof target !== 'object' || Array.isArray(target)) {
        targetError = `${tw}: must be an object`;
        break;
      }
      const scope = typeof target.scope === 'string' ? target.scope.trim() : '';
      if (!SCOPES.includes(scope)) {
        targetError = `${tw}: invalid scope ${JSON.stringify(target.scope)}`;
        break;
      }
      const file = typeof target.file === 'string' ? target.file.trim() : '';
      if (!isSafeMemoryFile(file)) {
        targetError = `${tw}: invalid file ${JSON.stringify(target.file)}`;
        break;
      }
      const key = `${scope}:${file}`;
      if (seenTargets.has(key)) {
        targetError = `${tw}: duplicate target ${key}`;
        break;
      }
      seenTargets.add(key);
      targets.push({ file, scope });
    }
    if (targetError) {
      errors.push(targetError);
      continue;
    }
    let scope = typeof raw.scope === 'string' ? raw.scope.trim() : '';
    if (scope && !SCOPES.includes(scope)) {
      errors.push(`${where}: invalid scope ${JSON.stringify(raw.scope)}`);
      continue;
    }
    if (!scope) scope = targets[0].scope;
    const { changes, error: changeError } = validateChanges(raw.changes);
    if (changeError) {
      errors.push(`${where}: ${changeError}`);
      continue;
    }
    if (kind === 'move-scope' && !changes.toScope) {
      errors.push(`${where}: move-scope requires changes.toScope`);
      continue;
    }
    if (kind === 'merge' && targets.length < 2) {
      errors.push(`${where}: merge requires at least two targets`);
      continue;
    }
    if (['update', 'retag', 'link'].includes(kind)) {
      const hasContent =
        changes.title !== undefined ||
        changes.description !== undefined ||
        changes.tags !== undefined ||
        changes.body !== undefined;
      if (!hasContent) {
        errors.push(`${where}: ${kind} requires at least one of title, description, tags, body`);
        continue;
      }
    }
    const rationale = typeof raw.rationale === 'string' ? raw.rationale.trim() : '';
    proposals.push({
      id: `p${proposals.length + 1}`,
      kind,
      scope,
      targets,
      rationale,
      changes,
    });
  }
  return { proposals, errors };
}
