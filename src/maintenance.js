// Apply a maintenance proposal to memory stores with optimistic revision checks.

import { SCOPES } from './constants.js';
import { renderMemoryFile, today } from './format.js';
import { isAlwaysOnFile, isSafeMemoryFile } from './paths.js';

const PROPOSAL_KINDS = ['update', 'retag', 'link', 'merge', 'discard', 'delete', 'move-scope'];

// Assign a stable positional id (p1, p2, ...) and default fields. index is 0-based.
export function normalizeProposal(proposal, index = 0) {
  const raw = proposal && typeof proposal === 'object' && !Array.isArray(proposal) ? proposal : {};
  const rawScope = typeof raw.scope === 'string' ? raw.scope.trim() : '';
  const targets = Array.isArray(raw.targets)
    ? raw.targets
        .filter(target => target && typeof target === 'object' && !Array.isArray(target))
        .map(target => ({
          file: typeof target.file === 'string' ? target.file.trim() : '',
          scope:
            typeof target.scope === 'string' && target.scope.trim()
              ? target.scope.trim()
              : rawScope,
          revision: typeof target.revision === 'string' ? target.revision.trim() : '',
        }))
    : [];
  const scope = rawScope || targets[0]?.scope || '';
  const changes =
    raw.changes && typeof raw.changes === 'object' && !Array.isArray(raw.changes) ? { ...raw.changes } : {};
  const n = Number.isInteger(index) && index >= 0 ? index + 1 : 1;
  return {
    id: `p${n}`,
    kind: typeof raw.kind === 'string' ? raw.kind.trim() : '',
    scope,
    targets,
    rationale: typeof raw.rationale === 'string' ? raw.rationale.trim() : '',
    changes,
  };
}

function pickContentChanges(changes) {
  const out = {};
  if (!changes || typeof changes !== 'object') return out;
  if (changes.title !== undefined) out.title = changes.title;
  if (changes.description !== undefined) out.description = changes.description;
  if (changes.tags !== undefined) out.tags = changes.tags;
  if (changes.body !== undefined) out.body = changes.body;
  return out;
}

function appliedResult(kind, scope, targets, extra = {}) {
  return {
    ok: true,
    applied: {
      kind,
      scope,
      targets: targets.map(target => ({ scope: target.scope, file: target.file })),
      files: targets.map(target => `${target.scope}:${target.file}`),
      ...extra,
    },
  };
}

async function checkTargets(targets, stores) {
  for (const target of targets) {
    const store = stores[target.scope];
    let entry;
    try {
      entry = await store.readFile(target.file);
    } catch (err) {
      if (err && err.code === 'MEMORY_NOT_FOUND') {
        return {
          reason: 'not_found',
          scope: target.scope,
          file: target.file,
          expectedRevision: target.revision,
          actualRevision: null,
        };
      }
      throw err;
    }
    if (entry.revision !== target.revision) {
      return {
        reason: 'stale',
        scope: target.scope,
        file: target.file,
        expectedRevision: target.revision,
        actualRevision: entry.revision,
      };
    }
  }
  return null;
}

async function applyUpdateLike(p, stores) {
  const target = p.targets[0];
  const store = stores[target.scope];
  const changes = pickContentChanges(p.changes);
  if (Object.keys(changes).length === 0) {
    return { ok: false, error: `${p.kind} requires at least one of title, description, tags, body` };
  }
  await store.updateFile(target.file, { ...changes, expectedRevision: target.revision });
  return appliedResult(p.kind, target.scope, p.targets);
}

// Read every target before mutating so a mid-way failure can restore the originals.
async function snapshotTargets(targets, stores) {
  const snapshots = new Map();
  for (const target of targets) {
    const entry = await stores[target.scope].readFile(target.file);
    snapshots.set(`${target.scope}:${target.file}`, entry.content);
  }
  return snapshots;
}

// Restore already-mutated targets with their original text; report what could not be restored.
// The expectedRevision guards against clobbering a concurrent edit made after our write.
async function rollbackModified(modified, snapshots, stores) {
  const errors = [];
  const remaining = [];
  for (const item of modified) {
    const target = item.target ?? item;
    const key = `${target.scope}:${target.file}`;
    const original = snapshots.get(key);
    if (original === undefined) {
      errors.push(`${key}: original snapshot missing`);
      remaining.push(key);
      continue;
    }
    try {
      const options = item.revision ? { expectedRevision: item.revision } : {};
      await stores[target.scope].writeFile(target.file, original, options);
    } catch (err) {
      errors.push(`${key}: ${err?.message ?? String(err)}`);
      remaining.push(key);
    }
  }
  return {
    rolledBack: errors.length === 0,
    ...(errors.length > 0 ? { rollbackError: errors.join('; ') } : {}),
    ...(remaining.length > 0 ? { remaining } : {}),
  };
}

function failureResult(err, rollback = {}) {
  return {
    ok: false,
    error: err?.message ?? String(err),
    rolledBack: rollback.rolledBack === true,
    ...(rollback.rollbackError === undefined ? {} : { rollbackError: rollback.rollbackError }),
    ...(rollback.remaining === undefined ? {} : { remaining: rollback.remaining }),
  };
}

async function applyMerge(p, stores) {
  if (p.targets.length < 2) return { ok: false, error: 'merge requires at least two targets' };
  const [keep, ...rest] = p.targets;
  const keepStore = stores[keep.scope];
  const changes = pickContentChanges(p.changes);
  let snapshots;
  try {
    snapshots = await snapshotTargets(p.targets, stores);
  } catch (err) {
    return failureResult(err, { rolledBack: true });
  }
  const modified = [];
  try {
    const keepEntry = await keepStore.updateFile(keep.file, { ...changes, expectedRevision: keep.revision });
    modified.push({ target: keep, revision: keepEntry?.revision });
    const invalidated = [];
    for (const target of rest) {
      const entry = await stores[target.scope].setStatus(target.file, 'invalid', target.revision);
      modified.push({ target, revision: entry?.revision });
      invalidated.push(target);
    }
    return appliedResult('merge', keep.scope, p.targets, {
      kept: `${keep.scope}:${keep.file}`,
      invalidated: invalidated.map(target => `${target.scope}:${target.file}`),
    });
  } catch (err) {
    return failureResult(err, await rollbackModified(modified, snapshots, stores));
  }
}

async function applyDiscard(p, stores) {
  let snapshots;
  try {
    snapshots = await snapshotTargets(p.targets, stores);
  } catch (err) {
    return failureResult(err, { rolledBack: true });
  }
  const modified = [];
  try {
    for (const target of p.targets) {
      const entry = await stores[target.scope].setStatus(target.file, 'invalid', target.revision);
      modified.push({ target, revision: entry?.revision });
    }
    return appliedResult('discard', p.targets[0].scope, p.targets);
  } catch (err) {
    return failureResult(err, await rollbackModified(modified, snapshots, stores));
  }
}

async function applyDelete(p, stores) {
  const batches = [];
  try {
    for (const target of p.targets) {
      const result = await stores[target.scope].deleteToTrash(target.file);
      batches.push({ scope: target.scope, file: target.file, batch: result.batch });
    }
    return appliedResult('delete', p.targets[0].scope, p.targets, { batches });
  } catch (err) {
    const errors = [];
    const remaining = [];
    for (const item of batches) {
      try {
        await stores[item.scope].restoreTrash(item.batch, item.file);
      } catch (restoreErr) {
        errors.push(`${item.scope}:${item.file}: ${restoreErr?.message ?? String(restoreErr)}`);
        remaining.push(`${item.scope}:${item.file}`);
      }
    }
    return failureResult(err, {
      rolledBack: errors.length === 0,
      ...(errors.length > 0 ? { rollbackError: errors.join('; ') } : {}),
      ...(remaining.length > 0 ? { remaining } : {}),
    });
  }
}

async function applyMoveScope(p, stores) {
  const target = p.targets[0];
  const toScope = p.changes?.toScope;
  if (!SCOPES.includes(toScope)) {
    return { ok: false, error: 'move-scope requires changes.toScope to be "user" or "project"' };
  }
  if (toScope === target.scope) {
    return { ok: false, error: `memory is already in scope "${toScope}"` };
  }
  const sourceStore = stores[target.scope];
  const destStore = stores[toScope];
  if (!destStore) return { ok: false, error: `store not available for scope: ${toScope}` };

  const entry = await sourceStore.readFile(target.file);
  if (entry.revision !== target.revision) {
    return {
      ok: false,
      skipped: {
        reason: 'stale',
        scope: target.scope,
        file: target.file,
        expectedRevision: target.revision,
        actualRevision: entry.revision,
      },
    };
  }
  if (!entry.valid) {
    return { ok: false, error: `memory is not valid and cannot be moved: ${target.file}` };
  }
  try {
    await destStore.readFile(target.file);
    return { ok: false, error: `target memory already exists in ${toScope} scope: ${target.file}` };
  } catch (err) {
    if (!err || err.code !== 'MEMORY_NOT_FOUND') throw err;
  }

  const meta = { ...entry.meta, scope: toScope, updated: today() };
  const content = renderMemoryFile(meta, entry.body);
  const trashed = await sourceStore.deleteToTrash(target.file);
  try {
    await destStore.writeFile(target.file, content);
  } catch (err) {
    try {
      await sourceStore.restoreTrash(trashed.batch, target.file);
    } catch (restoreErr) {
      return failureResult(err, {
        rolledBack: false,
        rollbackError: restoreErr?.message ?? String(restoreErr),
        remaining: [`${target.scope}:${target.file}`],
      });
    }
    return { ok: false, error: err?.message ?? String(err), rolledBack: true };
  }
  return appliedResult('move-scope', target.scope, p.targets, {
    toScope,
    files: [`${target.scope}:${target.file}`, `${toScope}:${target.file}`],
    from: `${target.scope}:${target.file}`,
    to: `${toScope}:${target.file}`,
    trashBatch: trashed.batch,
  });
}

export async function applyProposal(proposal, { userStore, projectStore } = {}) {
  const p = normalizeProposal(proposal, 0);
  const stores = { user: userStore, project: projectStore };

  if (!p.kind) return { ok: false, error: 'proposal kind is required' };
  if (!PROPOSAL_KINDS.includes(p.kind)) return { ok: false, error: `unsupported proposal kind: ${p.kind}` };
  if (p.targets.length === 0) return { ok: false, error: 'proposal has no targets' };

  const seen = new Set();
  for (const target of p.targets) {
    if (!SCOPES.includes(target.scope)) {
      return { ok: false, error: `invalid target scope: ${String(target.scope)}` };
    }
    if (!isSafeMemoryFile(target.file)) {
      return { ok: false, error: `invalid target file: ${String(target.file)}` };
    }
    if (isAlwaysOnFile(target.file)) {
      return { ok: false, error: `always-on rules are not part of maintenance proposals: ${target.file}` };
    }
    if (!target.revision) return { ok: false, error: `target revision is required: ${target.file}` };
    if (!stores[target.scope]) {
      return { ok: false, error: `store not available for scope: ${target.scope}` };
    }
    const key = `${target.scope}:${target.file}`;
    if (seen.has(key)) return { ok: false, error: `duplicate target: ${key}` };
    seen.add(key);
  }

  try {
    const stale = await checkTargets(p.targets, stores);
    if (stale) return { ok: false, skipped: stale };
    switch (p.kind) {
      case 'update':
      case 'retag':
      case 'link':
        return await applyUpdateLike(p, stores);
      case 'merge':
        return await applyMerge(p, stores);
      case 'discard':
        return await applyDiscard(p, stores);
      case 'delete':
        return await applyDelete(p, stores);
      case 'move-scope':
        return await applyMoveScope(p, stores);
      default:
        return { ok: false, error: `unsupported proposal kind: ${p.kind}` };
    }
  } catch (err) {
    if (err && err.code === 'MEMORY_STALE') {
      return { ok: false, skipped: { reason: 'stale', message: err.message } };
    }
    if (err && err.code === 'MEMORY_NOT_FOUND') {
      return { ok: false, skipped: { reason: 'not_found', message: err.message } };
    }
    return { ok: false, error: err?.message ?? String(err) };
  }
}
