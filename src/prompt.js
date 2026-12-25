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

export function buildMemoryContent({ userRoot = '', projectRoot = '', limits = DEFAULT_LIMITS } = {}) {
  const lim = mergeLimits(limits);
  return [
    '## Memory',
    '',
    'You have persistent memory stored as Markdown files. The always-on rules and the on-file index are injected every turn; read an on-file body only when its index line is relevant. Use the `memory` tool to read and maintain memory.',
    '',
    'Roots:',
    `- User memory (shared across all workspaces): \`${userRoot}\``,
    `- Project memory (this workspace only): \`${projectRoot}\``,
    '',
    'Each memory file has YAML frontmatter: `name` (slug matching the file name), `title` (short single line), `description` (one-line summary used for recall), `type` (`semantic`: facts, concepts, rules, addresses; `episodic`: specific experiences, events, outcomes; `procedural`: methods, workflows, rules), `scope` (`user` or `project`, must match its root), `layer` (`always-on` or `on-file`, must match the file name), `tags` (one or more lowercase hyphenated tags), `status` (`active` or `invalid`), `created`, `updated`, and optional `source` and `supersedes`.',
    '',
    'Contact between memories is explicit: shared tags form undirected edges, and `[[name]]` in a body links to another memory (`[[name|alias]]` is allowed). Every active memory needs at least one tag and should have at least one neighbor; add a link or a shared tag instead of leaving it isolated. `supersedes: old-name` replaces an older memory, which becomes `status: invalid`.',
    '',
    'Always-on: `always-on.md` in each root holds one standalone rule per line; blank lines and HTML comments are ignored. On-file: every other memory appears only as one index line in `MEMORY.md`.',
    '',
    'Scope rule: put only facts that hold in every workspace in `user` (identity, preferences, cross-workspace rules, container facts, proxy, absolute tool paths); anything specific to this workspace belongs in `project`. Do not duplicate across scopes.',
    '',
    `Budgets (hard limits): always-on rules user ${lim.alwaysOn.user.lines} lines / ${lim.alwaysOn.user.chars} chars, project ${lim.alwaysOn.project.lines} lines / ${lim.alwaysOn.project.chars} chars; merged on-file index ${lim.index.lines} lines / ${lim.index.chars} chars; one on-file body ${lim.bodyChars} chars; active on-file memories per scope ${lim.maxActivePerScope}.`,
    '',
    'Write gates: `add` and `update` are rejected when a write would exceed a budget; merge, update, or discard first. Do not edit memory files directly when the memory tool is available: direct edits bypass the gates and are reported by `audit`. If a write is rejected, do not work around it.',
    '',
    'Tool actions: `list` (entries by scope), `read` (body plus revision, links, backlinks, and neighbor pointers), `add` (new on-file memory, or append rules to `always-on.md`), `update` (replace an anchor with `old_string`/`new_string`, optionally change title, description, tags; never scope, type, layer, or name), `search` (substring plus tag/scope/type/layer filters), `discard` (mark `status: invalid`), `audit` (read-only structural check).',
    '',
    'Never edit `MEMORY.md` by hand; the host maintains it from active on-file memories. You may only discard memories, never delete them; deletion is reserved for the user in the UI. Do not store working memory or one-off task state.',
  ].join('\n');
}

function normalizeMemoryList(memories) {
  const out = [];
  const push = (entry, scopeHint) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : {};
    const scope = entry.scope ?? meta.scope ?? scopeHint ?? '';
    const item = {
      scope,
      file: entry.file ?? '',
      revision: entry.revision ?? '',
      name: meta.name ?? entry.name ?? '',
      title: meta.title ?? entry.title ?? '',
      description: meta.description ?? entry.description ?? '',
      type: meta.type ?? entry.type ?? '',
      layer: meta.layer ?? entry.layer ?? '',
      tags: Array.isArray(meta.tags)
        ? [...meta.tags]
        : Array.isArray(entry.tags)
          ? [...entry.tags]
          : [],
      status: meta.status ?? entry.status ?? '',
      body: typeof entry.body === 'string' ? entry.body : typeof entry.content === 'string' ? entry.content : '',
    };
    if (meta.supersedes ?? entry.supersedes) item.supersedes = meta.supersedes ?? entry.supersedes;
    out.push(item);
  };
  if (Array.isArray(memories)) {
    for (const entry of memories) push(entry);
  } else if (memories && typeof memories === 'object') {
    for (const [key, scope] of [
      ['user', 'user'],
      ['project', 'project'],
      ['userEntries', 'user'],
      ['projectEntries', 'project'],
    ]) {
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
    'You are a memory maintenance reviewer. You review the supplied long-term memories and propose minimal, concrete edits. Base every proposal only on the supplied memories and audit issues; never invent facts or use outside knowledge.',
    '',
    'Return ONLY one JSON object, with no prose and no Markdown code fences, in exactly this shape:',
    '{"proposals":[{"id":"p1","kind":"update","scope":"project","targets":[{"file":"name.md","scope":"project","revision":"..."}],"rationale":"...","changes":{"title":"...","description":"...","tags":["..."],"body":"...","toScope":"user"}}]}',
    '',
    'Rules:',
    '- `proposals` is an array; use an empty array when nothing should change. The host assigns stable ids `p1`, `p2`, ... in order.',
    '- `kind` is one of: `update`, `retag`, `link`, `merge`, `discard`, `delete`, `move-scope`.',
    '- `targets` must copy the exact `file`, `scope`, and `revision` of every memory you touch; `targets[0]` is the primary target.',
    '- `changes` may contain only `title`, `description`, `tags`, `body`, `toScope`.',
    '- `update`: rewrite title/description/tags/body of targets[0]. `retag`: change tags. `link`: add `[[name]]` links by rewriting body while preserving the original meaning.',
    '- `merge`: targets[0] is kept and updated with the merged content; every other target becomes `invalid`.',
    '- `discard`: mark all targets `invalid` (recoverable). Use for obsolete, superseded, or duplicate memories.',
    '- `delete`: move all targets to trash (the user confirms). Prefer `discard` unless the content is clearly junk.',
    '- `move-scope`: move targets[0] to `changes.toScope` (`user` or `project`). User scope is only for facts that hold in every workspace.',
    '- Fix audit issues where possible: link or merge isolated memories, repair dangling links, add tags, shorten oversized bodies, and merge duplicates.',
    '- Every proposal needs a `rationale` grounded in the supplied memories or audit issues.',
    '- Keep the original language of each memory. Do not change `name`, `type`, `layer`, or `status` directly.',
    '- Output valid JSON only; copy revision strings verbatim.',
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
      const revision = typeof target.revision === 'string' ? target.revision.trim() : '';
      if (!revision) {
        targetError = `${tw}: revision is required`;
        break;
      }
      const key = `${scope}:${file}`;
      if (seenTargets.has(key)) {
        targetError = `${tw}: duplicate target ${key}`;
        break;
      }
      seenTargets.add(key);
      targets.push({ file, scope, revision });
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
