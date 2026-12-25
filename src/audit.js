// Read-only structural audit over one or more memory roots.

import path from 'node:path';
import { DEFAULT_LIMITS, ALWAYS_ON_FILE } from './constants.js';
import {
  parseMemoryFile,
  validateMemoryMetaDetailed,
  parseLinks,
  parseIndexLine,
  nonEmptyLines,
  rulesFromBody,
} from './format.js';
import { buildGraph, danglingLinks } from './graph.js';

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function makeIssue(severity, code, scope, message, file) {
  const issue = { severity, code, scope };
  if (file) issue.file = file;
  issue.message = message;
  return issue;
}

function normalizeLimits(limits) {
  if (!limits || typeof limits !== 'object') return DEFAULT_LIMITS;
  return {
    alwaysOn: {
      user: { ...DEFAULT_LIMITS.alwaysOn.user, ...(limits.alwaysOn?.user ?? {}) },
      project: { ...DEFAULT_LIMITS.alwaysOn.project, ...(limits.alwaysOn?.project ?? {}) },
    },
    index: { ...DEFAULT_LIMITS.index, ...(limits.index ?? {}) },
    bodyChars: limits.bodyChars ?? DEFAULT_LIMITS.bodyChars,
    maxActivePerScope: limits.maxActivePerScope ?? DEFAULT_LIMITS.maxActivePerScope,
  };
}

function viewEntry(entry, scope) {
  if (!entry || typeof entry !== 'object') return null;
  const file = typeof entry.file === 'string' ? entry.file : '';
  let parsed;
  if (typeof entry.content === 'string') {
    parsed = parseMemoryFile(entry.content);
  } else {
    const meta = entry.meta && typeof entry.meta === 'object' && !Array.isArray(entry.meta) ? entry.meta : {};
    const hasFrontmatter = Object.keys(meta).length > 0;
    parsed = {
      hasFrontmatter,
      meta,
      body: typeof entry.body === 'string' ? entry.body : '',
      errors: hasFrontmatter ? [] : ['missing frontmatter'],
    };
  }
  const detail = parsed.hasFrontmatter ? validateMemoryMetaDetailed(parsed.meta, { scope, file }) : [];
  const valid = parsed.hasFrontmatter && parsed.errors.length === 0 && detail.length === 0;
  return {
    entry,
    file,
    scope,
    parsed,
    detail,
    valid,
    meta: parsed.meta,
    body: parsed.body,
    rootIndex: -1,
  };
}

function computeUsage(views, indexLines) {
  const alwaysOn = views.find(view => view.file === ALWAYS_ON_FILE);
  const rules =
    alwaysOn && alwaysOn.valid && alwaysOn.meta.status === 'active'
      ? rulesFromBody(alwaysOn.body)
      : [];
  const indexChars = indexLines.reduce((sum, line) => sum + line.length, 0);
  return {
    alwaysOn: {
      lines: rules.length,
      chars: rules.reduce((sum, line) => sum + line.length, 0),
    },
    index: { lines: indexLines.length, chars: indexChars },
    activeOnFile: views.filter(
      view =>
        view.valid &&
        view.meta.status === 'active' &&
        view.meta.layer === 'on-file' &&
        view.file !== ALWAYS_ON_FILE,
    ).length,
  };
}

function buildResolver(nodes) {
  const byScopeName = { user: new Map(), project: new Map() };
  for (const node of nodes) {
    const map = byScopeName[node.scope];
    if (!map || !node.name || map.has(node.name)) continue;
    map.set(node.name, node);
  }
  return (name, fromScope) => {
    if (!name) return null;
    const same = byScopeName[fromScope]?.get(name);
    if (same) return same;
    const other = fromScope === 'user' ? 'project' : 'user';
    return byScopeName[other]?.get(name) ?? null;
  };
}

export function auditMemory({ roots = [], limits, cwd, workspacePath, workspacePaths } = {}) {
  const lim = normalizeLimits(limits);
  const issues = [];
  const rootList = Array.isArray(roots) ? roots : [];

  const rootViews = rootList.map((root, index) => {
    const scope = root?.scope;
    const rawEntries = Array.isArray(root?.entries) ? root.entries : [];
    const views = rawEntries
      .map(entry => viewEntry(entry, scope))
      .filter(Boolean)
      .sort((a, b) => compareStrings(a.file, b.file));
    for (const view of views) view.rootIndex = index;
    return { root: root ?? {}, scope, views };
  });

  // 1. Per-entry frontmatter and field checks.
  for (const rv of rootViews) {
    for (const view of rv.views) {
      if (!view.parsed.hasFrontmatter) {
        issues.push(
          makeIssue(
            'error',
            'FRONTMATTER_INVALID',
            rv.scope,
            view.parsed.errors.join('; ') || 'missing frontmatter',
            view.file,
          ),
        );
        continue;
      }
      let emitted = 0;
      if (view.parsed.errors.length > 0) {
        issues.push(
          makeIssue('error', 'FRONTMATTER_INVALID', rv.scope, view.parsed.errors.join('; '), view.file),
        );
        emitted++;
      }
      for (const detail of view.detail) {
        issues.push(makeIssue('error', detail.code, rv.scope, detail.message, view.file));
        emitted++;
      }
      if (emitted === 0 && view.entry.valid === false) {
        const msg = Array.isArray(view.entry.errors) && view.entry.errors.length
          ? view.entry.errors.join('; ')
          : 'invalid frontmatter';
        issues.push(makeIssue('error', 'FRONTMATTER_INVALID', rv.scope, msg, view.file));
      }
    }
  }

  // 2. Duplicate names across visible scopes (always-on may exist in both roots).
  const nameGroups = new Map();
  for (const rv of rootViews) {
    for (const view of rv.views) {
      if (!view.parsed.hasFrontmatter) continue;
      const name = view.meta.name;
      if (typeof name !== 'string' || name === '' || name === 'always-on') continue;
      const list = nameGroups.get(name) ?? [];
      list.push(view);
      nameGroups.set(name, list);
    }
  }
  for (const name of [...nameGroups.keys()].sort(compareStrings)) {
    const group = nameGroups.get(name);
    if (group.length < 2) continue;
    let conflict = false;
    for (let i = 0; i < group.length && !conflict; i++) {
      for (let j = i + 1; j < group.length; j++) {
        if (
          group[i].rootIndex === group[j].rootIndex ||
          group[i].scope === 'user' ||
          group[j].scope === 'user'
        ) {
          conflict = true;
          break;
        }
      }
    }
    if (!conflict) continue;
    const locations = group.map(view => `${view.scope}:${view.file}`).join(', ');
    for (const view of group) {
      issues.push(
        makeIssue(
          'error',
          'DUPLICATE_NAME',
          view.scope,
          `duplicate memory name "${name}" (${locations})`,
          view.file,
        ),
      );
    }
  }

  // 3. Build the merged graph from valid entries and report graph issues.
  const graphEntries = { user: [], project: [] };
  for (const rv of rootViews) {
    for (const view of rv.views) {
      if (!view.valid) continue;
      if (rv.scope !== 'user' && rv.scope !== 'project') continue;
      graphEntries[rv.scope].push({ file: view.file, meta: view.meta, body: view.body });
    }
  }
  const graph = buildGraph({
    userEntries: graphEntries.user,
    projectEntries: graphEntries.project,
  });
  const nodeById = new Map(graph.nodes.map(node => [node.id, node]));
  const resolve = buildResolver(graph.nodes);

  for (const id of graph.isolated) {
    const node = nodeById.get(id);
    if (!node) continue;
    issues.push(
      makeIssue(
        'warn',
        'ISOLATED_NODE',
        node.scope,
        `active memory "${node.name}" has no links, backlinks, or shared tags`,
        node.file,
      ),
    );
  }

  const activeEntries = [];
  for (const rv of rootViews) {
    for (const view of rv.views) {
      if (!view.valid || view.meta.status !== 'active') continue;
      activeEntries.push({ file: view.file, meta: view.meta, body: view.body, scope: rv.scope, valid: true });
    }
  }
  for (const dangling of danglingLinks(graph, activeEntries)) {
    const file = dangling.from.startsWith(`${dangling.scope}:`)
      ? dangling.from.slice(dangling.scope.length + 1)
      : dangling.from;
    issues.push(
      makeIssue(
        'warn',
        'DANGLING_LINK',
        dangling.scope,
        `link [[${dangling.target}]] does not resolve to any memory`,
        file,
      ),
    );
  }
  for (const item of activeEntries) {
    for (const link of parseLinks(item.body)) {
      const target = resolve(link.target, item.scope);
      if (target && target.status !== 'active') {
        issues.push(
          makeIssue(
            'warn',
            'LINK_TO_INVALID',
            item.scope,
            `link [[${link.target}]] points to discarded memory (status: ${target.status})`,
            item.file,
          ),
        );
      }
    }
  }

  // 4. supersedes integrity.
  for (const rv of rootViews) {
    for (const view of rv.views) {
      if (!view.valid) continue;
      const supersedes = view.meta.supersedes;
      if (typeof supersedes !== 'string' || supersedes.trim() === '') continue;
      const target = resolve(supersedes, rv.scope);
      if (!target) {
        issues.push(
          makeIssue(
            'error',
            'SUPERSEDES_MISSING',
            rv.scope,
            `supersedes target "${supersedes}" does not exist`,
            view.file,
          ),
        );
      } else if (target.status !== 'invalid') {
        issues.push(
          makeIssue(
            'error',
            'SUPERSEDES_NOT_INVALID',
            rv.scope,
            `supersedes target "${supersedes}" must be invalid (current status: ${target.status})`,
            view.file,
          ),
        );
      }
    }
  }

  // 5. Index consistency per root, always-on budgets per root, merged index budget across roots.
  let mergedIndexLines = 0;
  let mergedIndexChars = 0;
  for (const rv of rootViews) {
    const scope = rv.scope;
    const root = rv.root;
    const views = rv.views;
    const indexText = typeof root.indexText === 'string' ? root.indexText : '';
    const indexLines = nonEmptyLines(indexText);
    const indexedFiles = new Set();
    for (const line of indexLines) {
      const parsedLine = parseIndexLine(line);
      if (!parsedLine) {
        issues.push(makeIssue('warn', 'INDEX_INVALID_LINE', scope, `unrecognized index line: ${line}`));
        continue;
      }
      const file = parsedLine.file;
      indexedFiles.add(file);
      const target = views.find(view => view.file === file);
      let reason = '';
      if (!target) reason = 'file does not exist';
      else if (!target.valid) reason = 'file is not a valid memory';
      else if (target.meta.status !== 'active') reason = `memory status is ${target.meta.status}`;
      else if (target.meta.layer !== 'on-file' || file === ALWAYS_ON_FILE) {
        reason = 'index may only list active on-file memories';
      }
      if (reason) {
        issues.push(
          makeIssue('error', 'INDEX_DANGLING', scope, `index line for "${file}" is invalid: ${reason}`, file),
        );
      }
    }
    for (const view of views) {
      if (!view.valid) continue;
      if (view.meta.status !== 'active') continue;
      if (view.meta.layer === 'on-file' && view.file !== ALWAYS_ON_FILE && !indexedFiles.has(view.file)) {
        issues.push(
          makeIssue(
            'error',
            'INDEX_MISSING',
            scope,
            `active on-file memory "${view.file}" is missing from MEMORY.md`,
            view.file,
          ),
        );
      }
    }

    const computed = computeUsage(views, indexLines);
    const indexUsage = root.usage?.index ?? computed.index;
    const alwaysUsage = root.usage?.alwaysOn ?? computed.alwaysOn;
    const scopeLimit = lim.alwaysOn[scope] ?? lim.alwaysOn.user;
    mergedIndexLines += Number(indexUsage.lines) || 0;
    mergedIndexChars += Number(indexUsage.chars) || 0;

    if (alwaysUsage.lines > scopeLimit.lines || alwaysUsage.chars > scopeLimit.chars) {
      issues.push(
        makeIssue(
          'warn',
          'ALWAYS_ON_OVER_BUDGET',
          scope,
          `always-on usage ${alwaysUsage.lines} lines / ${alwaysUsage.chars} chars exceeds budget ${scopeLimit.lines} lines / ${scopeLimit.chars} chars`,
          ALWAYS_ON_FILE,
        ),
      );
    }

    for (const view of views) {
      if (!view.valid || view.meta.status !== 'active') continue;
      if (view.meta.layer === 'on-file' && view.file !== ALWAYS_ON_FILE) {
        if (typeof view.body === 'string' && view.body.length > lim.bodyChars) {
          issues.push(
            makeIssue(
              'warn',
              'BODY_TOO_LONG',
              scope,
              `body length ${view.body.length} exceeds ${lim.bodyChars} chars`,
              view.file,
            ),
          );
        }
      }
    }
    if (computed.activeOnFile > lim.maxActivePerScope) {
      issues.push(
        makeIssue(
          'warn',
          'ACTIVE_LIMIT_EXCEEDED',
          scope,
          `${computed.activeOnFile} active on-file memories exceeds limit ${lim.maxActivePerScope}`,
        ),
      );
    }
  }

  if (mergedIndexLines > lim.index.lines || mergedIndexChars > lim.index.chars) {
    issues.push(
      makeIssue(
        'warn',
        'INDEX_OVER_BUDGET',
        'all',
        `merged index usage ${mergedIndexLines} lines / ${mergedIndexChars} chars exceeds budget ${lim.index.lines} lines / ${lim.index.chars} chars`,
      ),
    );
  }

  // 6. User-scope bodies must not carry project-specific absolute paths.
  const needles = new Set();
  const addNeedle = value => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed.length < 4) return;
    needles.add(trimmed);
    try {
      needles.add(path.resolve(trimmed));
    } catch {
      // ignore unresolvable paths
    }
  };
  for (const rv of rootViews) {
    if (rv.scope !== 'project') continue;
    addNeedle(rv.root.workspacePath);
    addNeedle(rv.root.cwd);
    addNeedle(rv.root.rootDir);
    for (const value of Array.isArray(rv.root.workspacePaths) ? rv.root.workspacePaths : []) {
      addNeedle(value);
    }
    if (typeof rv.root.rootDir === 'string' && rv.root.rootDir.trim()) {
      addNeedle(path.dirname(rv.root.rootDir));
    }
  }
  addNeedle(cwd);
  addNeedle(workspacePath);
  for (const value of Array.isArray(workspacePaths) ? workspacePaths : []) addNeedle(value);

  if (needles.size > 0) {
    const sortedNeedles = [...needles].sort((a, b) => b.length - a.length);
    for (const rv of rootViews) {
      if (rv.scope !== 'user') continue;
      for (const view of rv.views) {
        if (!view.valid || view.meta.status !== 'active') continue;
        const body = view.body ?? '';
        for (const needle of sortedNeedles) {
          if (needle && body.includes(needle)) {
            issues.push(
              makeIssue(
                'warn',
                'SUSPICIOUS_USER_CONTENT',
                'user',
                `user memory references project-specific path "${needle}"`,
                view.file,
              ),
            );
            break;
          }
        }
      }
    }
  }

  const errors = issues.filter(issue => issue.severity === 'error').length;
  const warnings = issues.filter(issue => issue.severity === 'warn').length;
  return { issues, counts: { errors, warnings } };
}
