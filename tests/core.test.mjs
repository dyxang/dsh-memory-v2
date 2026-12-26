import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  ALWAYS_ON_FILE,
  MEMORY_INDEX_NAME,
  TYPES,
  SCOPES,
  LAYERS,
  STATUSES,
  DEFAULT_LIMITS,
  CONFIG_DEFAULTS,
  MEMORY_SECTION_ORDER,
  MEMORY_INDEX_ORDER,
  normalizeConfig,
  limitsFor,
} from '../src/constants.js';
import {
  slugify,
  today,
  normalizeBody,
  parseMemoryFile,
  renderMemoryFile,
  validateMemoryMeta,
  parseLinks,
  isSlug,
  isIsoDate,
  formatIndexLine,
  parseIndexLine,
  nonEmptyLines,
  rulesFromBody,
} from '../src/format.js';
import {
  resolveStorageRoot,
  resolveUserMemoryRoot,
  resolveProjectMemoryRoot,
  isSafeMemoryFile,
  resolveMemoryPath,
  isAlwaysOnFile,
  isIndexFile,
  isPathInside,
} from '../src/paths.js';
import { withRootLock, atomicWriteFile, ensureDir } from '../src/fs.js';
import { MemoryStore, revisionOf } from '../src/store.js';
import { buildGraph, buildGraphView, neighborsFor, danglingLinks } from '../src/graph.js';
import { auditMemory } from '../src/audit.js';
import { alwaysOnUsage } from '../src/layers.js';
import { formatAgentPromptView } from '../src/agent-view.js';
import {
  buildMemoryContent,
  buildMaintenancePrompt,
  buildMaintenanceRepairPrompt,
  parseMaintenanceResponse,
} from '../src/prompt.js';
import { applyProposal, normalizeProposal } from '../src/maintenance.js';
import {
  planConsolidation,
  applyConsolidationOperation,
  rewriteArchivedLinks,
  compactText,
  extractKeyInfo,
  detectConflict,
} from '../src/consolidate.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function tempDir(t, prefix = 'dsh-memory-core-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function isCaseSensitiveFs(dir) {
  const base = `.case-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const lower = path.join(dir, base);
  const upper = path.join(dir, base.toUpperCase());
  await fs.writeFile(lower, 'x');
  try {
    await fs.stat(upper);
    return false;
  } catch {
    return true;
  } finally {
    await fs.rm(lower, { force: true });
  }
}

function memoryMeta(overrides = {}) {
  return {
    name: 'sample-memory',
    title: '示例记忆',
    description: '一句话描述',
    type: 'semantic',
    scope: 'project',
    layer: 'on-file',
    tags: ['tag-a'],
    status: 'active',
    created: '2026-12-20',
    updated: '2026-12-25',
    ...overrides,
  };
}

function memoryText(overrides = {}, body = '正文内容') {
  return renderMemoryFile(memoryMeta(overrides), body);
}

function nameOf(file) {
  return file.replace(/\.md$/, '');
}

async function putMemory(store, file, overrides = {}, body = '正文内容') {
  const meta = memoryMeta({
    name: file === ALWAYS_ON_FILE ? 'always-on' : nameOf(file),
    scope: store.scope,
    layer: file === ALWAYS_ON_FILE ? 'always-on' : 'on-file',
    ...overrides,
  });
  return store.writeFile(file, renderMemoryFile(meta, body));
}

function compactStamp(date) {
  const pad = n => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function graphEntry(file, options = {}) {
  const {
    scope = 'project',
    status = 'active',
    tags = ['t'],
    body = '',
    supersedes,
    valid = true,
    name = nameOf(file),
  } = options;
  const meta = memoryMeta({
    name,
    scope,
    tags,
    status,
    ...(supersedes ? { supersedes } : {}),
  });
  return { file, valid, meta, body };
}

// ---------------------------------------------------------------------------
// constants
// ---------------------------------------------------------------------------

test('constants: exported enums, defaults and budget helpers', () => {
  assert.equal(MEMORY_INDEX_NAME, 'MEMORY.md');
  assert.equal(ALWAYS_ON_FILE, 'always-on.md');
  assert.deepEqual(TYPES, ['semantic', 'episodic', 'procedural']);
  assert.deepEqual(SCOPES, ['user', 'project']);
  assert.deepEqual(LAYERS, ['always-on', 'on-file']);
  assert.deepEqual(STATUSES, ['active', 'invalid']);
  assert.equal(MEMORY_SECTION_ORDER, 450);
  assert.equal(MEMORY_INDEX_ORDER, 460);
  assert.deepEqual(CONFIG_DEFAULTS, {
    enabled: true,
    storageRoot: '',
    injectRules: true,
    injectIndex: true,
    allowMemoryWrites: true,
    maintenanceProvider: '',
    maintenanceModel: '',
    maintenanceReasoningEffort: '',
    alwaysOnUserLines: 40,
    alwaysOnUserChars: 4000,
    alwaysOnProjectLines: 20,
    alwaysOnProjectChars: 1600,
    indexLines: 200,
    indexChars: 25000,
    bodyChars: 2000,
    maxActivePerScope: 100,
  });
  assert.deepEqual(limitsFor(CONFIG_DEFAULTS), DEFAULT_LIMITS);
  assert.deepEqual(DEFAULT_LIMITS, {
    alwaysOn: {
      user: { lines: 40, chars: 4000 },
      project: { lines: 20, chars: 1600 },
    },
    index: { lines: 200, chars: 25000 },
    bodyChars: 2000,
    maxActivePerScope: 100,
  });

  const merged = normalizeConfig({ storageRoot: ' /tmp/mem ', enabled: false, indexLines: '15', bodyChars: -3, bogus: 1 });
  assert.equal(merged.storageRoot, '/tmp/mem');
  assert.equal(merged.enabled, false);
  assert.equal(merged.indexLines, 15);
  assert.equal(merged.bodyChars, 2000);
  assert.equal(merged.bogus, undefined);
  assert.equal(merged.alwaysOnUserLines, 40);
  assert.equal(normalizeConfig(undefined).enabled, true);
  assert.equal(normalizeConfig({ allowMemoryWrites: 'false' }).allowMemoryWrites, false);
  assert.equal(normalizeConfig({ allowMemoryWrites: 'true' }).allowMemoryWrites, true);
});

// ---------------------------------------------------------------------------
// format
// ---------------------------------------------------------------------------

test('format: slugify and today', () => {
  assert.equal(slugify('Price Adjustment Grouping Rule'), 'price-adjustment-grouping-rule');
  assert.equal(slugify('  Hello__World!! '), 'hello-world');
  assert.equal(slugify('Café Déjà Vu'), 'cafe-deja-vu');
  assert.equal(slugify(''), '');
  assert.equal(slugify('中文'), '');
  const now = new Date();
  const expected = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  assert.equal(today(), expected);
  assert.match(today(), /^\d{4}-\d{2}-\d{2}$/);
});

test('format: parseMemoryFile parses the documented example', () => {
  const text = `---
name: price-adjustment-grouping-rule
title: 调价分组口径
description: 同价同调按同一物料（名称+型号规格+单位）同价
type: semantic
scope: project
layer: on-file
tags: [price-adjustment, workbook]
status: active
created: 2026-12-22
updated: 2026-12-25
source: session-3e782922
---

调价分组键是名称、型号规格、单位三者完全一致；原单价相同但物料不同的行各自调整。相关脚本陷阱见 [[price-adjustment-script-traps]]。
`;
  const parsed = parseMemoryFile(text);
  assert.equal(parsed.hasFrontmatter, true);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.meta, {
    name: 'price-adjustment-grouping-rule',
    title: '调价分组口径',
    description: '同价同调按同一物料（名称+型号规格+单位）同价',
    type: 'semantic',
    scope: 'project',
    layer: 'on-file',
    tags: ['price-adjustment', 'workbook'],
    status: 'active',
    created: '2026-12-22',
    updated: '2026-12-25',
    source: 'session-3e782922',
  });
  assert.ok(parsed.body.startsWith('调价分组键是'));
  assert.ok(!parsed.body.startsWith('\n'));
  assert.ok(!parsed.body.endsWith('\n'));
});

test('format: parseMemoryFile supports block lists and quoted scalars', () => {
  const text = `---
name: quoted-memory
title: "标题: 带冒号"
description: 'it''s a "test"'
type: procedural
scope: user
layer: on-file
tags:
  - one-tag
  - "two-tag"
status: active
created: 2026-12-01
updated: 2026-12-02
---
body`;
  const parsed = parseMemoryFile(text);
  assert.equal(parsed.hasFrontmatter, true);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.meta.title, '标题: 带冒号');
  assert.equal(parsed.meta.description, 'it\'s a "test"');
  assert.deepEqual(parsed.meta.tags, ['one-tag', 'two-tag']);
  assert.equal(parsed.body, 'body');
});

test('format: parseMemoryFile records errors without throwing', () => {
  const plain = parseMemoryFile('plain text');
  assert.equal(plain.hasFrontmatter, false);
  assert.deepEqual(plain.meta, {});
  assert.ok(plain.errors.includes('missing frontmatter'));
  assert.equal(plain.body, 'plain text');

  const unterminated = parseMemoryFile('---\nname: a\nbody');
  assert.equal(unterminated.hasFrontmatter, false);
  assert.ok(unterminated.errors.includes('unterminated frontmatter'));

  const badLine = parseMemoryFile('---\nname a\n---\nbody');
  assert.equal(badLine.hasFrontmatter, true);
  assert.equal(badLine.errors.length, 1);
  assert.ok(badLine.errors[0].includes('invalid frontmatter line'));

  const duplicate = parseMemoryFile('---\nname: a\nname: b\n---\nbody');
  assert.ok(duplicate.errors.some(err => err.includes('duplicate field')));

  const orphanItem = parseMemoryFile('---\n- a\n---\nbody');
  assert.ok(orphanItem.errors.some(err => err.includes('list item without')));

  const badList = parseMemoryFile('---\ntags: [a, b\n---\nbody');
  assert.ok(badList.errors.some(err => err.includes('missing closing')));

  const badQuote = parseMemoryFile('---\ntitle: "abc\n---\nbody');
  assert.ok(badQuote.errors.some(err => err.includes('unterminated')));
});

test('format: renderMemoryFile canonical order, quoting, optional fields and round-trip', () => {
  const meta = memoryMeta({
    title: '带: 冒号 "引号"',
    description: '描述 #tag',
    source: 'session-1',
    supersedes: 'old-memory',
  });
  const rendered = renderMemoryFile(meta, '第一行\n第二行');
  const lines = rendered.split('\n');
  assert.equal(lines[0], '---');
  const close = lines.indexOf('---', 1);
  const fieldNames = lines.slice(1, close).map(line => line.split(':')[0]);
  assert.deepEqual(fieldNames, [
    'name',
    'title',
    'description',
    'type',
    'scope',
    'layer',
    'tags',
    'status',
    'created',
    'updated',
    'source',
    'supersedes',
  ]);
  assert.ok(rendered.includes('tags: [tag-a]'));
  assert.ok(rendered.includes('\n---\n\n第一行\n第二行\n'));

  const parsed = parseMemoryFile(rendered);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.meta.title, meta.title);
  assert.equal(parsed.meta.description, meta.description);
  assert.equal(parsed.meta.source, 'session-1');
  assert.equal(parsed.meta.supersedes, 'old-memory');
  assert.equal(parsed.body, '第一行\n第二行');

  const minimal = renderMemoryFile(memoryMeta(), 'body');
  assert.ok(!minimal.includes('source:'));
  assert.ok(!minimal.includes('supersedes:'));
  assert.equal(parseMemoryFile(minimal).body, 'body');

  const emptyBody = renderMemoryFile(memoryMeta(), '');
  assert.equal(parseMemoryFile(emptyBody).body, '');
  assert.ok(emptyBody.endsWith('---\n'));
});

test('format: normalizeBody drops every blank line and keeps non-empty lines intact', () => {
  assert.equal(normalizeBody('\n第一行\n\n  第二行  \n \t\n第三行\n\n'), '第一行\n  第二行  \n第三行');
  assert.equal(normalizeBody('   \n\t\n'), '');
  assert.equal(normalizeBody('a\r\n\r\nb\r\n'), 'a\nb');

  const rendered = renderMemoryFile(memoryMeta(), '第一行\n\n第二行\n \n第三行');
  assert.ok(rendered.endsWith('\n---\n\n第一行\n第二行\n第三行\n'));
  assert.equal(parseMemoryFile(rendered).body, '第一行\n第二行\n第三行');

  const parsed = parseMemoryFile('---\nname: a\n---\n\n第一行\n\n第二行\n\n');
  assert.equal(parsed.body, '第一行\n第二行');
});

test('format: validateMemoryMeta checks enums, name, scope, layer, tags and dates', () => {
  const options = { scope: 'project', file: 'sample-memory.md' };
  assert.deepEqual(validateMemoryMeta(memoryMeta(), options), { ok: true, errors: [] });

  const scopeMismatch = validateMemoryMeta(memoryMeta({ scope: 'user' }), options);
  assert.equal(scopeMismatch.ok, false);
  assert.ok(scopeMismatch.errors.some(err => err.includes('scope')));

  assert.equal(validateMemoryMeta(memoryMeta({ layer: 'always-on' }), options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ name: 'other' }), options).ok, false);
  assert.equal(
    validateMemoryMeta(memoryMeta({ name: 'sample-memory' }), { scope: 'project', file: 'other.md' }).ok,
    false,
  );
  assert.equal(validateMemoryMeta(memoryMeta({ type: 'bogus' }), options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ status: 'bogus' }), options).ok, false);

  const alwaysOnMeta = memoryMeta({ name: 'always-on', layer: 'always-on', scope: 'user' });
  assert.equal(validateMemoryMeta(alwaysOnMeta, { scope: 'user', file: ALWAYS_ON_FILE }).ok, true);
  assert.equal(validateMemoryMeta(alwaysOnMeta, { scope: 'user', file: 'other.md' }).ok, false);
  assert.equal(
    validateMemoryMeta(memoryMeta({ name: 'always-on', layer: 'on-file' }), { scope: 'project', file: ALWAYS_ON_FILE }).ok,
    false,
  );

  assert.equal(validateMemoryMeta(memoryMeta({ tags: [] }), options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ tags: ['a', 'a'] }), options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ tags: ['Bad_Tag'] }), options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ tags: ['a'.repeat(33)] }), options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ tags: ['a'.repeat(32)] }), options).ok, true);
  assert.equal(validateMemoryMeta(memoryMeta({ tags: 'not-array' }), options).ok, false);

  assert.equal(validateMemoryMeta(memoryMeta({ created: '2026-02-30' }), options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ updated: '2026-2-3' }), options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ updated: '2026-12-31' }), options).ok, true);

  assert.equal(validateMemoryMeta(memoryMeta({ title: '' }), options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ title: 'a\nb' }), options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ description: '' }), options).ok, false);
  assert.equal(validateMemoryMeta({}, options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ supersedes: 'Bad_Name' }), options).ok, false);
  assert.equal(validateMemoryMeta(memoryMeta({ supersedes: 'sample-memory' }), options).ok, false);
});

test('format: validateMemoryMeta rejects MEMORY.md case variants', () => {
  for (const file of ['MEMORY.md', 'memory.md', 'Memory.md', 'mEmOrY.MD']) {
    const result = validateMemoryMeta(memoryMeta({ name: 'memory' }), { scope: 'project', file });
    assert.equal(result.ok, false, file);
    assert.ok(result.errors.some(err => err.includes('unsafe memory file name')), file);
  }
  assert.equal(
    validateMemoryMeta(memoryMeta({ name: 'memory-notes' }), { scope: 'project', file: 'memory-notes.md' }).ok,
    true,
  );
});

test('format: parseLinks, isSlug, isIsoDate and index line helpers', () => {
  assert.deepEqual(parseLinks('a [[one]] b [[two|别名]] c [[one]] [[ three ]]'), [
    { target: 'one' },
    { target: 'two', alias: '别名' },
    { target: 'three' },
  ]);
  assert.deepEqual(parseLinks('no links'), []);
  assert.deepEqual(parseLinks(''), []);

  for (const value of ['a', 'a-b', 'a1-b2', 'price-adjustment-grouping-rule']) {
    assert.equal(isSlug(value), true, value);
  }
  for (const value of ['', 'A', 'a--b', '-a', 'a-', 'a_b', '中文', 'a b', null]) {
    assert.equal(isSlug(value), false, String(value));
  }

  assert.equal(isIsoDate('2026-12-25'), true);
  assert.equal(isIsoDate('2024-02-29'), true);
  assert.equal(isIsoDate('2026-02-29'), false);
  assert.equal(isIsoDate('2026-13-01'), false);
  assert.equal(isIsoDate('2026-1-1'), false);
  assert.equal(isIsoDate(20261225), false);

  const line = formatIndexLine({
    file: 'sample-memory.md',
    title: '示例',
    description: '一句话',
    tags: ['tag-a', 'tag-b'],
  });
  assert.equal(line, '- [示例](sample-memory.md) — 一句话 · #tag-a #tag-b');
  assert.equal(
    formatIndexLine(memoryMeta({ title: '示例', description: '一句话', tags: ['tag-a', 'tag-b'] }), 'sample-memory.md'),
    line,
  );
  assert.deepEqual(parseIndexLine(line), {
    title: '示例',
    file: 'sample-memory.md',
    description: '一句话',
    tags: ['tag-a', 'tag-b'],
  });
  assert.equal(parseIndexLine('garbage'), null);
  assert.deepEqual(nonEmptyLines(' a \n\n b \n'), ['a', 'b']);
  assert.deepEqual(rulesFromBody('a\n\n<!-- x -->\nb <!-- y -->\n'), ['a', 'b']);
});

// ---------------------------------------------------------------------------
// paths
// ---------------------------------------------------------------------------

test('paths: storage root resolution order', () => {
  assert.equal(resolveStorageRoot({ storageRoot: '/custom/root' }, { DSH_HOME: '/dsh' }), '/custom/root');
  assert.equal(resolveStorageRoot({}, { DSH_HOME: '/dsh' }), path.resolve('/dsh/memories'));
  assert.equal(resolveStorageRoot({}, { HOME: '/home/tester' }), path.resolve('/home/tester/.dsh/memories'));
  assert.equal(resolveStorageRoot({ storageRoot: '~/mem' }, { HOME: '/home/tester' }), path.resolve('/home/tester/mem'));
  assert.equal(resolveStorageRoot({}, { DSH_HOME: '~/dsh', HOME: '/home/tester' }), path.resolve('/home/tester/dsh/memories'));
});

test('paths: user and project roots', () => {
  assert.equal(resolveUserMemoryRoot({ storageRoot: '/s' }), path.join('/s', 'user', 'memory'));
  assert.equal(
    resolveProjectMemoryRoot({ storageRoot: '/s', workspaceId: 'abc-123' }),
    path.join('/s', 'projects', 'project-abc-123', 'memory'),
  );
  const workspacePath = '/work/My Project';
  const hash = crypto.createHash('sha256').update(workspacePath).digest('hex').slice(0, 16);
  assert.equal(
    resolveProjectMemoryRoot({ storageRoot: '/s', workspacePath }),
    path.join('/s', 'projects', `my-project-${hash}`, 'memory'),
  );
  assert.throws(() => resolveProjectMemoryRoot({ storageRoot: '/s' }), err => err.code === 'MEMORY_ARGUMENT');
  assert.throws(() => resolveUserMemoryRoot({}), err => err.code === 'MEMORY_ARGUMENT');
});

test('paths: safe memory files and containment', () => {
  assert.equal(isSafeMemoryFile('a.md'), true);
  assert.equal(isSafeMemoryFile('always-on.md'), true);
  assert.equal(isSafeMemoryFile('price-adjustment-grouping-rule.md'), true);
  for (const bad of [
    'MEMORY.md',
    '../a.md',
    'a/b.md',
    'a\\b.md',
    '.hidden.md',
    'a..md',
    'a.txt',
    '',
    ' a.md',
    'a.md ',
    null,
  ]) {
    assert.equal(isSafeMemoryFile(bad), false, String(bad));
  }
  assert.equal(isAlwaysOnFile('always-on.md'), true);
  assert.equal(isAlwaysOnFile('a.md'), false);
  assert.equal(isIndexFile('MEMORY.md'), true);
  assert.equal(isIndexFile('a.md'), false);

  const root = '/tmp/root';
  assert.equal(resolveMemoryPath(root, 'a.md'), path.join(root, 'a.md'));
  assert.equal(resolveMemoryPath(root, 'MEMORY.md'), path.join(root, 'MEMORY.md'));
  for (const bad of ['../x.md', 'a/b.md', 'a\\b.md', '.hidden', '..', '.', 'a..b.md', '/etc/passwd', '']) {
    assert.throws(() => resolveMemoryPath(root, bad), err => err.code === 'MEMORY_ARGUMENT', bad);
  }
  assert.equal(isPathInside(root, path.join(root, 'a.md')), true);
  assert.equal(isPathInside(root, path.join(root, '.trash', 'a.md')), true);
  assert.equal(isPathInside(root, root), false);
  assert.equal(isPathInside(root, '/tmp/other/a.md'), false);
  assert.equal(isPathInside(root, '/tmp/root-other/a.md'), false);
});

test('paths: MEMORY.md is reserved case-insensitively', () => {
  for (const file of ['MEMORY.md', 'memory.md', 'Memory.md', 'mEmOrY.MD']) {
    assert.equal(isSafeMemoryFile(file), false, file);
    assert.equal(isIndexFile(file), true, file);
  }
  assert.equal(isSafeMemoryFile('memory-notes.md'), true);
  assert.equal(isIndexFile('memory-notes.md'), false);
});

// ---------------------------------------------------------------------------
// fs
// ---------------------------------------------------------------------------

test('fs: ensureDir, atomicWriteFile and withRootLock', async t => {
  const root = await tempDir(t);
  const nested = path.join(root, 'a', 'b');
  await ensureDir(nested);
  assert.equal((await fs.stat(nested)).isDirectory(), true);

  const file = path.join(root, 'a', 'data.txt');
  await atomicWriteFile(file, 'first');
  assert.equal(await fs.readFile(file, 'utf8'), 'first');
  await atomicWriteFile(file, 'second');
  assert.equal(await fs.readFile(file, 'utf8'), 'second');
  const leftovers = (await fs.readdir(path.join(root, 'a'))).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);

  const events = [];
  const task = (id, delay) => async () => {
    events.push(`start-${id}`);
    await new Promise(resolve => setTimeout(resolve, delay));
    events.push(`end-${id}`);
    return id;
  };
  const [first, second] = await Promise.all([
    withRootLock(root, task('one', 25)),
    withRootLock(root, task('two', 1)),
  ]);
  assert.equal(first, 'one');
  assert.equal(second, 'two');
  assert.deepEqual(events, ['start-one', 'end-one', 'start-two', 'end-two']);

  await assert.rejects(
    () =>
      withRootLock(root, async () => {
        throw new Error('boom');
      }),
    /boom/,
  );
  const afterFailure = await withRootLock(root, async () => 'released');
  assert.equal(afterFailure, 'released');
});

// ---------------------------------------------------------------------------
// store
// ---------------------------------------------------------------------------

test('store: write, read, revision and optimistic concurrency', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project', sessionId: 's1' });
  assert.equal(store.rootDir, path.resolve(root));
  assert.equal(store.scope, 'project');
  assert.equal(store.sessionId, 's1');
  await store.ensureRoot();
  assert.equal((await fs.stat(root)).isDirectory(), true);

  const content = memoryText({ name: 'alpha', tags: ['a'] }, 'alpha body');
  const created = await store.writeFile('alpha.md', content);
  assert.equal(created.file, 'alpha.md');
  assert.equal(created.filePath, path.join(root, 'alpha.md'));
  assert.equal(created.revision, crypto.createHash('sha256').update(content).digest('hex').slice(0, 32));
  assert.equal(created.revision, revisionOf(content));
  assert.equal(created.valid, true);
  assert.deepEqual(created.errors, []);
  assert.equal(created.body, 'alpha body');
  assert.equal(created.meta.name, 'alpha');
  assert.equal(typeof created.mtimeMs, 'number');

  const read = await store.readFile('alpha.md');
  assert.equal(read.content, content);
  assert.equal(read.revision, created.revision);
  assert.equal(read.meta.title, '示例记忆');

  await assert.rejects(() => store.readFile('missing.md'), err => err.code === 'MEMORY_NOT_FOUND');
  await assert.rejects(() => store.readFile('MEMORY.md'), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.writeFile('../evil.md', 'x'), err => err.code === 'MEMORY_ARGUMENT');

  const changedContent = memoryText({ name: 'alpha', title: '新标题' }, 'changed');
  await assert.rejects(
    () => store.writeFile('alpha.md', changedContent, { expectedRevision: 'deadbeef' }),
    err => err.code === 'MEMORY_STALE',
  );
  assert.equal((await store.readFile('alpha.md')).content, content);

  const updated = await store.writeFile('alpha.md', changedContent, { expectedRevision: created.revision });
  assert.notEqual(updated.revision, created.revision);
  assert.equal(updated.meta.title, '新标题');
});

test('store: listEntries filters and reports invalid entries', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  await putMemory(store, 'active-one.md', { tags: ['a'] }, 'active');
  await putMemory(store, 'discarded-one.md', { tags: ['a'], status: 'invalid' }, 'discarded');
  await putMemory(store, ALWAYS_ON_FILE, { tags: ['rules'] }, 'rule one\nrule two');
  await store.writeFile('broken-one.md', 'no frontmatter here');
  await fs.writeFile(path.join(root, MEMORY_INDEX_NAME), 'index');
  await fs.writeFile(path.join(root, 'notes.txt'), 'not markdown');
  await fs.writeFile(path.join(root, '.hidden.md'), memoryText({ name: 'hidden' }));
  await fs.mkdir(path.join(root, '.trash'));
  await fs.writeFile(path.join(root, '.trash', 'trashed.md'), memoryText({ name: 'trashed' }));

  const active = await store.listEntries();
  assert.deepEqual(active.map(entry => entry.file), ['active-one.md', ALWAYS_ON_FILE]);

  const all = await store.listEntries({ includeInvalid: true });
  assert.deepEqual(all.map(entry => entry.file), [
    'active-one.md',
    ALWAYS_ON_FILE,
    'broken-one.md',
    'discarded-one.md',
  ]);
  const broken = all.find(entry => entry.file === 'broken-one.md');
  assert.equal(broken.valid, false);
  assert.ok(broken.errors.includes('missing frontmatter'));
  const discarded = all.find(entry => entry.file === 'discarded-one.md');
  assert.equal(discarded.valid, true);
  assert.equal(discarded.meta.status, 'invalid');
});

test('store: index name variants are rejected and excluded from scans', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  await putMemory(store, 'one.md', { tags: ['a'] }, 'one body');
  const variantText = memoryText({ name: 'memory', tags: ['a'] }, 'index variant');
  const caseSensitive = await isCaseSensitiveFs(root);
  await fs.writeFile(path.join(root, 'memory.md'), variantText);
  if (caseSensitive) await fs.writeFile(path.join(root, 'Memory.md'), variantText);

  for (const file of ['MEMORY.md', 'memory.md', 'Memory.md', 'mEmOrY.MD']) {
    await assert.rejects(() => store.readFile(file), err => err.code === 'MEMORY_ARGUMENT', file);
    await assert.rejects(() => store.writeFile(file, variantText), err => err.code === 'MEMORY_ARGUMENT', file);
    await assert.rejects(() => store.updateFile(file, { title: '新标题' }), err => err.code === 'MEMORY_ARGUMENT', file);
    await assert.rejects(() => store.deleteLine(file, 0), err => err.code === 'MEMORY_ARGUMENT', file);
    await assert.rejects(() => store.setStatus(file, 'invalid'), err => err.code === 'MEMORY_ARGUMENT', file);
    await assert.rejects(() => store.deleteToTrash(file), err => err.code === 'MEMORY_ARGUMENT', file);
    await assert.rejects(
      () => store.restoreTrash('20260101-000000', file),
      err => err.code === 'MEMORY_ARGUMENT',
      file,
    );
  }

  const all = await store.listEntries({ includeInvalid: true });
  assert.deepEqual(all.map(entry => entry.file), ['one.md']);

  const reconciled = await store.reconcileIndex();
  assert.equal(reconciled.changed, true);
  assert.equal(reconciled.content, '- [示例记忆](one.md) — 一句话描述 · #a\n');
  assert.equal(await store.readIndex(), reconciled.content);
  if (caseSensitive) {
    assert.equal(await fs.readFile(path.join(root, 'memory.md'), 'utf8'), variantText);
    assert.equal(await fs.readFile(path.join(root, 'Memory.md'), 'utf8'), variantText);
  }
  const usage = await store.usage();
  assert.equal(usage.activeOnFile, 1);
  assert.equal(usage.index.lines, 1);
  assert.equal((await store.reconcileIndex()).changed, false);
});

test('store: reads reject symlinks that escape the root', async t => {
  const root = await tempDir(t);
  const outside = await tempDir(t, 'dsh-memory-outside-');
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  await putMemory(store, 'inside.md', { tags: ['a'] }, 'inside body');

  const outsideText = memoryText({ name: 'escape', tags: ['a'] }, 'outside body');
  const outsideFile = path.join(outside, 'escape.md');
  await fs.writeFile(outsideFile, outsideText);
  await fs.symlink(outsideFile, path.join(root, 'escape.md'), 'file');

  await assert.rejects(() => store.readFile('escape.md'), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.updateFile('escape.md', { title: 'x' }), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.deleteLine('escape.md', 0), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.setStatus('escape.md', 'invalid'), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(
    () => store.writeFile('escape.md', outsideText, { expectedRevision: revisionOf(outsideText) }),
    err => err.code === 'MEMORY_ARGUMENT',
  );
  assert.equal(await fs.readFile(outsideFile, 'utf8'), outsideText);
  assert.deepEqual((await store.listEntries({ includeInvalid: true })).map(entry => entry.file), ['inside.md']);

  const insideText = memoryText({ name: 'inside-alias', tags: ['a'] }, 'alias body');
  await fs.writeFile(path.join(root, 'target.md'), insideText);
  await fs.symlink(path.join(root, 'target.md'), path.join(root, 'alias.md'), 'file');
  const alias = await store.readFile('alias.md');
  assert.equal(alias.file, 'alias.md');
  assert.equal(alias.content, insideText);
  assert.equal(alias.filePath, path.join(root, 'alias.md'));

  const outsideIndexText = '- [Escape](escape.md) — d · #a\n';
  const outsideIndex = path.join(outside, 'index.md');
  await fs.writeFile(outsideIndex, outsideIndexText);
  await fs.symlink(outsideIndex, path.join(root, MEMORY_INDEX_NAME), 'file');
  await assert.rejects(() => store.readIndex(), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.usage(), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.reconcileIndex(), err => err.code === 'MEMORY_ARGUMENT');
  assert.equal(await fs.readFile(outsideIndex, 'utf8'), outsideIndexText);

  const outsideRules = path.join(outside, 'always-on.md');
  await fs.writeFile(
    outsideRules,
    memoryText({ name: 'always-on', layer: 'always-on', tags: ['rules'] }, 'outside rule'),
  );
  await fs.symlink(outsideRules, path.join(root, ALWAYS_ON_FILE), 'file');
  await assert.rejects(() => store.alwaysOnRules(), err => err.code === 'MEMORY_ARGUMENT');
});

test('store: updateFile only changes supplied fields and validates input', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  const created = await putMemory(
    store,
    'alpha.md',
    {
      name: 'alpha',
      source: 'session-1',
      supersedes: 'old-one',
      created: '2026-12-01',
      updated: '2026-12-02',
      tags: ['old'],
    },
    'old body',
  );

  const next = await store.updateFile('alpha.md', {
    title: '新标题',
    description: '新描述',
    tags: ['new-tag', 'second'],
    body: 'new body',
    expectedRevision: created.revision,
  });
  assert.equal(next.meta.title, '新标题');
  assert.equal(next.meta.description, '新描述');
  assert.deepEqual(next.meta.tags, ['new-tag', 'second']);
  assert.equal(next.body, 'new body');
  assert.equal(next.meta.updated, today());
  assert.equal(next.meta.created, '2026-12-01');
  assert.equal(next.meta.source, 'session-1');
  assert.equal(next.meta.supersedes, 'old-one');
  assert.equal(next.meta.name, 'alpha');
  assert.equal(next.meta.type, 'semantic');
  assert.equal(next.meta.layer, 'on-file');
  assert.equal(next.meta.status, 'active');
  assert.equal(next.meta.scope, 'project');
  assert.notEqual(next.revision, created.revision);

  const titleOnly = await store.updateFile('alpha.md', { title: '仅标题' });
  assert.equal(titleOnly.meta.title, '仅标题');
  assert.equal(titleOnly.body, 'new body');
  assert.deepEqual(titleOnly.meta.tags, ['new-tag', 'second']);
  assert.equal(titleOnly.meta.description, '新描述');

  await assert.rejects(
    () => store.updateFile('alpha.md', { title: 'x', expectedRevision: created.revision }),
    err => err.code === 'MEMORY_STALE',
  );
  await assert.rejects(() => store.updateFile('alpha.md', { tags: [] }), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.updateFile('alpha.md', { tags: ['Bad'] }), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.updateFile('alpha.md', { tags: ['a', 'a'] }), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.updateFile('alpha.md', { title: 'a\nb' }), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.updateFile('alpha.md', { description: '' }), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.updateFile('alpha.md', { body: 42 }), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.updateFile('missing.md', { title: 'x' }), err => err.code === 'MEMORY_NOT_FOUND');
});

test('store: deleteLine removes one body line and updates updated', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  const created = await putMemory(store, 'lines.md', { tags: ['a'] }, 'line0\nline1\nline2');

  const after = await store.deleteLine('lines.md', 1, created.revision);
  assert.equal(after.body, 'line0\nline2');
  assert.equal(after.meta.updated, today());
  assert.equal(after.valid, true);

  await assert.rejects(() => store.deleteLine('lines.md', 5), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.deleteLine('lines.md', -1), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.deleteLine('lines.md', 1.5), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(() => store.deleteLine('lines.md', 0, 'wrong'), err => err.code === 'MEMORY_STALE');

  const first = await store.deleteLine('lines.md', 0);
  assert.equal(first.body, 'line2');
  const last = await store.deleteLine('lines.md', 0);
  assert.equal(last.body, '');
  await assert.rejects(() => store.deleteLine('lines.md', 0), err => err.code === 'MEMORY_ARGUMENT');

  await putMemory(store, ALWAYS_ON_FILE, { tags: ['rules'] }, 'rule one\nrule two');
  assert.deepEqual(await store.alwaysOnRules(), ['rule one', 'rule two']);
  const alwaysOn = await store.readFile(ALWAYS_ON_FILE);
  const afterAlwaysOn = await store.deleteLine(ALWAYS_ON_FILE, 0, alwaysOn.revision);
  assert.equal(afterAlwaysOn.body, 'rule two');
  assert.deepEqual(await store.alwaysOnRules(), ['rule two']);
});

test('store: setStatus toggles active and invalid', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  const created = await putMemory(store, 'status.md', { tags: ['a'] }, 'body');

  const invalid = await store.setStatus('status.md', 'invalid', created.revision);
  assert.equal(invalid.meta.status, 'invalid');
  assert.equal(invalid.meta.updated, today());
  await assert.rejects(() => store.setStatus('status.md', 'bogus'), err => err.code === 'MEMORY_ARGUMENT');
  await assert.rejects(
    () => store.setStatus('status.md', 'active', created.revision),
    err => err.code === 'MEMORY_STALE',
  );
  const active = await store.setStatus('status.md', 'active', invalid.revision);
  assert.equal(active.meta.status, 'active');
});

test('store: reconcileIndex rebuilds MEMORY.md from active on-file entries', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  await putMemory(store, 'a-old.md', { tags: ['a'], updated: '2026-12-20', title: 'A', description: 'desc a' }, 'body a');
  await putMemory(store, 'b-new.md', { tags: ['b'], updated: '2026-12-25', title: 'B', description: 'desc b' }, 'body b');
  await putMemory(store, 'c-new.md', { tags: ['c'], updated: '2026-12-25', title: 'C', description: 'desc c' }, 'body c');
  await putMemory(store, 'd-invalid.md', { tags: ['d'], updated: '2026-12-26', status: 'invalid' }, 'body d');
  await putMemory(store, ALWAYS_ON_FILE, { tags: ['rules'], updated: '2026-12-26' }, 'rule');
  await store.writeFile('e-broken.md', 'broken');

  const result = await store.reconcileIndex();
  assert.equal(result.changed, true);
  const expected = [
    '- [B](b-new.md) — desc b · #b',
    '- [C](c-new.md) — desc c · #c',
    '- [A](a-old.md) — desc a · #a',
    '',
  ].join('\n');
  assert.equal(result.content, expected);
  assert.equal(await store.readIndex(), expected);
  assert.deepEqual(await store.readIndexLines(), expected.trimEnd().split('\n'));

  const second = await store.reconcileIndex();
  assert.equal(second.changed, false);
  assert.equal(second.content, expected);

  const emptyRoot = await tempDir(t);
  const emptyStore = new MemoryStore({ rootDir: emptyRoot, scope: 'user' });
  assert.deepEqual(await emptyStore.reconcileIndex(), { changed: false, content: '' });
  assert.equal(await emptyStore.readIndex(), '');
});

test('store: trash delete, list, restore, conflict and empty', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  const created = await putMemory(store, 'trash-me.md', { tags: ['a'] }, 'trash body');

  const moved = await store.deleteToTrash('trash-me.md');
  assert.match(moved.batch, /^\d{8}-\d{6}$/);
  assert.equal(moved.file, 'trash-me.md');
  await assert.rejects(() => store.readFile('trash-me.md'), err => err.code === 'MEMORY_NOT_FOUND');
  assert.equal(
    await fs.readFile(path.join(root, '.trash', moved.batch, 'trash-me.md'), 'utf8'),
    created.content,
  );
  await assert.rejects(() => store.deleteToTrash('missing.md'), err => err.code === 'MEMORY_NOT_FOUND');

  await putMemory(store, 'conflict.md', { tags: ['a'] }, 'conflict');
  for (const offset of [-2, -1, 0, 1, 2]) {
    const stamp = compactStamp(new Date(Date.now() + offset * 1000));
    const dir = path.join(root, '.trash', stamp);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'conflict.md'), 'existing');
  }
  await assert.rejects(() => store.deleteToTrash('conflict.md'), err => err.code === 'MEMORY_TRASH_CONFLICT');

  await putMemory(store, 'restore-me.md', { tags: ['a'] }, 'restore body');
  const moved2 = await store.deleteToTrash('restore-me.md');
  assert.deepEqual(await store.restoreTrash(moved2.batch, 'restore-me.md'), {
    batch: moved2.batch,
    file: 'restore-me.md',
  });
  assert.equal((await store.readFile('restore-me.md')).body, 'restore body');

  const moved3 = await store.deleteToTrash('restore-me.md');
  await putMemory(store, 'restore-me.md', { tags: ['a'] }, 'new body');
  await assert.rejects(
    () => store.restoreTrash(moved3.batch, 'restore-me.md'),
    err => err.code === 'MEMORY_EXISTS',
  );
  await assert.rejects(
    () => store.restoreTrash('20990101-000000', 'nope.md'),
    err => err.code === 'MEMORY_NOT_FOUND',
  );
  await assert.rejects(
    () => store.restoreTrash('../escape', 'restore-me.md'),
    err => err.code === 'MEMORY_ARGUMENT',
  );
});

test('store: listTrash sorts batches newest first with metadata', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  const older = '20260101-000000';
  const newer = '20260102-000000';
  await fs.mkdir(path.join(root, '.trash', older), { recursive: true });
  await fs.mkdir(path.join(root, '.trash', newer), { recursive: true });
  await fs.writeFile(
    path.join(root, '.trash', older, 'old.md'),
    memoryText({ name: 'old', scope: 'project', tags: ['a'] }, 'old'),
  );
  await fs.writeFile(
    path.join(root, '.trash', newer, 'new.md'),
    memoryText({ name: 'new', scope: 'project', tags: ['a'] }, 'new'),
  );
  await fs.writeFile(path.join(root, '.trash', newer, 'raw.md'), 'no frontmatter');
  await fs.writeFile(path.join(root, '.trash', newer, 'ignore.txt'), 'x');

  const list = await store.listTrash();
  assert.deepEqual(list.map(batch => batch.batch), [newer, older]);
  assert.deepEqual(list[0].files.map(file => file.file), ['new.md', 'raw.md']);
  const newItem = list[0].files[0];
  assert.equal(newItem.meta.name, 'new');
  assert.ok(newItem.content.includes('new'));
  assert.equal(typeof newItem.mtimeMs, 'number');
  assert.equal(list[0].files[1].meta, undefined);
  assert.equal(list[0].files[1].content, 'no frontmatter');
});

test('store: emptyTrash removes one batch or all', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  for (const batch of ['20260101-000000', '20260102-000000']) {
    await fs.mkdir(path.join(root, '.trash', batch), { recursive: true });
    await fs.writeFile(path.join(root, '.trash', batch, 'x.md'), 'x');
  }
  assert.deepEqual(await store.emptyTrash('20260101-000000'), { batches: ['20260101-000000'] });
  assert.deepEqual((await store.listTrash()).map(batch => batch.batch), ['20260102-000000']);
  assert.deepEqual(await store.emptyTrash('20990101-000000'), { batches: [] });
  assert.deepEqual(await store.emptyTrash(), { batches: ['20260102-000000'] });
  assert.deepEqual(await store.listTrash(), []);
  assert.deepEqual(await store.emptyTrash(), { batches: [] });
});

test('store: backup copies non-hidden files into a timestamped directory', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  await putMemory(store, 'one.md', { tags: ['a'] }, 'one');
  await putMemory(store, ALWAYS_ON_FILE, { tags: ['rules'] }, 'rule');
  await fs.writeFile(path.join(root, MEMORY_INDEX_NAME), '- [One](one.md) — d · #a\n');
  await fs.writeFile(path.join(root, '.secret.md'), 'hidden');
  await fs.mkdir(path.join(root, '.trash', 'x'), { recursive: true });
  await fs.writeFile(path.join(root, '.trash', 'x', 'y.md'), 'trash');

  const backupDir = await store.backup('test-label');
  assert.ok(backupDir.startsWith(path.join(root, '.backup')));
  assert.match(path.basename(backupDir), /^\d{8}-\d{6}-test-label$/);
  const names = (await fs.readdir(backupDir)).sort();
  assert.deepEqual(names, ['MEMORY.md', 'always-on.md', 'one.md']);
  assert.equal(
    await fs.readFile(path.join(backupDir, 'one.md'), 'utf8'),
    (await store.readFile('one.md')).content,
  );
  const defaultBackup = await store.backup();
  assert.match(path.basename(defaultBackup), /^\d{8}-\d{6}-backup$/);
});

test('store: alwaysOnRules ignores blank lines, comments, and invalid files', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'user' });
  assert.deepEqual(await store.alwaysOnRules(), []);
  await store.ensureRoot();
  await putMemory(
    store,
    ALWAYS_ON_FILE,
    { tags: ['rules'] },
    [
      'rule one',
      '',
      '   ',
      '<!-- comment line -->',
      'rule two <!-- inline comment -->',
      '  rule three  ',
      '<!--',
      'multi line comment',
      '-->',
    ].join('\n'),
  );
  assert.deepEqual(await store.alwaysOnRules(), ['rule one', 'rule two', 'rule three']);

  await store.writeFile(ALWAYS_ON_FILE, 'not a memory');
  assert.deepEqual(await store.alwaysOnRules(), []);

  await putMemory(store, ALWAYS_ON_FILE, { tags: ['rules'], status: 'invalid' }, 'rule');
  assert.deepEqual(await store.alwaysOnRules(), []);
});

test('store: usage counts always-on rules, index lines and active on-file memories', async t => {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  await putMemory(store, 'one.md', { tags: ['a'] }, 'body');
  await putMemory(store, 'two.md', { tags: ['a'] }, 'body');
  await putMemory(store, 'gone.md', { tags: ['a'], status: 'invalid' }, 'body');
  await putMemory(store, ALWAYS_ON_FILE, { tags: ['rules'] }, 'rule one\nrule two');
  const indexLineOne = '- [One](one.md) — d · #a';
  const indexLineTwo = '- [Two](two.md) — d · #a';
  await fs.writeFile(path.join(root, MEMORY_INDEX_NAME), `${indexLineOne}\n\n${indexLineTwo}\n`);

  assert.deepEqual(await store.usage(), {
    alwaysOn: { lines: 2, chars: 'rule one'.length + 'rule two'.length },
    index: { lines: 2, chars: indexLineOne.length + indexLineTwo.length },
    activeOnFile: 2,
  });
});

// ---------------------------------------------------------------------------
// graph
// ---------------------------------------------------------------------------

function sampleGraph() {
  const userEntries = [
    graphEntry('user-a.md', { scope: 'user', tags: ['shared', 'u'], body: 'link to [[user-b]] and [[proj-a|项目]]' }),
    graphEntry('user-b.md', { scope: 'user', tags: ['u'], body: 'no links' }),
    graphEntry('shared-name.md', { scope: 'user', tags: ['u'], body: 'user side' }),
  ];
  const projectEntries = [
    graphEntry('proj-a.md', { scope: 'project', tags: ['shared', 'p'], body: '[[shared-name]] [[missing-target]]' }),
    graphEntry('proj-b.md', { scope: 'project', tags: ['p'], body: '', status: 'invalid' }),
    graphEntry('proj-c.md', { scope: 'project', tags: ['unique'], body: '', supersedes: 'proj-b' }),
    graphEntry('proj-d.md', { scope: 'project', tags: ['d'], body: '[[proj-b]]' }),
    graphEntry('shared-name.md', { scope: 'project', tags: ['p'], body: 'project side' }),
    { file: 'broken.md', valid: false, meta: {}, body: '' },
  ];
  return { userEntries, projectEntries, graph: buildGraph({ userEntries, projectEntries }) };
}

test('graph: buildGraph nodes, tag edges, link edges and supersedes edges', () => {
  const { graph } = sampleGraph();
  assert.equal(graph.nodes.length, 8);
  assert.equal(graph.nodes.some(node => node.id === 'project:broken.md'), false);

  assert.deepEqual(graph.nodes.find(node => node.id === 'user:user-a.md'), {
    id: 'user:user-a.md',
    file: 'user-a.md',
    scope: 'user',
    name: 'user-a',
    title: '示例记忆',
    description: '一句话描述',
    type: 'semantic',
    layer: 'on-file',
    tags: ['shared', 'u'],
    status: 'active',
  });

  const tagEdges = graph.edges.filter(edge => edge.kind === 'tag');
  assert.ok(tagEdges.every(edge => edge.source < edge.target));
  assert.ok(
    tagEdges.some(
      edge =>
        edge.tag === 'shared' &&
        edge.source === 'project:proj-a.md' &&
        edge.target === 'user:user-a.md',
    ),
  );
  // Tag edges include discarded nodes and cross scopes.
  assert.ok(
    tagEdges.some(
      edge => edge.tag === 'p' && edge.source === 'project:proj-a.md' && edge.target === 'project:proj-b.md',
    ),
  );
  // Three p-tagged project nodes produce three distinct edges.
  assert.equal(tagEdges.filter(edge => edge.tag === 'p').length, 3);

  const linkEdges = graph.edges.filter(edge => edge.kind === 'link');
  assert.ok(
    linkEdges.some(edge => edge.source === 'user:user-a.md' && edge.target === 'user:user-b.md'),
  );
  assert.ok(
    linkEdges.some(edge => edge.source === 'user:user-a.md' && edge.target === 'project:proj-a.md'),
  );
  // Same-scope name wins over the other scope.
  assert.ok(
    linkEdges.some(
      edge => edge.source === 'project:proj-a.md' && edge.target === 'project:shared-name.md',
    ),
  );
  assert.equal(
    linkEdges.some(
      edge => edge.source === 'project:proj-a.md' && edge.target === 'user:shared-name.md',
    ),
    false,
  );
  // Link to a discarded node is still an edge.
  assert.ok(
    linkEdges.some(
      edge => edge.source === 'project:proj-d.md' && edge.target === 'project:proj-b.md',
    ),
  );
  assert.equal(
    linkEdges.some(edge => edge.target === 'project:missing-target.md'),
    false,
  );

  const supersedesEdges = graph.edges.filter(edge => edge.kind === 'supersedes');
  assert.deepEqual(supersedesEdges, [
    { source: 'project:proj-c.md', target: 'project:proj-b.md', kind: 'supersedes' },
  ]);

  const keys = graph.edges.map(edge => `${edge.kind}|${edge.source}|${edge.target}|${edge.tag ?? ''}`);
  assert.equal(new Set(keys).size, keys.length);
  const sorted = [...graph.edges].sort(
    (a, b) =>
      (a.source < b.source ? -1 : a.source > b.source ? 1 : 0) ||
      (a.target < b.target ? -1 : a.target > b.target ? 1 : 0) ||
      (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) ||
      ((a.tag ?? '') < (b.tag ?? '') ? -1 : (a.tag ?? '') > (b.tag ?? '') ? 1 : 0),
  );
  assert.deepEqual(graph.edges, sorted);

  assert.deepEqual(graph.isolated, ['project:proj-c.md']);
});

test('graph: neighborsFor returns pointers with totals and limit', () => {
  const { graph } = sampleGraph();

  const userA = neighborsFor(graph, 'user:user-a.md');
  assert.deepEqual(userA.outLinks.map(pointer => pointer.id), [
    'project:proj-a.md',
    'user:user-b.md',
  ]);
  assert.deepEqual(userA.backlinks, []);
  assert.deepEqual(userA.sameTag.map(pointer => pointer.id), [
    'project:proj-a.md',
    'user:shared-name.md',
    'user:user-b.md',
  ]);
  assert.deepEqual(userA.totals, { outLinks: 2, backlinks: 0, sameTag: 3 });
  for (const pointer of [...userA.outLinks, ...userA.sameTag]) {
    assert.equal('body' in pointer, false);
    assert.equal('content' in pointer, false);
    assert.deepEqual(Object.keys(pointer).sort(), [
      'description',
      'file',
      'id',
      'layer',
      'name',
      'scope',
      'status',
      'tags',
      'title',
      'type',
    ]);
  }

  const projA = neighborsFor(graph, 'project:proj-a.md');
  assert.deepEqual(projA.outLinks.map(pointer => pointer.id), ['project:shared-name.md']);
  assert.deepEqual(projA.backlinks.map(pointer => pointer.id), ['user:user-a.md']);
  assert.deepEqual(projA.sameTag.map(pointer => pointer.id), [
    'project:proj-b.md',
    'project:shared-name.md',
    'user:user-a.md',
  ]);
  assert.deepEqual(projA.totals, { outLinks: 1, backlinks: 1, sameTag: 3 });

  const limited = neighborsFor(graph, 'project:proj-a.md', { limit: 1 });
  assert.equal(limited.outLinks.length, 1);
  assert.equal(limited.backlinks.length, 1);
  assert.equal(limited.sameTag.length, 1);
  assert.deepEqual(limited.totals, { outLinks: 1, backlinks: 1, sameTag: 3 });

  const unknown = neighborsFor(graph, 'project:nope.md');
  assert.deepEqual(unknown, {
    outLinks: [],
    backlinks: [],
    sameTag: [],
    totals: { outLinks: 0, backlinks: 0, sameTag: 0 },
  });
});

test('graph: danglingLinks reports unresolved link targets only', () => {
  const { graph, userEntries, projectEntries } = sampleGraph();
  const entries = [
    ...userEntries.map(entry => ({ ...entry, scope: 'user' })),
    ...projectEntries.map(entry => ({ ...entry, scope: 'project' })),
  ];
  assert.deepEqual(danglingLinks(graph, entries), [
    { from: 'project:proj-a.md', target: 'missing-target', scope: 'project' },
  ]);
  assert.deepEqual(danglingLinks(graph, { userEntries, projectEntries }), [
    { from: 'project:proj-a.md', target: 'missing-target', scope: 'project' },
  ]);

  const extra = graphEntry('extra.md', { scope: 'user', tags: ['x'], body: '[[ghost]] [[user-b]]' });
  const withExtra = buildGraph({
    userEntries: [...userEntries, extra],
    projectEntries,
  });
  assert.deepEqual(danglingLinks(withExtra, [{ ...extra, scope: 'user' }]), [
    { from: 'user:extra.md', target: 'ghost', scope: 'user' },
  ]);
});

// ---------------------------------------------------------------------------
// agent view
// ---------------------------------------------------------------------------

function promptEntry(file, overrides = {}) {
  const meta = memoryMeta({
    name: nameOf(file),
    scope: overrides.scope ?? 'project',
    layer: overrides.layer ?? 'on-file',
    status: overrides.status ?? 'active',
    ...overrides,
  });
  return { file, valid: true, meta, body: 'ignored body' };
}

test('agent-view: renders rules and compact index lines with prefixes and budgets', () => {
  const limits = {
    alwaysOn: {
      user: { lines: 2, chars: 100 },
      project: { lines: 1, chars: 100 },
    },
    index: { lines: 2, chars: 100 },
    bodyChars: 2000,
    maxActivePerScope: 100,
  };
  const view = formatAgentPromptView({
    user: {
      alwaysOnRules: ['u1', 'u2', 'u3'],
      entries: [promptEntry('u1.md', { scope: 'user', name: 'u1', description: 'du', tags: ['u'], title: 'UTitle' })],
    },
    project: {
      alwaysOnRules: ['p1', 'p2'],
      entries: [
        promptEntry('p1.md', { name: 'p1', description: 'dp', tags: ['p'], title: 'PTitle' }),
        promptEntry('p2.md', { name: 'p2', description: 'dp2', tags: ['p'] }),
      ],
    },
    limits,
  });

  assert.ok(view.includes('## Always on — how you work'));
  assert.ok(view.includes('### User — all workspaces'));
  assert.ok(view.includes('### This workspace'));
  assert.ok(view.includes('## On file — descriptions for recall'));

  const userSection = view.slice(view.indexOf('### User — all workspaces'), view.indexOf('### This workspace'));
  assert.ok(userSection.includes('u1'));
  assert.ok(userSection.includes('u2'));
  assert.equal(userSection.includes('u3'), false);
  assert.ok(userSection.includes('1 more user rules omitted'));

  const projectSection = view.slice(view.indexOf('### This workspace'), view.indexOf('## On file'));
  assert.ok(projectSection.includes('p1'));
  assert.equal(projectSection.includes('p2'), false);
  assert.ok(projectSection.includes('1 more workspace rules omitted'));

  const onFile = view.slice(view.indexOf('## On file — descriptions for recall'));
  assert.ok(onFile.includes('[user] u1 — du #u'));
  assert.ok(onFile.includes('p1 — dp #p'));
  assert.equal(onFile.includes('p2 — dp2'), false);
  assert.equal(onFile.includes('PTitle'), false, 'titles stay out of the agent view');
  assert.equal(onFile.includes('u1.md'), false, 'file names stay out of the agent view');
  assert.equal(onFile.includes('ignored body'), false, 'bodies stay out of the agent view');
  assert.equal(onFile.includes('revision'), false);
  assert.ok(onFile.includes('1 more memories omitted'));
  assert.ok(onFile.indexOf('[user]') < onFile.indexOf('p1 —'));
});

test('agent-view: only active on-file entries appear and alwaysOnUsage stays intact', () => {
  const view = formatAgentPromptView({
    user: { alwaysOnRules: ['u1'], entries: [] },
    project: {
      alwaysOnRules: ['p1'],
      entries: [
        promptEntry('active.md', { name: 'active', description: 'keep', tags: ['k'] }),
        promptEntry('invalid.md', { name: 'invalid', description: 'drop', status: 'invalid', tags: ['k'] }),
        promptEntry('always-on.md', { name: 'always-on', description: 'drop', layer: 'always-on', tags: ['k'] }),
      ],
    },
    limits: DEFAULT_LIMITS,
  });
  assert.ok(view.includes('active — keep #k'));
  assert.equal(view.includes('invalid — drop'), false);
  assert.equal(view.includes('always-on — drop'), false);
  assert.ok(!view.includes('omitted'));

  const usage = alwaysOnUsage(['a', 'bb'], { lines: 2, chars: 3 });
  assert.deepEqual(usage, {
    lines: 2,
    chars: 3,
    lineLimit: 2,
    charLimit: 3,
    overBudget: false,
  });
  assert.equal(alwaysOnUsage(['a', 'bb'], { lines: 1, chars: 10 }).overBudget, true);
  assert.equal(alwaysOnUsage(['a', 'bb'], { lines: 10, chars: 2 }).overBudget, true);
  assert.equal(alwaysOnUsage(['', '  ', 'a'], { lines: 1, chars: 1 }).lines, 1);
  assert.equal(alwaysOnUsage([], { lines: 0, chars: 0 }).overBudget, false);

  const charLimited = formatAgentPromptView({
    user: { alwaysOnRules: ['abc', 'def', 'g'], entries: [] },
    project: { alwaysOnRules: [], entries: [] },
    limits: {
      alwaysOn: { user: { lines: 10, chars: 5 }, project: { lines: 10, chars: 5 } },
      index: { lines: 10, chars: 10 },
    },
  });
  const section = charLimited.slice(
    charLimited.indexOf('### User — all workspaces'),
    charLimited.indexOf('### This workspace'),
  );
  assert.ok(section.includes('abc'));
  assert.equal(section.includes('def'), false);
  assert.ok(section.includes('2 more user rules omitted'));
});

test('agent-view: includeRules/includeIndex omit blocks without stray headings', () => {
  const input = {
    user: {
      alwaysOnRules: ['u-rule-1', 'u-rule-2', 'u-rule-3'],
      entries: [promptEntry('u1.md', { scope: 'user', name: 'u1', description: 'du', tags: ['u'] })],
    },
    project: {
      alwaysOnRules: ['p-rule-1', 'p-rule-2'],
      entries: [
        promptEntry('p1.md', { name: 'p1', description: 'dp', tags: ['p'] }),
        promptEntry('p2.md', { name: 'p2', description: 'dp2', tags: ['p'] }),
      ],
    },
    limits: {
      alwaysOn: { user: { lines: 2, chars: 100 }, project: { lines: 1, chars: 100 } },
      index: { lines: 1, chars: 100 },
      bodyChars: 2000,
      maxActivePerScope: 100,
    },
  };

  const both = formatAgentPromptView(input);
  assert.ok(both.includes('## Always on — how you work'));
  assert.ok(both.includes('### User — all workspaces'));
  assert.ok(both.includes('### This workspace'));
  assert.ok(both.includes('## On file — descriptions for recall'));
  assert.ok(both.includes('u-rule-1'));
  assert.ok(both.includes('u-rule-2'));
  assert.equal(both.includes('u-rule-3'), false);
  assert.ok(both.includes('p-rule-1'));
  assert.equal(both.includes('p-rule-2'), false);
  assert.ok(both.includes('1 more workspace rules omitted'));
  assert.ok(both.includes('[user] u1 — du #u'));
  assert.equal(both.includes('p1 — dp'), false);
  assert.ok(both.includes('2 more memories omitted'));

  const rulesOnly = formatAgentPromptView({ ...input, includeIndex: false });
  assert.ok(rulesOnly.includes('## Always on — how you work'));
  assert.equal(rulesOnly.includes('## On file'), false);
  assert.equal(rulesOnly.includes('[user] u1'), false);
  assert.equal(rulesOnly.includes('memories omitted'), false);
  assert.ok(rulesOnly.includes('u-rule-1'));
  assert.equal(rulesOnly.endsWith('\n'), false);

  const indexOnly = formatAgentPromptView({ ...input, includeRules: false });
  assert.equal(indexOnly.includes('## Always on'), false);
  assert.equal(indexOnly.includes('### User — all workspaces'), false);
  assert.equal(indexOnly.includes('### This workspace'), false);
  assert.equal(indexOnly.includes('u-rule'), false);
  assert.equal(indexOnly.includes('p-rule'), false);
  assert.ok(indexOnly.startsWith('## On file — descriptions for recall\n'));
  assert.ok(indexOnly.includes('[user] u1 — du #u'));
  assert.ok(indexOnly.includes('2 more memories omitted'));

  const neither = formatAgentPromptView({ ...input, includeRules: false, includeIndex: false });
  assert.equal(neither, '');
  assert.equal(formatAgentPromptView({ ...input, includeRules: true, includeIndex: true }), both);
  assert.equal(formatAgentPromptView(input), both);
});

// ---------------------------------------------------------------------------
// audit
// ---------------------------------------------------------------------------

async function auditFixture(t) {
  const storageRoot = await tempDir(t);
  const userRoot = resolveUserMemoryRoot({ storageRoot });
  const projectRoot = resolveProjectMemoryRoot({ storageRoot, workspaceId: 'ws1' });
  const userStore = new MemoryStore({ rootDir: userRoot, scope: 'user' });
  const projectStore = new MemoryStore({ rootDir: projectRoot, scope: 'project' });
  await userStore.ensureRoot();
  await projectStore.ensureRoot();

  await putMemory(
    userStore,
    ALWAYS_ON_FILE,
    { tags: ['shared'], title: '用户规则', description: '用户规则描述' },
    'user rule one',
  );
  await putMemory(
    userStore,
    'u-mem.md',
    { name: 'u-mem', tags: ['shared'], title: 'U', description: 'U desc' },
    'link to [[p-mem]]',
  );
  await putMemory(
    projectStore,
    ALWAYS_ON_FILE,
    { tags: ['shared'], title: '项目规则', description: '项目规则描述' },
    'project rule one',
  );
  await putMemory(
    projectStore,
    'p-mem.md',
    { name: 'p-mem', tags: ['shared'], title: 'P', description: 'P desc' },
    'link to [[u-mem]]',
  );
  await userStore.reconcileIndex();
  await projectStore.reconcileIndex();
  return { storageRoot, userRoot, projectRoot, userStore, projectStore };
}

async function auditStores(fixture, limits, extra = {}) {
  const [userEntries, projectEntries, userIndex, projectIndex, userUsage, projectUsage] = await Promise.all([
    fixture.userStore.listEntries({ includeInvalid: true }),
    fixture.projectStore.listEntries({ includeInvalid: true }),
    fixture.userStore.readIndex(),
    fixture.projectStore.readIndex(),
    fixture.userStore.usage(),
    fixture.projectStore.usage(),
  ]);
  const roots = [
    { scope: 'user', rootDir: fixture.userRoot, entries: userEntries, indexText: userIndex, usage: userUsage },
    {
      scope: 'project',
      rootDir: fixture.projectRoot,
      entries: projectEntries,
      indexText: projectIndex,
      usage: projectUsage,
      workspacePath: '/work/secret-project',
    },
  ];
  return auditMemory({ roots, limits, ...extra });
}

function codesOf(result) {
  return result.issues.map(issue => issue.code);
}

test('audit: clean fixture has no issues and empty roots are clean', async t => {
  const fixture = await auditFixture(t);
  const clean = await auditStores(fixture);
  assert.deepEqual(clean, { issues: [], counts: { errors: 0, warnings: 0 } });

  const empty = auditMemory({
    roots: [
      {
        scope: 'user',
        rootDir: '/tmp/none',
        entries: [],
        indexText: '',
        usage: { alwaysOn: { lines: 0, chars: 0 }, index: { lines: 0, chars: 0 }, activeOnFile: 0 },
      },
    ],
  });
  assert.deepEqual(empty, { issues: [], counts: { errors: 0, warnings: 0 } });
});

test('audit: reports frontmatter, field, scope, layer and tag violations', async t => {
  const fixture = await auditFixture(t);
  await fixture.projectStore.writeFile('broken.md', 'plain text');
  const noTitle = memoryMeta({ name: 'no-title', scope: 'project', tags: ['shared'], title: '' });
  await fixture.projectStore.writeFile('no-title.md', renderMemoryFile(noTitle, 'body'));
  await putMemory(fixture.projectStore, 'wrong-scope.md', { name: 'wrong-scope', scope: 'user', tags: ['shared'] });
  await putMemory(fixture.projectStore, 'wrong-layer.md', { name: 'wrong-layer', layer: 'always-on', tags: ['shared'] });
  await putMemory(fixture.projectStore, 'empty-tags.md', { name: 'empty-tags', tags: [] });

  const result = await auditStores(fixture);
  const codes = codesOf(result);
  assert.ok(codes.includes('FRONTMATTER_INVALID'));
  assert.ok(codes.includes('MISSING_FIELD'));
  assert.ok(codes.includes('SCOPE_MISMATCH'));
  assert.ok(codes.includes('LAYER_MISMATCH'));
  assert.ok(codes.includes('INVALID_TAGS'));
  assert.ok(
    result.issues.some(issue => issue.code === 'FRONTMATTER_INVALID' && issue.file === 'broken.md'),
  );
  assert.ok(
    result.issues.some(
      issue => issue.code === 'MISSING_FIELD' && issue.file === 'no-title.md' && issue.message.includes('title'),
    ),
  );
  assert.ok(
    result.issues.some(
      issue => issue.code === 'SCOPE_MISMATCH' && issue.file === 'wrong-scope.md' && issue.severity === 'error',
    ),
  );
  assert.ok(
    result.issues.some(
      issue => issue.code === 'LAYER_MISMATCH' && issue.file === 'wrong-layer.md' && issue.severity === 'error',
    ),
  );
  assert.ok(
    result.issues.some(issue => issue.code === 'INVALID_TAGS' && issue.file === 'empty-tags.md'),
  );
  assert.equal(result.counts.errors, result.issues.filter(issue => issue.severity === 'error').length);
  assert.equal(result.counts.warnings, result.issues.filter(issue => issue.severity === 'warn').length);
});

test('audit: reports duplicate names across scopes', async t => {
  const fixture = await auditFixture(t);
  await putMemory(fixture.userStore, 'dup.md', { name: 'dup', scope: 'user', tags: ['shared'] });
  await putMemory(fixture.projectStore, 'dup.md', { name: 'dup', scope: 'project', tags: ['shared'] });
  await fixture.userStore.reconcileIndex();
  await fixture.projectStore.reconcileIndex();

  const result = await auditStores(fixture);
  const dupIssues = result.issues.filter(issue => issue.code === 'DUPLICATE_NAME');
  assert.equal(dupIssues.length, 2);
  assert.deepEqual(dupIssues.map(issue => issue.scope).sort(), ['project', 'user']);
  assert.ok(dupIssues.every(issue => issue.severity === 'error' && issue.message.includes('dup')));
});

test('audit: reports isolated nodes, dangling links and links to discarded memories', async t => {
  const fixture = await auditFixture(t);
  await putMemory(fixture.projectStore, 'lonely.md', { name: 'lonely', tags: ['lonely-tag'] }, 'no links');
  await putMemory(fixture.projectStore, 'dangle.md', { name: 'dangle', tags: ['shared'] }, 'see [[ghost]]');
  await putMemory(
    fixture.projectStore,
    'old-invalid.md',
    { name: 'old-invalid', tags: ['shared'], status: 'invalid' },
    'old',
  );
  await putMemory(
    fixture.projectStore,
    'linker.md',
    { name: 'linker', tags: ['shared'] },
    'see [[old-invalid]]',
  );
  await fixture.projectStore.reconcileIndex();

  const result = await auditStores(fixture);
  assert.ok(
    result.issues.some(
      issue =>
        issue.code === 'ISOLATED_NODE' && issue.file === 'lonely.md' && issue.severity === 'warn',
    ),
  );
  assert.ok(
    result.issues.some(
      issue =>
        issue.code === 'DANGLING_LINK' &&
        issue.file === 'dangle.md' &&
        issue.message.includes('ghost'),
    ),
  );
  assert.ok(
    result.issues.some(
      issue =>
        issue.code === 'LINK_TO_INVALID' &&
        issue.file === 'linker.md' &&
        issue.message.includes('old-invalid'),
    ),
  );
  assert.equal(
    result.issues.some(issue => issue.code === 'DANGLING_LINK' && issue.file === 'linker.md'),
    false,
  );
});

test('audit: checks supersedes targets', async t => {
  const fixture = await auditFixture(t);
  await putMemory(
    fixture.projectStore,
    'sup-missing.md',
    { name: 'sup-missing', tags: ['shared'], supersedes: 'ghost' },
  );
  await putMemory(fixture.projectStore, 'target-active.md', { name: 'target-active', tags: ['shared'] });
  await putMemory(
    fixture.projectStore,
    'sup-active.md',
    { name: 'sup-active', tags: ['shared'], supersedes: 'target-active' },
  );
  await fixture.projectStore.reconcileIndex();

  const result = await auditStores(fixture);
  assert.ok(
    result.issues.some(
      issue =>
        issue.code === 'SUPERSEDES_MISSING' &&
        issue.file === 'sup-missing.md' &&
        issue.severity === 'error',
    ),
  );
  assert.ok(
    result.issues.some(
      issue =>
        issue.code === 'SUPERSEDES_NOT_INVALID' &&
        issue.file === 'sup-active.md' &&
        issue.message.includes('target-active'),
    ),
  );
});

test('audit: checks index missing, dangling and invalid lines', async t => {
  const fixture = await auditFixture(t);
  await putMemory(fixture.projectStore, 'unindexed.md', { name: 'unindexed', tags: ['shared'] });
  const missing = await auditStores(fixture);
  assert.ok(
    missing.issues.some(
      issue =>
        issue.code === 'INDEX_MISSING' && issue.file === 'unindexed.md' && issue.severity === 'error',
    ),
  );

  await putMemory(fixture.projectStore, 'old.md', { name: 'old', tags: ['shared'], status: 'invalid' });
  await fs.writeFile(
    path.join(fixture.projectRoot, MEMORY_INDEX_NAME),
    [
      '- [P](p-mem.md) — P desc · #shared',
      '- [Ghost](ghost.md) — gone · #x',
      '- [U](u-mem.md) — wrong file · #x',
      '- [Old](old.md) — invalid target · #x',
      'not an index line',
    ].join('\n') + '\n',
  );
  const result = await auditStores(fixture);
  const dangling = result.issues.filter(issue => issue.code === 'INDEX_DANGLING');
  assert.deepEqual(dangling.map(issue => issue.file).sort(), ['ghost.md', 'old.md', 'u-mem.md']);
  assert.ok(dangling.every(issue => issue.severity === 'error'));
  assert.ok(result.issues.some(issue => issue.code === 'INDEX_INVALID_LINE'));
  assert.ok(
    result.issues.some(issue => issue.code === 'INDEX_MISSING' && issue.file === 'unindexed.md'),
  );
});

test('audit: reports budget violations and suspicious user content', async t => {
  const fixture = await auditFixture(t);
  const tight = limitsFor(
    normalizeConfig({
      alwaysOnUserLines: 0,
      indexLines: 0,
      bodyChars: 5,
      maxActivePerScope: 0,
    }),
  );
  const budget = await auditStores(fixture, tight);
  const codes = codesOf(budget);
  assert.ok(codes.includes('INDEX_OVER_BUDGET'));
  assert.ok(codes.includes('ALWAYS_ON_OVER_BUDGET'));
  assert.ok(codes.includes('BODY_TOO_LONG'));
  assert.ok(codes.includes('ACTIVE_LIMIT_EXCEEDED'));
  for (const code of ['INDEX_OVER_BUDGET', 'ALWAYS_ON_OVER_BUDGET', 'BODY_TOO_LONG', 'ACTIVE_LIMIT_EXCEEDED']) {
    assert.ok(budget.issues.filter(issue => issue.code === code).every(issue => issue.severity === 'warn'));
  }

  await fixture.userStore.updateFile('u-mem.md', {
    body: 'link to [[p-mem]] and /work/secret-project/src/app.js',
  });
  await fixture.userStore.reconcileIndex();
  const suspicious = await auditStores(fixture);
  assert.ok(
    suspicious.issues.some(
      issue =>
        issue.code === 'SUSPICIOUS_USER_CONTENT' &&
        issue.scope === 'user' &&
        issue.file === 'u-mem.md' &&
        issue.severity === 'warn' &&
        issue.message.includes('/work/secret-project'),
    ),
  );
  assert.equal(
    suspicious.issues.some(
      issue => issue.code === 'SUSPICIOUS_USER_CONTENT' && issue.file === ALWAYS_ON_FILE,
    ),
    false,
  );

  // cwd passed at the top level also feeds the check.
  const withCwd = await auditStores(fixture, undefined, { cwd: '/work/secret-project' });
  assert.ok(withCwd.issues.some(issue => issue.code === 'SUSPICIOUS_USER_CONTENT'));
});

test('audit: merged index budget sums user and project usage once with scope all', async t => {
  const fixture = await auditFixture(t);
  const underCombined = await auditStores(
    fixture,
    limitsFor(normalizeConfig({ indexLines: 2, indexChars: 25000 })),
  );
  assert.equal(codesOf(underCombined).includes('INDEX_OVER_BUDGET'), false);

  const tight = await auditStores(
    fixture,
    limitsFor(normalizeConfig({ indexLines: 1, indexChars: 25000 })),
  );
  const overIssues = tight.issues.filter(issue => issue.code === 'INDEX_OVER_BUDGET');
  assert.equal(overIssues.length, 1);
  assert.equal(overIssues[0].severity, 'warn');
  assert.equal(overIssues[0].scope, 'all');
  assert.ok(overIssues[0].message.includes('2 lines'));
  assert.ok(overIssues[0].message.includes('budget 1 lines'));

  const userOnlyOver = auditMemory({
    roots: [
      {
        scope: 'user',
        rootDir: fixture.userRoot,
        entries: await fixture.userStore.listEntries({ includeInvalid: true }),
        indexText: await fixture.userStore.readIndex(),
        usage: await fixture.userStore.usage(),
      },
    ],
    limits: limitsFor(normalizeConfig({ indexLines: 0, indexChars: 25000 })),
  });
  const singleOver = userOnlyOver.issues.filter(issue => issue.code === 'INDEX_OVER_BUDGET');
  assert.equal(singleOver.length, 1);
  assert.equal(singleOver[0].scope, 'all');
  assert.ok(singleOver[0].message.includes('1 lines'));
});

test('audit: user-only audit detects active project paths via workspacePath and cwd', async t => {
  const fixture = await auditFixture(t);
  await fixture.userStore.updateFile('u-mem.md', {
    body: 'link to [[p-mem]] and /work/secret-project/src/app.js',
  });
  const roots = [
    {
      scope: 'user',
      rootDir: fixture.userRoot,
      entries: await fixture.userStore.listEntries({ includeInvalid: true }),
      indexText: await fixture.userStore.readIndex(),
      usage: await fixture.userStore.usage(),
    },
  ];

  const baseline = auditMemory({ roots });
  assert.equal(codesOf(baseline).includes('SUSPICIOUS_USER_CONTENT'), false);

  const viaWorkspacePath = auditMemory({ roots, workspacePath: '/work/secret-project' });
  const hit = viaWorkspacePath.issues.find(issue => issue.code === 'SUSPICIOUS_USER_CONTENT');
  assert.ok(hit);
  assert.equal(hit.severity, 'warn');
  assert.equal(hit.scope, 'user');
  assert.equal(hit.file, 'u-mem.md');
  assert.ok(hit.message.includes('/work/secret-project'));

  for (const extra of [{ cwd: '/work/secret-project' }, { roots: [...roots, { scope: 'project', workspacePath: '/work/secret-project' }] }]) {
    const result = auditMemory({ roots, ...extra });
    assert.ok(result.issues.some(issue => issue.code === 'SUSPICIOUS_USER_CONTENT'));
  }

  // Paths from unrelated workspaces and the storage root's parent directory are
  // not project-specific; otherwise any shared workspace folder would flag user memories.
  const unrelated = auditMemory({
    roots: [...roots, { scope: 'project', rootDir: '/data/dsh-home/memories/projects/project-1/memory', workspacePath: '/some/other/project' }],
  });
  assert.equal(codesOf(unrelated).includes('SUSPICIOUS_USER_CONTENT'), false);
});

test('audit: is read-only', async t => {
  const fixture = await auditFixture(t);
  await putMemory(fixture.projectStore, 'lonely.md', { name: 'lonely', tags: ['lonely-tag'] }, 'no links');
  const before = await fixture.projectStore.readFile('lonely.md');
  await auditStores(fixture);
  const after = await fixture.projectStore.readFile('lonely.md');
  assert.equal(after.content, before.content);
  assert.equal(after.revision, before.revision);
});

// ---------------------------------------------------------------------------
// prompt
// ---------------------------------------------------------------------------

test('prompt: buildMemoryContent keeps policy and leaves schema and storage details to the tool', () => {
  const text = buildMemoryContent();
  assert.ok(text.includes('## Memory'));
  assert.ok(text.includes('`user` scope'));
  assert.ok(text.includes('`project` scope'));
  assert.ok(text.includes('`always-on`'));
  assert.ok(text.includes('`on-file`'));
  assert.ok(text.includes('[[name]]'));
  assert.ok(text.includes('Memory settings'));
  assert.ok(text.includes('do not edit memory files directly'));
  for (const secret of ['created', 'updated', 'source', 'supersedes', 'semantic', 'episodic', 'procedural', '/mem/user', '200 lines', 'MEMORY.md']) {
    assert.equal(text.includes(secret), false, secret);
  }
});

test('prompt: buildMaintenancePrompt includes schema, kinds, audit issues and memories', () => {
  const memories = [
    {
      scope: 'project',
      file: 'alpha.md',
      revision: 'rev-alpha',
      name: 'alpha',
      title: 'Alpha',
      description: 'desc',
      type: 'semantic',
      layer: 'on-file',
      tags: ['a'],
      status: 'active',
      body: 'alpha body',
    },
    {
      scope: 'user',
      file: 'u.md',
      revision: 'rev-u',
      name: 'u',
      title: 'U',
      description: 'desc',
      type: 'procedural',
      layer: 'on-file',
      tags: ['u'],
      status: 'active',
      body: 'u body',
    },
  ];
  const audit = {
    issues: [
      { severity: 'warn', code: 'ISOLATED_NODE', scope: 'project', file: 'alpha.md', message: 'isolated' },
    ],
    counts: { errors: 0, warnings: 1 },
  };
  const { system, user } = buildMaintenancePrompt({ memories, audit, limits: DEFAULT_LIMITS });
  assert.ok(system.includes('"proposals"'));
  assert.ok(system.includes('JSON'));
  for (const kind of ['update', 'retag', 'link', 'merge', 'discard', 'delete', 'move-scope']) {
    assert.ok(system.includes(`\`${kind}\``), kind);
  }
  assert.ok(system.includes('never invent facts'));
  assert.ok(user.includes('## Budgets'));
  assert.ok(user.includes('## Audit issues'));
  assert.ok(user.includes('ISOLATED_NODE'));
  assert.ok(user.includes('alpha.md'));
  assert.equal(user.includes('rev-alpha'), false);
  assert.equal(user.includes('revision'), false);
  assert.ok(user.includes('alpha body'));
  assert.ok(user.includes('Memories (JSON)'));

  const storeShaped = buildMaintenancePrompt({
    memories: [
      {
        file: 'b.md',
        revision: 'r-b',
        meta: memoryMeta({ name: 'b', scope: 'project', tags: ['b'] }),
        body: 'b body',
      },
    ],
    audit: [],
    limits: DEFAULT_LIMITS,
  });
  assert.ok(storeShaped.user.includes('"file": "b.md"'));
  assert.ok(storeShaped.user.includes('"scope": "project"'));
  assert.ok(storeShaped.user.includes('b body'));
  assert.ok(storeShaped.user.includes('(none)'));
  assert.equal(storeShaped.user.includes('"created"'), false);
  assert.equal(storeShaped.user.includes('"updated"'), false);
  assert.equal(storeShaped.user.includes('"status"'), false);
  assert.equal(storeShaped.user.includes('2026-12-25'), false);

  const alwaysOnPrompt = buildMaintenancePrompt({
    memories: [
      {
        file: 'always-on.md',
        revision: 'r-rule',
        meta: memoryMeta({ name: 'always-on', layer: 'always-on', tags: ['rules'] }),
        body: 'rule body',
      },
    ],
    audit: [],
    limits: DEFAULT_LIMITS,
  });
  assert.equal(alwaysOnPrompt.user.includes('always-on.md'), false);
  assert.equal(alwaysOnPrompt.user.includes('rule body'), false);
});

test('prompt: parseMaintenanceResponse tolerates prose and fences and validates proposals', () => {
  const raw = {
    proposals: [
      {
        id: 'whatever',
        kind: 'update',
        scope: 'project',
        targets: [{ file: 'alpha.md', scope: 'project' }],
        rationale: 'better title',
        changes: { title: 'New' },
      },
      {
        kind: 'move-scope',
        scope: 'project',
        targets: [{ file: 'beta.md', scope: 'project' }],
        rationale: 'user level',
        changes: { toScope: 'user' },
      },
    ],
  };
  const parsed = parseMaintenanceResponse(JSON.stringify(raw));
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.proposals.length, 2);
  assert.equal(parsed.proposals[0].id, 'p1');
  assert.equal(parsed.proposals[1].id, 'p2');
  assert.equal(parsed.proposals[1].changes.toScope, 'user');
  assert.equal(parsed.proposals[0].rationale, 'better title');
  assert.equal(Object.hasOwn(parsed.proposals[0].targets[0], 'revision'), false);

  const fenced = parseMaintenanceResponse(
    `Here is the plan:\n\`\`\`json\n${JSON.stringify(raw)}\n\`\`\`\nDone.`,
  );
  assert.deepEqual(fenced.errors, []);
  assert.equal(fenced.proposals.length, 2);

  const prose = parseMaintenanceResponse(`Plan: ${JSON.stringify(raw)} thanks`);
  assert.equal(prose.proposals.length, 2);

  assert.deepEqual(parseMaintenanceResponse('not json at all'), {
    proposals: [],
    errors: ['no JSON object found in response'],
  });
  assert.deepEqual(parseMaintenanceResponse(''), {
    proposals: [],
    errors: ['empty maintenance response'],
  });
  const broken = parseMaintenanceResponse('{ "proposals": [ }');
  assert.deepEqual(broken.proposals, []);
  assert.ok(broken.errors.length > 0);
  const noArray = parseMaintenanceResponse('{"proposals": "nope"}');
  assert.deepEqual(noArray.proposals, []);
  assert.ok(noArray.errors[0].includes('proposals'));

  const mixed = parseMaintenanceResponse(
    JSON.stringify({
      proposals: [
        { kind: 'nonsense', targets: [{ file: 'a.md', scope: 'project', revision: 'r' }] },
        { kind: 'update', targets: [{ file: 'b.md', scope: 'project' }], changes: {} },
        { kind: 'update', targets: [{ file: 'c.md', scope: 'project', revision: 'r' }], changes: { tags: ['Bad Tag'] } },
        { kind: 'merge', targets: [{ file: 'd.md', scope: 'project', revision: 'r' }], changes: { body: 'x' } },
        { kind: 'update', targets: [{ file: 'e.md', scope: 'project', revision: 'r' }], changes: {} },
        { kind: 'update', targets: [{ file: 'f.md', scope: 'project', revision: 'r' }], rationale: 'ok', changes: { body: 'new body' } },
        { kind: 'update', targets: [{ file: 'g.md', scope: 'project', revision: 'r' }], changes: { body: 'x' }, extra: true },
        { kind: 'discard', targets: [{ file: '../escape.md', scope: 'project', revision: 'r' }] },
        {
          kind: 'discard',
          targets: [
            { file: 'h.md', scope: 'project', revision: 'r' },
            { file: 'h.md', scope: 'project', revision: 'r' },
          ],
        },
      ],
    }),
  );
  assert.equal(mixed.proposals.length, 2);
  assert.equal(mixed.proposals[0].id, 'p1');
  assert.equal(mixed.proposals[0].targets[0].file, 'f.md');
  assert.equal(mixed.proposals[1].id, 'p2');
  assert.equal(mixed.proposals[1].targets[0].file, 'g.md');
  assert.ok(mixed.errors.length >= 7);

  const noScope = parseMaintenanceResponse(
    JSON.stringify({
      proposals: [
        { kind: 'move-scope', targets: [{ file: 'a.md', scope: 'project', revision: 'r' }] },
      ],
    }),
  );
  assert.deepEqual(noScope.proposals, []);
  assert.ok(noScope.errors[0].includes('toScope'));

  const badScope = parseMaintenanceResponse(
    JSON.stringify({
      proposals: [
        { kind: 'discard', targets: [{ file: 'a.md', scope: 'global', revision: 'r' }] },
      ],
    }),
  );
  assert.deepEqual(badScope.proposals, []);
  assert.ok(badScope.errors[0].includes('scope'));
});

test('prompt: parseMaintenanceResponse accepts common edit-field placements', () => {
  const topLevel = parseMaintenanceResponse(JSON.stringify({
    proposals: [{
      kind: 'update',
      targets: [{ file: 'a.md', scope: 'project' }],
      rationale: 'top-level title',
      title: 'New title',
      tags: ['a'],
    }],
  }));
  assert.deepEqual(topLevel.errors, []);
  assert.deepEqual(topLevel.proposals[0].changes, { title: 'New title', tags: ['a'] });

  const nested = parseMaintenanceResponse(JSON.stringify({
    proposals: [{
      kind: 'retag',
      targets: [{ file: 'b.md', scope: 'project' }],
      changes: { frontmatter: { title: 'Nested', tags: ['b'] } },
    }],
  }));
  assert.deepEqual(nested.errors, []);
  assert.deepEqual(nested.proposals[0].changes, { title: 'Nested', tags: ['b'] });

  const mixed = parseMaintenanceResponse(JSON.stringify({
    proposals: [{
      kind: 'update',
      targets: [{ file: 'c.md', scope: 'project' }],
      changes: { description: 'from changes' },
      description: 'from top level',
      body: 'body',
    }],
  }));
  assert.deepEqual(mixed.errors, []);
  assert.deepEqual(mixed.proposals[0].changes, { description: 'from changes', body: 'body' });
});

test('prompt: buildMaintenanceRepairPrompt carries the original context, response and errors', () => {
  const prompt = { system: 'SYSTEM', user: 'USER' };
  const repair = buildMaintenanceRepairPrompt({
    prompt,
    response: '{"proposals":[{"kind":"update"}]}',
    errors: ['proposals[0]: update requires at least one of title, description, tags, body'],
  });
  assert.equal(repair.system, 'SYSTEM');
  assert.ok(repair.user.startsWith('USER'));
  assert.ok(repair.user.includes('## Previous response (invalid proposal output)'));
  assert.ok(repair.user.includes('{"proposals":[{"kind":"update"}]}'));
  assert.ok(repair.user.includes('proposals[0]: update requires at least one of title, description, tags, body'));
  assert.ok(repair.user.includes('Return a corrected JSON object'));
});

// ---------------------------------------------------------------------------
// maintenance
// ---------------------------------------------------------------------------

async function maintenanceFixture(t) {
  const root = await tempDir(t);
  const userStore = new MemoryStore({ rootDir: path.join(root, 'user'), scope: 'user' });
  const projectStore = new MemoryStore({ rootDir: path.join(root, 'project'), scope: 'project' });
  await userStore.ensureRoot();
  await projectStore.ensureRoot();
  const alpha = await putMemory(
    projectStore,
    'alpha.md',
    { name: 'alpha', tags: ['a'], title: 'Alpha', description: 'alpha desc' },
    'alpha body',
  );
  const beta = await putMemory(
    projectStore,
    'beta.md',
    { name: 'beta', tags: ['b'], title: 'Beta', description: 'beta desc' },
    'beta body',
  );
  const gamma = await putMemory(
    userStore,
    'gamma.md',
    { name: 'gamma', scope: 'user', tags: ['g'], title: 'Gamma', description: 'gamma desc' },
    'gamma body',
  );
  return { root, userStore, projectStore, alpha, beta, gamma };
}

test('maintenance: normalizeProposal assigns stable ids and defaults', () => {
  const p0 = normalizeProposal(
    {
      kind: 'update',
      targets: [{ file: 'a.md', scope: 'project', revision: 'r1' }],
      changes: { title: 'x' },
    },
    0,
  );
  assert.deepEqual(p0, {
    id: 'p1',
    kind: 'update',
    scope: 'project',
    targets: [{ file: 'a.md', scope: 'project', revision: 'r1' }],
    rationale: '',
    changes: { title: 'x' },
  });
  assert.equal(
    normalizeProposal({ kind: 'discard', scope: 'user', targets: [{ file: 'b.md', scope: 'user', revision: 'r2' }] }, 4).id,
    'p5',
  );
  assert.deepEqual(normalizeProposal(null, 1), {
    id: 'p2',
    kind: '',
    scope: '',
    targets: [],
    rationale: '',
    changes: {},
  });
  const withDefaults = normalizeProposal(
    { kind: 'merge', scope: 'project', targets: [{ file: 'a.md', revision: 'r' }] },
    0,
  );
  assert.equal(withDefaults.targets[0].scope, 'project');
  assert.equal(withDefaults.targets[0].file, 'a.md');
  assert.deepEqual(withDefaults.changes, {});
  assert.equal(normalizeProposal({ id: 'ignored', kind: 'discard', targets: [] }, 2).id, 'p3');
});

test('maintenance: update, retag and link apply with revision checks', async t => {
  const fx = await maintenanceFixture(t);
  const stores = { userStore: fx.userStore, projectStore: fx.projectStore };

  const update = await applyProposal(
    {
      kind: 'update',
      scope: 'project',
      targets: [{ file: 'alpha.md', scope: 'project', revision: fx.alpha.revision }],
      changes: { title: 'Alpha 2', description: 'new desc', tags: ['a', 'a2'], body: 'new alpha body' },
    },
    stores,
  );
  assert.equal(update.ok, true);
  assert.equal(update.applied.kind, 'update');
  assert.deepEqual(update.applied.files, ['project:alpha.md']);
  let entry = await fx.projectStore.readFile('alpha.md');
  assert.equal(entry.meta.title, 'Alpha 2');
  assert.equal(entry.meta.description, 'new desc');
  assert.deepEqual(entry.meta.tags, ['a', 'a2']);
  assert.equal(entry.body, 'new alpha body');
  assert.equal(entry.meta.updated, today());
  assert.equal(entry.meta.created, '2026-12-20');
  assert.equal(entry.meta.name, 'alpha');

  const retag = await applyProposal(
    {
      kind: 'retag',
      targets: [{ file: 'alpha.md', scope: 'project', revision: entry.revision }],
      changes: { tags: ['a2'] },
    },
    stores,
  );
  assert.equal(retag.ok, true);
  entry = await fx.projectStore.readFile('alpha.md');
  assert.deepEqual(entry.meta.tags, ['a2']);

  const link = await applyProposal(
    {
      kind: 'link',
      targets: [{ file: 'alpha.md', scope: 'project', revision: entry.revision }],
      changes: { body: 'new alpha body [[beta]]' },
    },
    stores,
  );
  assert.equal(link.ok, true);
  entry = await fx.projectStore.readFile('alpha.md');
  assert.ok(entry.body.includes('[[beta]]'));

  const stale = await applyProposal(
    {
      kind: 'update',
      targets: [{ file: 'alpha.md', scope: 'project', revision: fx.alpha.revision }],
      changes: { title: 'stale' },
    },
    stores,
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.skipped.reason, 'stale');
  assert.equal(stale.skipped.file, 'alpha.md');
  assert.equal(stale.skipped.actualRevision, entry.revision);
  assert.equal((await fx.projectStore.readFile('alpha.md')).meta.title, 'Alpha 2');

  const missing = await applyProposal(
    {
      kind: 'update',
      targets: [{ file: 'ghost.md', scope: 'project', revision: 'r' }],
      changes: { title: 'x' },
    },
    stores,
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.skipped.reason, 'not_found');

  const badTags = await applyProposal(
    {
      kind: 'update',
      targets: [{ file: 'alpha.md', scope: 'project', revision: entry.revision }],
      changes: { tags: [] },
    },
    stores,
  );
  assert.equal(badTags.ok, false);
  assert.ok(badTags.error.includes('tags'));

  const badKind = await applyProposal(
    {
      kind: 'rename',
      targets: [{ file: 'alpha.md', scope: 'project', revision: entry.revision }],
    },
    stores,
  );
  assert.equal(badKind.ok, false);
  assert.ok(badKind.error.includes('kind'));

  const duplicate = await applyProposal(
    {
      kind: 'discard',
      targets: [
        { file: 'alpha.md', scope: 'project', revision: entry.revision },
        { file: 'alpha.md', scope: 'project', revision: entry.revision },
      ],
    },
    stores,
  );
  assert.equal(duplicate.ok, false);
  assert.ok(duplicate.error.includes('duplicate target'));
});

test('maintenance: merge keeps the first target and invalidates the rest', async t => {
  const fx = await maintenanceFixture(t);
  const stores = { userStore: fx.userStore, projectStore: fx.projectStore };

  const staleMerge = await applyProposal(
    {
      kind: 'merge',
      targets: [
        { file: 'alpha.md', scope: 'project', revision: fx.alpha.revision },
        { file: 'beta.md', scope: 'project', revision: 'bad-revision' },
      ],
      changes: { body: 'should not apply' },
    },
    stores,
  );
  assert.equal(staleMerge.ok, false);
  assert.equal(staleMerge.skipped.reason, 'stale');
  assert.equal((await fx.projectStore.readFile('alpha.md')).body, 'alpha body');
  assert.equal((await fx.projectStore.readFile('beta.md')).meta.status, 'active');

  const merged = await applyProposal(
    {
      kind: 'merge',
      scope: 'project',
      targets: [
        { file: 'alpha.md', scope: 'project', revision: fx.alpha.revision },
        { file: 'beta.md', scope: 'project', revision: fx.beta.revision },
      ],
      changes: { title: 'Merged', tags: ['a', 'b'], body: 'alpha body\nbeta body' },
    },
    stores,
  );
  assert.equal(merged.ok, true);
  assert.equal(merged.applied.kept, 'project:alpha.md');
  assert.deepEqual(merged.applied.invalidated, ['project:beta.md']);
  const alpha = await fx.projectStore.readFile('alpha.md');
  const beta = await fx.projectStore.readFile('beta.md');
  assert.equal(alpha.meta.title, 'Merged');
  assert.equal(alpha.meta.status, 'active');
  assert.equal(alpha.body, 'alpha body\nbeta body');
  assert.equal(beta.meta.status, 'invalid');

  const oneTarget = await applyProposal(
    {
      kind: 'merge',
      targets: [{ file: 'alpha.md', scope: 'project', revision: alpha.revision }],
      changes: { body: 'x' },
    },
    stores,
  );
  assert.equal(oneTarget.ok, false);
  assert.ok(oneTarget.error.includes('two targets'));
});

test('maintenance: discard works across scopes and with a single store', async t => {
  const fx = await maintenanceFixture(t);
  const stores = { userStore: fx.userStore, projectStore: fx.projectStore };

  const userOnly = await applyProposal(
    {
      kind: 'discard',
      targets: [{ file: 'gamma.md', scope: 'user', revision: fx.gamma.revision }],
    },
    { userStore: fx.userStore },
  );
  assert.equal(userOnly.ok, true);
  assert.equal((await fx.userStore.readFile('gamma.md')).meta.status, 'invalid');

  const both = await applyProposal(
    {
      kind: 'discard',
      targets: [
        { file: 'alpha.md', scope: 'project', revision: fx.alpha.revision },
        { file: 'beta.md', scope: 'project', revision: fx.beta.revision },
      ],
    },
    stores,
  );
  assert.equal(both.ok, true);
  assert.equal((await fx.projectStore.readFile('alpha.md')).meta.status, 'invalid');
  assert.equal((await fx.projectStore.readFile('beta.md')).meta.status, 'invalid');

  const stale = await applyProposal(
    {
      kind: 'discard',
      targets: [{ file: 'alpha.md', scope: 'project', revision: fx.alpha.revision }],
    },
    stores,
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.skipped.reason, 'stale');
});

test('maintenance: delete moves targets to trash', async t => {
  const fx = await maintenanceFixture(t);
  const stores = { userStore: fx.userStore, projectStore: fx.projectStore };

  const result = await applyProposal(
    {
      kind: 'delete',
      targets: [
        { file: 'alpha.md', scope: 'project', revision: fx.alpha.revision },
        { file: 'gamma.md', scope: 'user', revision: fx.gamma.revision },
      ],
    },
    stores,
  );
  assert.equal(result.ok, true);
  assert.equal(result.applied.batches.length, 2);
  await assert.rejects(() => fx.projectStore.readFile('alpha.md'), err => err.code === 'MEMORY_NOT_FOUND');
  await assert.rejects(() => fx.userStore.readFile('gamma.md'), err => err.code === 'MEMORY_NOT_FOUND');
  assert.equal((await fx.projectStore.listTrash())[0].files[0].file, 'alpha.md');
  assert.equal((await fx.userStore.listTrash())[0].files[0].file, 'gamma.md');

  const stale = await applyProposal(
    {
      kind: 'delete',
      targets: [{ file: 'beta.md', scope: 'project', revision: 'wrong' }],
    },
    stores,
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.skipped.reason, 'stale');
  assert.equal((await fx.projectStore.readFile('beta.md')).meta.status, 'active');
});

test('maintenance: move-scope moves the file and updates scope and updated', async t => {
  const fx = await maintenanceFixture(t);
  const stores = { userStore: fx.userStore, projectStore: fx.projectStore };

  const result = await applyProposal(
    {
      kind: 'move-scope',
      scope: 'project',
      targets: [{ file: 'alpha.md', scope: 'project', revision: fx.alpha.revision }],
      changes: { toScope: 'user' },
    },
    stores,
  );
  assert.equal(result.ok, true);
  assert.equal(result.applied.to, 'user:alpha.md');
  assert.deepEqual(result.applied.files, ['project:alpha.md', 'user:alpha.md']);
  await assert.rejects(() => fx.projectStore.readFile('alpha.md'), err => err.code === 'MEMORY_NOT_FOUND');
  const moved = await fx.userStore.readFile('alpha.md');
  assert.equal(moved.meta.scope, 'user');
  assert.equal(moved.meta.updated, today());
  assert.equal(moved.body, 'alpha body');
  assert.equal(moved.meta.name, 'alpha');
  assert.equal(moved.meta.created, '2026-12-20');
  assert.equal(moved.valid, true);
  const trash = await fx.projectStore.listTrash();
  assert.equal(trash.length, 1);
  assert.equal(trash[0].files[0].file, 'alpha.md');

  const sameScope = await applyProposal(
    {
      kind: 'move-scope',
      targets: [{ file: 'gamma.md', scope: 'user', revision: fx.gamma.revision }],
      changes: { toScope: 'user' },
    },
    stores,
  );
  assert.equal(sameScope.ok, false);
  assert.ok(sameScope.error.includes('already in scope'));

  const fx2 = await maintenanceFixture(t);
  await putMemory(fx2.userStore, 'alpha.md', { name: 'alpha', scope: 'user', tags: ['a'] }, 'existing user alpha');
  const conflict = await applyProposal(
    {
      kind: 'move-scope',
      targets: [{ file: 'alpha.md', scope: 'project', revision: fx2.alpha.revision }],
      changes: { toScope: 'user' },
    },
    { userStore: fx2.userStore, projectStore: fx2.projectStore },
  );
  assert.equal(conflict.ok, false);
  assert.ok(conflict.error.includes('already exists'));
  assert.equal((await fx2.projectStore.readFile('alpha.md')).body, 'alpha body');
  assert.equal((await fx2.userStore.readFile('alpha.md')).body, 'existing user alpha');

  const noDestStore = await applyProposal(
    {
      kind: 'move-scope',
      targets: [{ file: 'alpha.md', scope: 'project', revision: fx2.alpha.revision }],
      changes: { toScope: 'user' },
    },
    { projectStore: fx2.projectStore },
  );
  assert.equal(noDestStore.ok, false);
  assert.ok(noDestStore.error.includes('store not available'));
  assert.equal((await fx2.projectStore.readFile('alpha.md')).body, 'alpha body');

  const fx3 = await maintenanceFixture(t);
  const staleMove = await applyProposal(
    {
      kind: 'move-scope',
      targets: [{ file: 'alpha.md', scope: 'project', revision: 'deadbeef' }],
      changes: { toScope: 'user' },
    },
    { userStore: fx3.userStore, projectStore: fx3.projectStore },
  );
  assert.equal(staleMove.ok, false);
  assert.equal(staleMove.skipped.reason, 'stale');
  assert.equal((await fx3.projectStore.readFile('alpha.md')).body, 'alpha body');
  assert.deepEqual(await fx3.projectStore.listTrash(), []);
  await assert.rejects(() => fx3.userStore.readFile('alpha.md'), err => err.code === 'MEMORY_NOT_FOUND');
});

test('maintenance: merge rolls back kept and invalidated targets when a later target fails', async t => {
  const fx = await maintenanceFixture(t);
  const stores = { userStore: fx.userStore, projectStore: fx.projectStore };
  const delta = await putMemory(
    fx.projectStore,
    'delta.md',
    { name: 'delta', tags: ['d'], title: 'Delta', description: 'delta desc' },
    'delta body',
  );
  const targets = [
    { file: 'alpha.md', scope: 'project', revision: fx.alpha.revision },
    { file: 'beta.md', scope: 'project', revision: fx.beta.revision },
    { file: 'delta.md', scope: 'project', revision: delta.revision },
  ];

  const originalSetStatus = fx.projectStore.setStatus;
  let calls = 0;
  fx.projectStore.setStatus = async function (...args) {
    calls += 1;
    if (calls === 2) throw new Error('simulated setStatus failure');
    return originalSetStatus.apply(this, args);
  };
  let failed;
  try {
    failed = await applyProposal(
      { kind: 'merge', scope: 'project', targets, changes: { title: 'Merged', body: 'merged body' } },
      stores,
    );
  } finally {
    fx.projectStore.setStatus = originalSetStatus;
  }
  assert.equal(calls, 2);
  assert.deepEqual(failed, { ok: false, error: 'simulated setStatus failure', rolledBack: true });

  const alpha = await fx.projectStore.readFile('alpha.md');
  const beta = await fx.projectStore.readFile('beta.md');
  const deltaAfter = await fx.projectStore.readFile('delta.md');
  assert.equal(alpha.content, fx.alpha.content);
  assert.equal(alpha.revision, fx.alpha.revision);
  assert.equal(alpha.meta.title, 'Alpha');
  assert.equal(alpha.meta.status, 'active');
  assert.equal(beta.content, fx.beta.content);
  assert.equal(beta.revision, fx.beta.revision);
  assert.equal(beta.meta.status, 'active');
  assert.equal(deltaAfter.content, delta.content);
  assert.equal(deltaAfter.revision, delta.revision);

  const success = await applyProposal(
    { kind: 'merge', scope: 'project', targets, changes: { title: 'Merged', body: 'merged body' } },
    stores,
  );
  assert.deepEqual(success, {
    ok: true,
    applied: {
      kind: 'merge',
      scope: 'project',
      targets: targets.map(target => ({ scope: target.scope, file: target.file })),
      files: ['project:alpha.md', 'project:beta.md', 'project:delta.md'],
      kept: 'project:alpha.md',
      invalidated: ['project:beta.md', 'project:delta.md'],
    },
  });

  const afterMerge = await fx.projectStore.readFile('alpha.md');
  const stale = await applyProposal(
    { kind: 'merge', scope: 'project', targets, changes: { title: 'Stale' } },
    stores,
  );
  assert.deepEqual(stale, {
    ok: false,
    skipped: {
      reason: 'stale',
      scope: 'project',
      file: 'alpha.md',
      expectedRevision: fx.alpha.revision,
      actualRevision: afterMerge.revision,
    },
  });
});

test('maintenance: rollback refuses to overwrite a concurrent edit and reports it', async t => {
  const fx = await maintenanceFixture(t);
  const stores = { userStore: fx.userStore, projectStore: fx.projectStore };
  const targets = [
    { file: 'alpha.md', scope: 'project', revision: fx.alpha.revision },
    { file: 'beta.md', scope: 'project', revision: fx.beta.revision },
  ];

  const originalSetStatus = fx.projectStore.setStatus;
  const originalWriteFile = fx.projectStore.writeFile;
  fx.projectStore.setStatus = async function () {
    await originalWriteFile.call(fx.projectStore, 'alpha.md', 'externally changed');
    throw new Error('simulated setStatus failure');
  };
  let failed;
  try {
    failed = await applyProposal(
      { kind: 'merge', scope: 'project', targets, changes: { body: 'merged body' } },
      stores,
    );
  } finally {
    fx.projectStore.setStatus = originalSetStatus;
  }
  assert.deepEqual(failed, {
    ok: false,
    error: 'simulated setStatus failure',
    rolledBack: false,
    rollbackError: 'project:alpha.md: memory changed since read: alpha.md',
    remaining: ['project:alpha.md'],
  });
  const alpha = await fx.projectStore.readFile('alpha.md');
  assert.equal(alpha.content, 'externally changed');
  assert.equal(alpha.revision, revisionOf('externally changed'));
  const beta = await fx.projectStore.readFile('beta.md');
  assert.equal(beta.revision, fx.beta.revision);
  assert.equal(beta.meta.status, 'active');
});

test('maintenance: discard rolls back partial changes and reports failed rollbacks', async t => {
  const fx = await maintenanceFixture(t);
  const stores = { userStore: fx.userStore, projectStore: fx.projectStore };
  const targets = [
    { file: 'alpha.md', scope: 'project', revision: fx.alpha.revision },
    { file: 'beta.md', scope: 'project', revision: fx.beta.revision },
  ];

  const originalSetStatus = fx.projectStore.setStatus;
  let calls = 0;
  fx.projectStore.setStatus = async function (...args) {
    calls += 1;
    if (calls === 2) throw new Error('simulated setStatus failure');
    return originalSetStatus.apply(this, args);
  };
  let failed;
  try {
    failed = await applyProposal({ kind: 'discard', targets }, stores);
  } finally {
    fx.projectStore.setStatus = originalSetStatus;
  }
  assert.equal(calls, 2);
  assert.deepEqual(failed, { ok: false, error: 'simulated setStatus failure', rolledBack: true });
  const alpha = await fx.projectStore.readFile('alpha.md');
  const beta = await fx.projectStore.readFile('beta.md');
  assert.equal(alpha.content, fx.alpha.content);
  assert.equal(alpha.revision, fx.alpha.revision);
  assert.equal(alpha.meta.status, 'active');
  assert.equal(beta.revision, fx.beta.revision);
  assert.equal(beta.meta.status, 'active');

  // A snapshot failure before mutation reports rolledBack and leaves files untouched.
  const originalReadFile = fx.projectStore.readFile;
  let reads = 0;
  fx.projectStore.readFile = async function (...args) {
    reads += 1;
    if (reads === 2) throw new Error('simulated snapshot failure');
    return originalReadFile.apply(this, args);
  };
  let snapshotFailed;
  try {
    snapshotFailed = await applyProposal(
      { kind: 'discard', targets: [{ file: 'alpha.md', scope: 'project', revision: fx.alpha.revision }] },
      stores,
    );
  } finally {
    fx.projectStore.readFile = originalReadFile;
  }
  assert.equal(reads, 2);
  assert.deepEqual(snapshotFailed, { ok: false, error: 'simulated snapshot failure', rolledBack: true });
  assert.equal((await fx.projectStore.readFile('alpha.md')).meta.status, 'active');

  const success = await applyProposal({ kind: 'discard', targets }, stores);
  assert.deepEqual(success, {
    ok: true,
    applied: {
      kind: 'discard',
      scope: 'project',
      targets: targets.map(target => ({ scope: target.scope, file: target.file })),
      files: ['project:alpha.md', 'project:beta.md'],
    },
  });
  const afterDiscard = await fx.projectStore.readFile('alpha.md');
  const stale = await applyProposal(
    { kind: 'discard', targets: [{ file: 'alpha.md', scope: 'project', revision: fx.alpha.revision }] },
    stores,
  );
  assert.deepEqual(stale, {
    ok: false,
    skipped: {
      reason: 'stale',
      scope: 'project',
      file: 'alpha.md',
      expectedRevision: fx.alpha.revision,
      actualRevision: afterDiscard.revision,
    },
  });

  const fx2 = await maintenanceFixture(t);
  const originalSetStatus2 = fx2.projectStore.setStatus;
  const originalWriteFile2 = fx2.projectStore.writeFile;
  let calls2 = 0;
  fx2.projectStore.setStatus = async function (...args) {
    calls2 += 1;
    if (calls2 === 2) throw new Error('simulated setStatus failure');
    return originalSetStatus2.apply(this, args);
  };
  fx2.projectStore.writeFile = async function () {
    throw new Error('simulated writeFile failure');
  };
  let rollbackFailed;
  try {
    rollbackFailed = await applyProposal(
      {
        kind: 'discard',
        targets: [
          { file: 'alpha.md', scope: 'project', revision: fx2.alpha.revision },
          { file: 'beta.md', scope: 'project', revision: fx2.beta.revision },
        ],
      },
      { userStore: fx2.userStore, projectStore: fx2.projectStore },
    );
  } finally {
    fx2.projectStore.setStatus = originalSetStatus2;
    fx2.projectStore.writeFile = originalWriteFile2;
  }
  assert.deepEqual(rollbackFailed, {
    ok: false,
    error: 'simulated setStatus failure',
    rolledBack: false,
    rollbackError: 'project:alpha.md: simulated writeFile failure',
    remaining: ['project:alpha.md'],
  });
  assert.equal((await fx2.projectStore.readFile('alpha.md')).meta.status, 'invalid');
  assert.equal((await fx2.projectStore.readFile('beta.md')).meta.status, 'active');
});

test('maintenance: delete restores trashed files on partial failure and reports leftovers', async t => {
  const fx = await maintenanceFixture(t);
  const stores = { userStore: fx.userStore, projectStore: fx.projectStore };
  const targets = [
    { file: 'alpha.md', scope: 'project', revision: fx.alpha.revision },
    { file: 'beta.md', scope: 'project', revision: fx.beta.revision },
    { file: 'gamma.md', scope: 'user', revision: fx.gamma.revision },
  ];

  const originalDelete = fx.userStore.deleteToTrash;
  fx.userStore.deleteToTrash = async function () {
    throw new Error('simulated deleteToTrash failure');
  };
  let failed;
  try {
    failed = await applyProposal({ kind: 'delete', targets }, stores);
  } finally {
    fx.userStore.deleteToTrash = originalDelete;
  }
  assert.deepEqual(failed, { ok: false, error: 'simulated deleteToTrash failure', rolledBack: true });
  const alpha = await fx.projectStore.readFile('alpha.md');
  const beta = await fx.projectStore.readFile('beta.md');
  assert.equal(alpha.content, fx.alpha.content);
  assert.equal(alpha.revision, fx.alpha.revision);
  assert.equal(beta.content, fx.beta.content);
  assert.equal(beta.revision, fx.beta.revision);
  assert.deepEqual(await fx.projectStore.listTrash(), []);
  assert.equal((await fx.userStore.readFile('gamma.md')).revision, fx.gamma.revision);

  const success = await applyProposal({ kind: 'delete', targets }, stores);
  assert.equal(success.ok, true);
  assert.equal(success.applied.kind, 'delete');
  assert.equal(success.applied.batches.length, 3);
  for (const item of success.applied.batches) {
    assert.equal(typeof item.batch, 'string');
    assert.ok(item.batch.length > 0);
  }

  const fx2 = await maintenanceFixture(t);
  const originalDelete2 = fx2.userStore.deleteToTrash;
  const originalRestore2 = fx2.projectStore.restoreTrash;
  fx2.userStore.deleteToTrash = async function () {
    throw new Error('simulated deleteToTrash failure');
  };
  fx2.projectStore.restoreTrash = async function () {
    throw new Error('simulated restoreTrash failure');
  };
  let rollbackFailed;
  try {
    rollbackFailed = await applyProposal(
      {
        kind: 'delete',
        targets: [
          { file: 'alpha.md', scope: 'project', revision: fx2.alpha.revision },
          { file: 'gamma.md', scope: 'user', revision: fx2.gamma.revision },
        ],
      },
      { userStore: fx2.userStore, projectStore: fx2.projectStore },
    );
  } finally {
    fx2.userStore.deleteToTrash = originalDelete2;
    fx2.projectStore.restoreTrash = originalRestore2;
  }
  assert.deepEqual(rollbackFailed, {
    ok: false,
    error: 'simulated deleteToTrash failure',
    rolledBack: false,
    rollbackError: 'project:alpha.md: simulated restoreTrash failure',
    remaining: ['project:alpha.md'],
  });
  await assert.rejects(() => fx2.projectStore.readFile('alpha.md'), err => err.code === 'MEMORY_NOT_FOUND');
  const trash = await fx2.projectStore.listTrash();
  assert.equal(trash.length, 1);
  assert.equal(trash[0].files[0].file, 'alpha.md');
  assert.equal((await fx2.userStore.readFile('gamma.md')).revision, fx2.gamma.revision);
});

test('graph view: shared tags become hubs and unique tags leave isolated memories alone', () => {
  const { userEntries, projectEntries } = sampleGraph();
  const lonely = graphEntry('lonely.md', { scope: 'project', tags: ['lonely'], body: '' });
  const view = buildGraphView({ userEntries, projectEntries: [...projectEntries, lonely] });

  const memoryNodes = view.nodes.filter(node => node.kind === 'memory');
  const tagNodes = view.nodes.filter(node => node.kind === 'tag');
  assert.equal(memoryNodes.length, 9);
  assert.ok(memoryNodes.every(node => node.id.includes(':')));
  assert.deepEqual(tagNodes.map(node => node.id), ['tag:p', 'tag:shared', 'tag:u']);
  assert.deepEqual(Object.fromEntries(tagNodes.map(node => [node.label, node.count])), {
    p: 3,
    shared: 2,
    u: 3,
  });
  assert.equal(view.nodes.some(node => node.id === 'tag:lonely'), false);
  assert.equal(view.nodes.some(node => node.id === 'tag:unique'), false);

  const tagEdges = view.edges.filter(edge => edge.kind === 'tag');
  assert.equal(tagEdges.length, 8);
  assert.ok(tagEdges.every(edge => edge.target.startsWith('tag:') && !edge.source.startsWith('tag:')));
  assert.ok(tagEdges.every(edge => view.nodes.find(node => node.id === edge.target)?.kind === 'tag'));
  assert.ok(view.edges.every(edge => edge.kind !== 'tag' || edge.source !== edge.target));

  assert.ok(view.edges.some(
    edge => edge.kind === 'link' && edge.source === 'user:user-a.md' && edge.target === 'user:user-b.md',
  ));
  assert.ok(view.edges.some(
    edge => edge.kind === 'supersedes' && edge.source === 'project:proj-c.md' && edge.target === 'project:proj-b.md',
  ));
  assert.deepEqual(view.isolated, ['project:lonely.md']);

  const names = view.edges.map(edge => `${edge.kind}|${edge.source}|${edge.target}`);
  assert.equal(new Set(names).size, names.length);
});

test('maintenance: rejects proposals that target the always-on file', async t => {
  const fx = await maintenanceFixture(t);
  const result = await applyProposal(
    {
      kind: 'update',
      targets: [{ file: 'always-on.md', scope: 'project', revision: 'any' }],
      changes: { title: 'x' },
    },
    { userStore: fx.userStore, projectStore: fx.projectStore },
  );
  assert.deepEqual(result, {
    ok: false,
    error: 'always-on rules are not part of maintenance proposals: always-on.md',
  });
});


// ---------------------------------------------------------------------------
// consolidation
// ---------------------------------------------------------------------------

async function consolidationFixture(t, entries) {
  const root = await tempDir(t);
  const store = new MemoryStore({ rootDir: root, scope: 'project' });
  await store.ensureRoot();
  for (const item of entries) {
    await putMemory(store, item.file, {
      name: nameOf(item.file),
      title: item.title ?? nameOf(item.file),
      description: item.description ?? `${nameOf(item.file)} desc`,
      type: item.type ?? 'semantic',
      tags: item.tags ?? ['consolidation-test'],
      ...(item.extra ?? {}),
    }, item.body ?? '正文');
  }
  return { root, store };
}

function infoSets(entries) {
  const all = new Set();
  const numbers = new Set();
  const paths = new Set();
  const commands = new Set();
  for (const entry of entries) {
    const info = extractKeyInfo([entry.meta?.title, entry.meta?.description, entry.body].join('\n'));
    for (const token of info.all) all.add(token);
    for (const token of info.numbers) numbers.add(token);
    for (const token of info.paths) paths.add(token);
    for (const token of info.commands) commands.add(token);
  }
  return { all, numbers, paths, commands };
}

function assertSubset(small, large, label) {
  for (const token of small) assert.ok(large.has(token), `${label} lost ${token}`);
}

test('consolidation: exact duplicates merge once and stay merged on a second pass', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'price-a.md', title: '调价分组口径', description: '同价同调按同一物料', tags: ['price-adjustment'], body: '分组键是名称、型号规格、单位。\n脚本 /data/work/price.mjs。\n命令 `pnpm test`。\n项目叫极光系统。' },
    { file: 'price-b.md', title: '调价分组口径', description: '同价同调按同一物料', tags: ['price-adjustment', 'workbook'], body: '分组键是名称、型号规格、单位。\n脚本 /data/work/price.mjs。\n命令 `pnpm test`。\n项目叫极光系统。\n端口 8080。' },
  ]);
  const before = await fx.store.listEntries({ includeInvalid: true });
  const plan = planConsolidation({ entriesByScope: { project: before } });
  const dedup = plan.operations.filter(op => op.kind === 'dedup_exact');
  assert.equal(dedup.length, 1);
  assert.equal(dedup[0].auto, true);
  const result = await applyConsolidationOperation(dedup[0], { projectStore: fx.store });
  assert.equal(result.ok, true, JSON.stringify(result));
  const after = await fx.store.listEntries({ includeInvalid: true });
  const created = after.find(entry => entry.meta.status === 'active' && entry.meta.merged_from);
  assert.ok(created, 'a new active entry is created');
  assert.deepEqual(created.meta.merged_from, ['price-a', 'price-b']);
  assert.deepEqual(created.meta.tags, ['price-adjustment', 'workbook']);
  assertSubset(infoSets(before).all, infoSets([created]).all, 'exact merge');
  for (const file of ['price-a.md', 'price-b.md']) {
    const original = after.find(entry => entry.file === file);
    assert.equal(original.meta.status, 'invalid');
    assert.equal(original.meta.superseded_by, created.meta.name);
    assert.ok(original.meta.archived_at);
  }
  const second = planConsolidation({ entriesByScope: { project: after } });
  assert.equal(second.operations.filter(op => op.kind === 'dedup_exact').length, 0);
  assert.equal(second.operations.filter(op => op.kind === 'compact').length, 0);
});

test('consolidation: safe compaction keeps numbers, paths, commands and names', async t => {
  const body = [
    '我先检查了配置。',
    '然后运行了排查。',
    '脚本在 /data/work/app.mjs，端口 8080，命令 `pnpm build`，项目叫极光系统。',
    '脚本在 /data/work/app.mjs，端口 8080，命令 `pnpm build`，项目叫极光系统。',
    '完成。',
  ].join('\n');
  const fx = await consolidationFixture(t, [
    { file: 'compact-me.md', title: '部署说明', description: '部署 8080 端口', tags: ['deploy'], body },
  ]);
  const before = await fx.store.listEntries({ includeInvalid: true });
  const beforeInfo = infoSets(before);
  const compacted = compactText(body);
  assert.equal(compacted.changed, true);
  const plan = planConsolidation({ entriesByScope: { project: before } });
  const op = plan.operations.find(candidate => candidate.kind === 'compact');
  assert.ok(op, JSON.stringify(plan.operations));
  assert.equal(op.auto, true);
  const result = await applyConsolidationOperation(op, { projectStore: fx.store });
  assert.equal(result.ok, true, JSON.stringify(result));
  const after = await fx.store.listEntries({ includeInvalid: true });
  const created = after.find(entry => entry.meta.status === 'active' && entry.meta.compacted_from);
  assert.ok(created);
  const afterInfo = infoSets([created]);
  assertSubset(beforeInfo.numbers, afterInfo.numbers, 'numbers');
  assertSubset(beforeInfo.paths, afterInfo.paths, 'paths');
  assertSubset(beforeInfo.commands, afterInfo.commands, 'commands');
  assertSubset(beforeInfo.all, afterInfo.all, 'key info');
  assert.ok(created.body.length < body.length);
  const original = after.find(entry => entry.file === 'compact-me.md');
  assert.equal(original.meta.status, 'invalid');
  assert.equal(original.meta.superseded_by, created.meta.name);
  const second = planConsolidation({ entriesByScope: { project: after } });
  assert.equal(second.operations.filter(candidate => candidate.kind === 'compact').length, 0);
});

test('consolidation: contradictory values are flagged, never merged', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'port-a.md', title: '服务端口', description: '本地服务监听端口', tags: ['config'], body: '端口是 8080。' },
    { file: 'port-b.md', title: '服务端口', description: '本地服务监听端口', tags: ['config'], body: '端口是 9090。' },
  ]);
  const entries = await fx.store.listEntries({ includeInvalid: true });
  const plan = planConsolidation({ entriesByScope: { project: entries } });
  assert.equal(plan.operations.filter(op => op.kind === 'dedup_exact').length, 0);
  const conflict = plan.operations.find(op => op.kind === 'flag_conflict');
  assert.ok(conflict, JSON.stringify(plan.operations));
  const result = await applyConsolidationOperation(conflict, { projectStore: fx.store });
  assert.equal(result.ok, true, JSON.stringify(result));
  const after = await fx.store.listEntries({ includeInvalid: true });
  const a = after.find(entry => entry.file === 'port-a.md');
  const b = after.find(entry => entry.file === 'port-b.md');
  assert.equal(a.meta.status, 'active');
  assert.equal(b.meta.status, 'active');
  assert.equal(a.meta.conflict, 'true');
  assert.equal(a.meta.conflict_with.includes('port-b'), true);
  assert.equal(b.meta.conflict_with.includes('port-a'), true);
  assert.equal(after.some(entry => entry.meta.merged_from), false);
});

test('consolidation: one decision does not become a rule', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'decision-one.md', title: '分组决策', description: '调价按物料分组', tags: ['pricing'], body: '决定采用按物料分组。' },
  ]);
  const entries = await fx.store.listEntries({ includeInvalid: true });
  const plan = planConsolidation({ entriesByScope: { project: entries } });
  assert.equal(plan.operations.filter(op => op.kind === 'abstract').length, 0);

  await putMemory(fx.store, 'decision-two.md', {
    name: 'decision-two', title: '分组决策二', description: '调价按单价分组', type: 'semantic', tags: ['pricing'],
  }, '决定采用按单价分组。');
  const more = await fx.store.listEntries({ includeInvalid: true });
  const next = planConsolidation({ entriesByScope: { project: more } });
  const abstracts = next.operations.filter(op => op.kind === 'abstract');
  assert.equal(abstracts.length, 1, JSON.stringify(next.operations.map(op => op.kind)));
  for (const op of abstracts) {
    assert.equal(op.auto, false);
    assert.equal(op.requiresConfirmation, true);
    assert.equal(op.create.meta.inferred, true);
    assert.equal(op.create.meta.inference_depth, 1);
    assert.ok(Array.isArray(op.create.meta.inferred_from) && op.create.meta.inferred_from.length > 0);
    assert.ok(op.create.meta.basis);
  }
  const decision = abstracts[0];
  assert.equal(decision.create.meta.title, '同类决策：pricing');
  assert.ok(decision.create.meta.inferred_from.includes('decision-two'));
});

test('consolidation: similar entries produce a union proposal, not an automatic merge', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'similar-a.md', title: '调价脚本说明', description: '运行调价脚本的步骤', tags: ['price-adjustment', 'workbook'], body: '脚本是 /data/work/price.mjs。\n命令 `pnpm run price`。\n端口 8080。' },
    { file: 'similar-b.md', title: '调价脚本运行说明', description: '运行调价脚本前检查版本', tags: ['price-adjustment', 'workbook'], body: '脚本在 /data/work/price.mjs。\n命令 `pnpm run price`。\n版本 1.2.3。\n项目叫极光系统。' },
  ]);
  const entries = await fx.store.listEntries({ includeInvalid: true });
  const plan = planConsolidation({ entriesByScope: { project: entries } });
  assert.equal(plan.operations.filter(op => op.kind === 'dedup_exact').length, 0);
  const merge = plan.operations.find(op => op.kind === 'merge_similar');
  assert.ok(merge, JSON.stringify(plan.operations));
  assert.equal(merge.auto, false);
  const result = await applyConsolidationOperation(merge, { projectStore: fx.store });
  assert.equal(result.ok, true, JSON.stringify(result));
  const after = await fx.store.listEntries({ includeInvalid: true });
  const created = after.find(entry => entry.meta.status === 'active' && entry.meta.merged_from);
  assert.ok(created);
  assert.deepEqual(created.meta.merged_from, ['similar-a', 'similar-b']);
  assertSubset(infoSets(entries).numbers, infoSets([created]).numbers, 'numbers');
  assertSubset(infoSets(entries).paths, infoSets([created]).paths, 'paths');
  assertSubset(infoSets(entries).commands, infoSets([created]).commands, 'commands');
  assert.equal((await fx.store.readFile('similar-a.md')).meta.status, 'invalid');
  assert.equal((await fx.store.readFile('similar-b.md')).meta.status, 'invalid');
});

test('consolidation: links to archived sources are rewritten and oversized merges are skipped', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'alpha.md', title: '插件甲', description: '安装位置', tags: ['plugin', 'setup'], body: '路径 /data/work/alpha.mjs。\n相关：[[beta]]。\n端口 9090，详见 [[beta]]。\n命名规范：见 [[beta]]。' },
    { file: 'beta.md', title: '插件乙', description: '安装方式', tags: ['plugin', 'setup'], body: '路径 /data/work/beta.mjs。\n命令 `pnpm add beta`。' },
    { file: 'gamma.md', title: '插件丙', description: '验证方式', tags: ['plugin'], body: '详见 [[alpha]]。\n端口 8080。' },
  ]);
  const entries = await fx.store.listEntries({ includeInvalid: true });

  const tight = planConsolidation({ entriesByScope: { project: entries }, limits: { bodyChars: 30 } });
  assert.equal(tight.operations.filter(op => op.kind === 'merge_similar').length, 0);

  const plan = planConsolidation({ entriesByScope: { project: entries }, limits: { bodyChars: 2000 } });
  const merge = plan.operations.find(op => op.kind === 'merge_similar');
  assert.ok(merge, JSON.stringify(plan.operations));
  const archived = new Set(merge.targets.map(target => target.name));
  const result = await applyConsolidationOperation(merge, { projectStore: fx.store });
  assert.equal(result.ok, true, JSON.stringify(result));
  const created = (await fx.store.listEntries({ includeInvalid: true }))
    .find(entry => entry.file === merge.create.file);
  assert.ok(created);
  assert.ok(created.body.length <= 2000);
  assert.equal(parseLinks(created.body).some(link => archived.has(link.target)), false);
  assert.equal(parseLinks(created.body).some(link => link.target === created.meta.name), false);
  assert.equal(created.body.includes('相关：'), false);
  assert.equal(created.body.includes('命名规范'), false);
  assert.ok(created.body.includes('端口 9090。'));
  const linkMap = new Map(merge.targets.map(target => [target.name, created.meta.name]));
  const rewrites = await rewriteArchivedLinks({ projectStore: fx.store }, linkMap, { bodyChars: 2000 });
  assert.deepEqual(rewrites.errors, []);
  const gamma = await fx.store.readFile('gamma.md');
  assert.ok(parseLinks(gamma.body).some(link => link.target === created.meta.name));
  assert.equal(parseLinks(gamma.body).some(link => link.target === 'alpha'), false);
  const auditResult = auditMemory({
    roots: [{
      scope: 'project',
      entries: await fx.store.listEntries({ includeInvalid: true }),
      indexText: await fx.store.readIndex(),
    }],
  });
  assert.equal(auditResult.issues.some(issue => issue.code === 'LINK_TO_INVALID'), false);
  assert.equal(auditResult.issues.some(issue => issue.code === 'BODY_TOO_LONG'), false);
});

test('consolidation: rewriteArchivedLinks resolves chains and leaves unrelated bodies alone', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'ref.md', title: '引用', description: '引用链', tags: ['ref'], body: '见 [[a]] 与 [[b]]。' },
    { file: 'plain.md', title: '普通', description: '普通正文', tags: ['ref'], body: '相关：[[plain]]。\n端口 8080。' },
  ]);
  const chain = new Map([['a', 'b'], ['b', 'c']]);
  const result = await rewriteArchivedLinks({ projectStore: fx.store }, chain, { bodyChars: 2000 });
  assert.deepEqual(result.errors, []);
  const ref = await fx.store.readFile('ref.md');
  assert.ok(ref.body.includes('[[c]]'));
  assert.equal(ref.body.includes('[[a]]'), false);
  assert.equal(ref.body.includes('[[b]]'), false);
  // A pre-existing self-link unrelated to the rewrite is not touched.
  const plain = await fx.store.readFile('plain.md');
  assert.ok(plain.body.includes('[[plain]]'));
  assert.ok(plain.body.includes('端口 8080。'));
  // A cyclic map resolves to nothing and leaves the body as it was.
  const before = ref.body;
  const cycle = await rewriteArchivedLinks(
    { projectStore: fx.store },
    new Map([['c', 'a'], ['a', 'c']]),
    { bodyChars: 2000 },
  );
  assert.deepEqual(cycle.rewritten, []);
  assert.equal((await fx.store.readFile('ref.md')).body, before);
});

test('consolidation: a self-link-only description falls back to the title', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'title-a.md', title: '同名主题', description: '详见 [[title-b]]', tags: ['same'], body: '正文一。' },
    { file: 'title-b.md', title: '同名主题', description: '详见 [[title-b]]', tags: ['same'], body: '正文二。' },
  ]);
  const entries = await fx.store.listEntries({ includeInvalid: true });
  const plan = planConsolidation({ entriesByScope: { project: entries }, limits: { bodyChars: 2000 } });
  const op = plan.operations.find(candidate => candidate.kind === 'dedup_exact' && candidate.create);
  assert.ok(op, JSON.stringify(plan.operations));
  assert.equal(op.create.meta.description, '同名主题');
  assert.equal(parseLinks(op.create.meta.description).length, 0);
  assert.equal(parseLinks(op.create.body).some(link => link.target === op.create.meta.name), false);
});

test('consolidation: a concurrent edit makes the proposal skip without overwriting', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'race-a.md', title: '同一事实', description: '同一描述', tags: ['race'], body: '端口 8080。' },
    { file: 'race-b.md', title: '同一事实', description: '同一描述', tags: ['race'], body: '端口 8080。\n路径 /data/race.mjs。' },
  ]);
  const entries = await fx.store.listEntries({ includeInvalid: true });
  const plan = planConsolidation({ entriesByScope: { project: entries } });
  const op = plan.operations.find(candidate => candidate.kind === 'dedup_exact');
  assert.ok(op);
  const current = await fx.store.readFile('race-a.md');
  await fx.store.updateFile('race-a.md', { body: '端口 8080。\n新增内容不能被覆盖。', expectedRevision: current.revision });
  const result = await applyConsolidationOperation(op, { projectStore: fx.store });
  assert.equal(result.ok, false);
  assert.equal(result.skipped.reason, 'stale');
  const after = await fx.store.listEntries({ includeInvalid: true });
  assert.equal(after.some(entry => entry.file === op.create.file), false);
  assert.equal((await fx.store.readFile('race-a.md')).meta.status, 'active');
  assert.ok((await fx.store.readFile('race-a.md')).body.includes('新增内容不能被覆盖'));
});

test('consolidation: inferred evidence changes trigger a re-evaluation proposal', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'decision-a.md', title: '分组决策一', description: '调价按物料分组', tags: ['pricing'], body: '决定采用按物料分组。' },
    { file: 'decision-b.md', title: '分组决策二', description: '调价按单价分组', tags: ['pricing'], body: '决定采用按单价分组。' },
  ]);
  const entries = await fx.store.listEntries({ includeInvalid: true });
  const plan = planConsolidation({ entriesByScope: { project: entries } });
  const abstract = plan.operations.find(op => op.kind === 'abstract');
  assert.ok(abstract, JSON.stringify(plan.operations));
  assert.equal((await applyConsolidationOperation(abstract, { projectStore: fx.store })).ok, true);
  const after = await fx.store.listEntries({ includeInvalid: true });
  const inferred = after.find(entry => entry.meta.inferred === 'true' || entry.meta.inferred === true);
  assert.ok(inferred);
  const evidenceName = abstract.targets[0].file.replace(/\.md$/, '');
  const evidence = await fx.store.readFile(`${evidenceName}.md`);
  await fx.store.updateFile(`${evidenceName}.md`, {
    body: `${evidence.body}\n决定采用组合分组。`,
    expectedRevision: evidence.revision,
  });
  const changed = await fx.store.listEntries({ includeInvalid: true });
  const recheck = planConsolidation({ entriesByScope: { project: changed } })
    .operations.find(op => op.kind === 'recheck_inferred');
  assert.ok(recheck, 'changed evidence must be rechecked');
  assert.equal((await applyConsolidationOperation(recheck, { projectStore: fx.store })).ok, true);
  const finalEntry = await fx.store.readFile(inferred.file);
  assert.equal(finalEntry.meta.stale, 'true');
  assert.equal(finalEntry.meta.confirmed, 'false');
});

test('consolidation: conflict and stale marking are idempotent and originals stay recoverable', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'stale-a.md', title: '旧配置', description: '旧端口', tags: ['config'], body: '已废弃。\n端口 8080。' },
  ]);
  const entries = await fx.store.listEntries({ includeInvalid: true });
  const plan = planConsolidation({ entriesByScope: { project: entries } });
  const flag = plan.operations.find(op => op.kind === 'flag_stale');
  assert.ok(flag);
  assert.equal((await applyConsolidationOperation(flag, { projectStore: fx.store })).ok, true);
  const after = await fx.store.listEntries({ includeInvalid: true });
  const entry = after.find(candidate => candidate.file === 'stale-a.md');
  assert.equal(entry.meta.stale, 'true');
  const second = planConsolidation({ entriesByScope: { project: after } });
  assert.equal(second.operations.filter(op => op.kind === 'flag_stale').length, 0);
  await fx.store.setStatus('stale-a.md', 'active', entry.revision);
  const restored = await fx.store.readFile('stale-a.md');
  assert.equal(restored.meta.status, 'active');
  assert.equal(restored.meta.stale, 'true');
});

test('consolidation: prompt view loses duplicate index lines but keeps recall', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'recall-a.md', title: '调价分组口径', description: '同名物料同价', tags: ['price-adjustment'], body: '分组键是名称、型号规格、单位。\n独特词甲。' },
    { file: 'recall-b.md', title: '调价分组口径', description: '同名物料同价', tags: ['price-adjustment'], body: '分组键是名称、型号规格、单位。\n独特词乙。' },
  ]);
  const beforeEntries = await fx.store.listEntries({ includeInvalid: true });
  const before = formatAgentPromptView({ user: {}, project: { alwaysOnRules: [], entries: beforeEntries }, includeRules: false });
  const plan = planConsolidation({ entriesByScope: { project: beforeEntries } });
  const op = plan.operations.find(candidate => candidate.kind === 'dedup_exact');
  assert.equal((await applyConsolidationOperation(op, { projectStore: fx.store })).ok, true);
  const afterEntries = await fx.store.listEntries();
  const after = formatAgentPromptView({ user: {}, project: { alwaysOnRules: [], entries: afterEntries }, includeRules: false });
  assert.ok(after.length < before.length, 'duplicate index lines must disappear');
  assert.ok(after.includes('调价分组口径') || after.includes('consolidated-'));
  const created = afterEntries.find(entry => entry.meta.merged_from);
  assert.ok(created);
  assert.ok(created.body.includes('独特词甲'));
  assert.ok(created.body.includes('独特词乙'));
});


test('consolidation: conflict components flag every member in one atomic operation', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'port-x.md', title: '服务端口', description: '本地服务监听端口', tags: ['config'], body: '端口是 8080。' },
    { file: 'port-y.md', title: '服务端口', description: '本地服务监听端口', tags: ['config'], body: '端口是 9090。' },
    { file: 'port-z.md', title: '服务端口', description: '本地服务监听端口', tags: ['config'], body: '端口是 7070。' },
  ]);
  const entries = await fx.store.listEntries({ includeInvalid: true });
  const plan = planConsolidation({ entriesByScope: { project: entries } });
  const conflicts = plan.operations.filter(op => op.kind === 'flag_conflict');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].targets.length, 3);
  assert.equal(plan.operations.filter(op => op.kind === 'dedup_exact').length, 0);
  assert.equal((await applyConsolidationOperation(conflicts[0], { projectStore: fx.store })).ok, true);
  const after = await fx.store.listEntries({ includeInvalid: true });
  for (const entry of after) {
    assert.equal(entry.meta.conflict, 'true');
    assert.ok(entry.meta.conflict_with.length >= 2);
  }
  const second = planConsolidation({ entriesByScope: { project: after } });
  assert.equal(second.operations.filter(op => op.kind === 'flag_conflict').length, 0);
});


test('consolidation: automatic flags skip procedural memories and ambiguous stale wording', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'rule-port-a.md', title: '规则端口', description: '规则使用端口', type: 'procedural', tags: ['rules'], body: '规则要求端口是 8080。' },
    { file: 'rule-port-b.md', title: '规则端口', description: '规则使用端口', type: 'procedural', tags: ['rules'], body: '规则要求端口是 9090。' },
    { file: 'rule-stale.md', title: '旧规则', description: '旧规则说明', type: 'procedural', tags: ['rules'], body: '已废弃。\n规则要求端口是 8080。' },
    { file: 'fact-stop.md', title: '旧脚本', description: '旧脚本状态', type: 'semantic', tags: ['scripts'], body: '旧脚本停止使用。\n路径 /data/old.mjs。' },
  ]);
  const entries = await fx.store.listEntries({ includeInvalid: true });
  const plan = planConsolidation({ entriesByScope: { project: entries } });
  assert.equal(plan.operations.filter(op => op.kind === 'flag_conflict').length, 0);
  assert.equal(plan.operations.filter(op => op.kind === 'flag_stale').length, 0);
  assert.equal(plan.operations.filter(op => op.kind === 'dedup_exact').length, 0);
  for (const op of plan.operations) {
    for (const target of op.targets) {
      assert.notEqual(target.file.startsWith('rule-'), true, 'procedural memories are not auto targets');
    }
  }
});

test('consolidation: excludeKeys keeps the just-written entry out of one pass', async t => {
  const fx = await consolidationFixture(t, [
    { file: 'just-a.md', title: '同一事实', description: '同一描述', tags: ['race'], body: '端口 8080。' },
    { file: 'just-b.md', title: '同一事实', description: '同一描述', tags: ['race'], body: '端口 8080。\n路径 /data/just.mjs。' },
  ]);
  const entries = await fx.store.listEntries({ includeInvalid: true });
  const plan = planConsolidation({ entriesByScope: { project: entries }, excludeKeys: ['project:just-a'] });
  assert.equal(plan.operations.filter(op => op.kind === 'dedup_exact').length, 0);
  assert.equal(plan.operations.some(op => op.targets.some(target => target.file === 'just-a.md')), false);
});
