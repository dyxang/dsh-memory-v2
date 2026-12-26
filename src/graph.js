// Live relationship graph built from entries: shared tags, [[name]] links and supersedes.

import { SCOPES } from './constants.js';
import { parseLinks, parseMemoryFile } from './format.js';

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function nodeId(scope, file) {
  return `${scope}:${file}`;
}

function isUsableEntry(entry) {
  return Boolean(
    entry &&
      typeof entry === 'object' &&
      typeof entry.file === 'string' &&
      entry.valid !== false &&
      entry.meta &&
      typeof entry.meta === 'object' &&
      typeof entry.meta.name === 'string' &&
      entry.meta.name !== '',
  );
}

function entryBody(entry) {
  if (typeof entry.body === 'string') return entry.body;
  if (typeof entry.content === 'string') return parseMemoryFile(entry.content).body;
  return '';
}

function toNode(entry, scope) {
  const meta = entry.meta ?? {};
  return {
    id: nodeId(scope, entry.file),
    file: entry.file,
    scope,
    name: meta.name ?? '',
    title: meta.title ?? '',
    description: meta.description ?? '',
    type: meta.type ?? '',
    layer: meta.layer ?? '',
    tags: Array.isArray(meta.tags) ? [...meta.tags] : [],
    status: meta.status ?? '',
  };
}

function toPointer(node) {
  return {
    id: node.id,
    file: node.file,
    scope: node.scope,
    name: node.name,
    title: node.title,
    description: node.description,
    type: node.type,
    layer: node.layer,
    tags: [...(node.tags ?? [])],
    status: node.status,
  };
}

function buildNameMaps(nodes) {
  const byScopeName = { user: new Map(), project: new Map() };
  for (const node of nodes) {
    const map = byScopeName[node.scope];
    if (!map || !node.name) continue;
    if (!map.has(node.name)) map.set(node.name, node);
  }
  return byScopeName;
}

function resolveName(byScopeName, name, fromScope) {
  if (!name) return null;
  const same = byScopeName[fromScope]?.get(name);
  if (same) return same;
  const other = fromScope === 'user' ? 'project' : 'user';
  return byScopeName[other]?.get(name) ?? null;
}

export function buildGraph({ userEntries = [], projectEntries = [] } = {}) {
  const sorted = {
    user: [...(Array.isArray(userEntries) ? userEntries : [])]
      .filter(isUsableEntry)
      .sort((a, b) => compareStrings(a.file, b.file)),
    project: [...(Array.isArray(projectEntries) ? projectEntries : [])]
      .filter(isUsableEntry)
      .sort((a, b) => compareStrings(a.file, b.file)),
  };

  const nodes = [];
  for (const scope of SCOPES) {
    for (const entry of sorted[scope]) nodes.push(toNode(entry, scope));
  }
  const byScopeName = buildNameMaps(nodes);
  const edges = [];
  const edgeSeen = new Set();
  const addEdge = edge => {
    const key = `${edge.kind}|${edge.source}|${edge.target}|${edge.tag ?? ''}`;
    if (edgeSeen.has(key)) return;
    edgeSeen.add(key);
    edges.push(edge);
  };

  // Shared tags: one undirected edge per (node pair, tag), source < target.
  const byTag = new Map();
  for (const node of nodes) {
    const uniqueTags = [...new Set(node.tags.filter(tag => typeof tag === 'string' && tag !== ''))];
    for (const tag of uniqueTags) {
      const list = byTag.get(tag) ?? [];
      list.push(node);
      byTag.set(tag, list);
    }
  }
  for (const tag of [...byTag.keys()].sort(compareStrings)) {
    const list = byTag.get(tag).slice().sort((a, b) => compareStrings(a.id, b.id));
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        addEdge({ source: list[i].id, target: list[j].id, kind: 'tag', tag });
      }
    }
  }

  // Directed link and supersedes edges.
  for (const scope of SCOPES) {
    for (const entry of sorted[scope]) {
      const source = nodeId(scope, entry.file);
      for (const link of parseLinks(entryBody(entry))) {
        const target = resolveName(byScopeName, link.target, scope);
        if (!target || target.id === source) continue;
        addEdge({ source, target: target.id, kind: 'link' });
      }
      const supersedes = entry.meta?.supersedes;
      if (typeof supersedes === 'string' && supersedes !== '') {
        const target = resolveName(byScopeName, supersedes, scope);
        if (target && target.id !== source) {
          addEdge({ source, target: target.id, kind: 'supersedes' });
        }
      }
    }
  }

  edges.sort(
    (a, b) =>
      compareStrings(a.source, b.source) ||
      compareStrings(a.target, b.target) ||
      compareStrings(a.kind, b.kind) ||
      compareStrings(a.tag ?? '', b.tag ?? ''),
  );

  // Active nodes connected only by supersedes still count as isolated per contract.
  const connected = new Set();
  for (const edge of edges) {
    if (edge.kind === 'link' || edge.kind === 'tag') {
      connected.add(edge.source);
      connected.add(edge.target);
    }
  }
  const isolated = nodes
    .filter(node => node.status === 'active' && !connected.has(node.id))
    .map(node => node.id);

  return { nodes, edges, isolated };
}

export function neighborsFor(graph, nodeIdValue, { limit = 20 } = {}) {
  const empty = {
    outLinks: [],
    backlinks: [],
    sameTag: [],
    totals: { outLinks: 0, backlinks: 0, sameTag: 0 },
  };
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return empty;
  const nodeById = new Map(graph.nodes.map(node => [node.id, node]));
  if (!nodeById.has(nodeIdValue)) return empty;

  const out = new Set();
  const back = new Set();
  const sameTag = new Set();
  for (const edge of graph.edges) {
    if (edge.kind === 'link') {
      if (edge.source === nodeIdValue && edge.target !== nodeIdValue) out.add(edge.target);
      else if (edge.target === nodeIdValue && edge.source !== nodeIdValue) back.add(edge.source);
    } else if (edge.kind === 'tag') {
      if (edge.source === nodeIdValue) sameTag.add(edge.target);
      else if (edge.target === nodeIdValue) sameTag.add(edge.source);
    }
  }
  const pointers = ids =>
    [...ids]
      .map(id => nodeById.get(id))
      .filter(Boolean)
      .map(toPointer)
      .sort((a, b) => compareStrings(a.id, b.id));
  const outAll = pointers(out);
  const backAll = pointers(back);
  const tagAll = pointers(sameTag);
  const cap = Number.isInteger(limit) && limit >= 0 ? limit : 20;
  return {
    outLinks: outAll.slice(0, cap),
    backlinks: backAll.slice(0, cap),
    sameTag: tagAll.slice(0, cap),
    totals: { outLinks: outAll.length, backlinks: backAll.length, sameTag: tagAll.length },
  };
}

function normalizeEntryList(entries) {
  if (Array.isArray(entries)) {
    return entries.map(item => {
      if (item && typeof item === 'object' && item.entry && typeof item.entry === 'object') {
        return {
          entry: item.entry,
          scope: item.scope ?? item.entry.scope ?? item.entry.meta?.scope,
        };
      }
      return { entry: item, scope: item?.scope ?? item?.meta?.scope };
    });
  }
  if (entries && typeof entries === 'object') {
    const out = [];
    for (const [key, scope] of [
      ['userEntries', 'user'],
      ['projectEntries', 'project'],
      ['user', 'user'],
      ['project', 'project'],
    ]) {
      if (!Array.isArray(entries[key])) continue;
      for (const entry of entries[key]) out.push({ entry, scope });
    }
    return out;
  }
  return [];
}

// Links whose target name cannot be resolved in the graph.
export function danglingLinks(graph, entries) {
  const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const byScopeName = buildNameMaps(nodes);
  const out = [];
  const seen = new Set();
  for (const item of normalizeEntryList(entries)) {
    const { entry } = item;
    if (!entry || typeof entry !== 'object' || typeof entry.file !== 'string') continue;
    if (entry.valid === false) continue;
    const scope = item.scope ?? entry.meta?.scope;
    if (!SCOPES.includes(scope)) continue;
    for (const link of parseLinks(entryBody(entry))) {
      if (resolveName(byScopeName, link.target, scope)) continue;
      const from = nodeId(scope, entry.file);
      const key = `${from}|${link.target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ from, target: link.target, scope });
    }
  }
  return out;
}

/**
 * Graph view for the settings page: one hub per tag instead of an all-pairs
 * clique. The semantic graph above stays unchanged for tool neighbor lookup.
 */
export function buildGraphView({ userEntries = [], projectEntries = [] } = {}) {
  const graph = buildGraph({ userEntries, projectEntries });
  const memories = graph.nodes.map(node => ({ ...node, kind: 'memory' }));
  const tagCounts = new Map();
  for (const node of memories) {
    for (const tag of new Set(Array.isArray(node.tags) ? node.tags : [])) {
      if (typeof tag !== 'string' || tag.length === 0) continue;
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  // A tag carried by one memory is not a shared relationship: drawing a
  // one-legged hub for it would make every isolated memory look connected.
  const tags = new Map();
  for (const [tag, count] of tagCounts) {
    if (count < 2) continue;
    tags.set(tag, { id: `tag:${tag}`, kind: 'tag', label: tag, count });
  }
  const edges = graph.edges.filter(edge => edge.kind !== 'tag').map(edge => ({ ...edge }));
  for (const node of memories) {
    for (const tag of new Set(Array.isArray(node.tags) ? node.tags : [])) {
      if (!tags.has(tag)) continue;
      edges.push({ source: node.id, target: tags.get(tag).id, kind: 'tag' });
    }
  }
  edges.sort(
    (a, b) =>
      compareStrings(a.source, b.source) ||
      compareStrings(a.target, b.target) ||
      compareStrings(a.kind, b.kind),
  );
  const degree = new Map();
  for (const edge of edges) {
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
  }
  const nodes = [...memories, ...[...tags.values()].sort((a, b) => compareStrings(a.label, b.label))];
  const isolated = memories.filter(node => !degree.has(node.id)).map(node => node.id);
  return { nodes, edges, isolated };
}
