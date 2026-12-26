import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readText(relative) {
  return readFileSync(path.join(ROOT, relative), 'utf8');
}

function readJson(relative) {
  return JSON.parse(readText(relative));
}

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

function parseConfigSection(text) {
  const lines = text.split(/\r?\n/);
  const out = {};
  let inConfig = false;
  let configIndent = 0;
  for (const line of lines) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (!inConfig) {
      if (/^\s*config:\s*$/.test(line)) {
        inConfig = true;
        configIndent = indent;
      }
      continue;
    }
    if (indent <= configIndent) break;
    const match = line.match(/^\s*([A-Za-z0-9_]+):\s*(.*)$/);
    if (match) out[match[1]] = parseScalar(match[2].trim());
  }
  return out;
}

function parseScalar(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^'.*'$/.test(raw) || /^".*"$/.test(raw)) return raw.slice(1, -1);
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

const EXPECTED_CONFIG = {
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
};

const ROUTES = [
  '/memory/status',
  '/memory/files',
  '/memory/file',
  '/memory/file/update',
  '/memory/file/line-delete',
  '/memory/file/discard',
  '/memory/file/restore',
  '/memory/file/delete',
  '/memory/trash',
  '/memory/trash/restore',
  '/memory/trash/empty',
  '/memory/graph',
  '/memory/audit',
  '/memory/maintenance/model',
  '/memory/models',
  '/memory/maintenance/plan',
  '/memory/maintenance/apply',
  '/memory/consolidate/plan',
  '/memory/consolidate/apply',
  '/memory/consolidate/confirm',
];

test('package.json declares the expected manifest', () => {
  const pkg = readJson('package.json');
  assert.equal(pkg.name, '@dyxang/dsh-memory-v2');
  assert.equal(pkg.version, '1.0.1');
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines?.dsh, '^0.3.0-rc.4');
  assert.equal(pkg.dependencies, undefined, 'zero runtime dependencies');
  assert.equal(pkg.devDependencies, undefined, 'zero dev dependencies');
  assert.equal(pkg.peerDependencies, undefined, 'zero peer dependencies');
  assert.deepEqual(pkg.exports, {
    '.': './index.js',
    './client': './client.js',
    './locale/*.json': './locale/*.json',
    './icon': './icon.svg',
    './package.json': './package.json',
  });
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh?.client?.platform, 'web');
  assert.ok(Array.isArray(pkg.dsh?.client?.inject));
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'));
  assert.ok(Array.isArray(pkg.files));
  for (const entry of ['index.js', 'client.js', 'cordis.patch.yml', 'src', 'host', 'locale', 'icon.svg', 'README.md', 'README.zh.md', 'docs']) {
    assert.ok(pkg.files.includes(entry), `files must list ${entry}`);
  }
  for (const entry of pkg.files) {
    if (entry.includes('*')) continue;
    assert.ok(existsSync(path.join(ROOT, entry)), `files entry ${entry} must exist`);
  }
  assert.ok(existsSync(path.join(ROOT, 'index.js')));
  assert.ok(existsSync(path.join(ROOT, 'client.js')));
  assert.ok(existsSync(path.join(ROOT, 'icon.svg')));
  assert.ok(existsSync(path.join(ROOT, 'locale', 'en.json')));
  assert.ok(existsSync(path.join(ROOT, 'locale', 'zh.json')));
});

test('cordis.patch.yml inserts the dsh-memory row with every default config key', () => {
  const text = readText('cordis.patch.yml');
  assert.match(text, /^-\s+insert:\s*$/m);
  assert.match(text, /^\s+-\s+id:\s*dsh-memory\s*$/m);
  assert.match(text, /^\s+name:\s*'@dyxang\/dsh-memory-v2'\s*$/m);
  const config = parseConfigSection(text);
  assert.deepEqual(Object.keys(config).sort(), Object.keys(EXPECTED_CONFIG).sort());
  assert.deepEqual(config, EXPECTED_CONFIG);
});

test('locale files carry meta title and description', () => {
  const en = readJson('locale/en.json');
  const zh = readJson('locale/zh.json');
  for (const [locale, data] of [['en', en], ['zh', zh]]) {
    assert.equal(typeof data.meta?.title, 'string', `${locale} meta.title`);
    assert.equal(typeof data.meta?.description, 'string', `${locale} meta.description`);
    assert.ok(data.meta.title.trim().length > 0, `${locale} meta.title is non-empty`);
    assert.ok(data.meta.description.trim().length > 40, `${locale} meta.description explains the plugin`);
  }
  assert.match(en.meta.description, /Settings → Memory/);
  assert.match(en.meta.description, /@dyxang\/dsh-memory/);
  assert.match(en.meta.description.toLowerCase(), /manual/);
  assert.match(zh.meta.description, /设置 → 记忆/);
  assert.match(zh.meta.description, /@dyxang\/dsh-memory/);
  assert.match(zh.meta.description, /手动/);
});

test('icon.svg is a self-contained 36x36 SVG without script, text, or foreignObject', () => {
  const svg = readText('icon.svg');
  assert.match(svg, /<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /\bwidth="36"/);
  assert.match(svg, /\bheight="36"/);
  assert.match(svg, /\bviewBox="0 0 36 36"/);
  assert.ok(svg.includes('</svg>'));
  for (const forbidden of ['<script', '<text', '<foreignObject', '<style', '<image', '<iframe', '<use', 'onload=', 'onclick=']) {
    assert.ok(!svg.toLowerCase().includes(forbidden.toLowerCase()), `icon must not contain ${forbidden}`);
  }
  assert.ok(!/\son[a-z]+\s*=/i.test(svg), 'icon must not contain event handlers');
  assert.ok(!/\b(?:xlink:)?href\s*=/i.test(svg), 'icon must not reference external resources');
  const urls = svg.match(/https?:\/\/[^\s"']+/g) ?? [];
  assert.deepEqual(urls, ['http://www.w3.org/2000/svg'], 'only the SVG namespace URL may appear');
  assert.ok(!svg.includes('url('), 'icon must not use CSS url() references');
  assert.ok(Buffer.byteLength(svg, 'utf8') <= 256 * 1024, 'icon stays under the size limit');
});

test('client.js registers the module, dictionaries, settings section, icon, and all routes', () => {
  const source = readText('client.js');
  assert.ok(source.includes('window.__ModuleLoader__.load({'));
  assert.ok(source.includes("id: '@dyxang/dsh-memory-v2'"));
  assert.ok(source.includes('factory(require)'));
  assert.ok(source.includes("require('react')"));
  assert.ok(source.includes('React.createElement'));
  assert.ok(!source.includes("require('@deepseek-ai"));
  assert.ok(!/from\s+['"]@deepseek-ai/.test(source), 'client must not import Harness Client packages');
  assert.ok(source.includes("inject: ['slots', 'locale']"));
  assert.ok(source.includes("name: 'settings.section'"));
  assert.ok(source.includes("id: 'memory'"));
  assert.ok(source.includes('order: 11'));
  assert.ok(source.includes("name: 'settings.section.icon'"));
  assert.ok(source.includes("label: () => translate('entry.label')"));
  assert.ok(source.includes('expectedRevision'));
  assert.ok(source.includes('bodyLines'));
  assert.ok(source.includes('--dsw-alias-'));
  assert.ok(!/#[0-9a-fA-F]{6}\b/.test(source), 'client must not hardcode hex colours');
  assert.ok(source.includes('function MaintenanceModelCard('), 'maintenance model picker must exist');
  assert.ok(source.includes('function routeLabel('), 'route label helper must exist');
  assert.ok(source.includes('h(MaintenanceModelCard, { key: \'model-card\', tr })'), 'maintenance tab must mount the model picker');
  assert.ok(source.includes('function computeGraphPositions('), 'documents deterministic graph layout');
  assert.ok(source.includes('const GRAPH_CELL ='), 'graph layout must use a spatial grid');
  assert.ok(!source.includes('if (view.k < 0.68 && !focusSet)'), 'low-zoom labels must not disappear');
  assert.ok(!source.includes('function onWheel('), 'only the native wheel listener remains');
  assert.ok(!source.includes('target.revision'), 'the UI must not render internal revisions');
  for (const route of ROUTES) {
    assert.ok(source.includes(`'${route}`), `client must call ${route}`);
  }
  const check = spawnSync(process.execPath, ['--check', path.join(ROOT, 'client.js')], { encoding: 'utf8' });
  assert.equal(check.status, 0, `node --check client.js failed: ${check.stderr}`);
});

test('client factory loads with a stub React and registers the expected slots and dictionaries', () => {
  const source = readText('client.js');
  const registrations = [];
  const localeRegistrations = [];
  let loaded;
  const fakeReact = {
    createElement: (...args) => ({ args }),
    Component: class {
      constructor(props) {
        this.props = props;
      }
    },
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(definition) {
          loaded = definition;
        },
      },
    },
    console,
    URL,
    document: undefined,
    fetch: () => Promise.reject(new Error('network disabled in test')),
  };
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });
  assert.ok(loaded, 'ModuleLoader.load must be called');
  assert.equal(loaded.id, '@dyxang/dsh-memory-v2');
  assert.equal(typeof loaded.factory, 'function');
  const module = loaded.factory((name) => {
    assert.equal(name, 'react');
    return fakeReact;
  });
  assert.deepEqual(Array.from(module.inject), ['slots', 'locale']);
  const ctx = {
    effect: (fn) => fn(),
    locale: {
      bind: () => (key) => key,
      register: (ns, dictionaries) => {
        localeRegistrations.push({ ns, dictionaries });
        return () => {};
      },
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (options, component) => {
        registrations.push({ options, component });
        return () => {};
      },
    },
  };
  module.apply(ctx);
  assert.equal(localeRegistrations.length, 1);
  assert.equal(localeRegistrations[0].ns, 'dsh-memory');
  const dictionaries = localeRegistrations[0].dictionaries;
  assert.ok(dictionaries.en && dictionaries.zh);
  assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries.zh).sort(), 'en and zh dictionaries share one key set');
  assert.equal(typeof dictionaries.en['scope.all'], 'string', 'en dictionary labels audit scope all');
  assert.equal(typeof dictionaries.zh['scope.all'], 'string', 'zh dictionary labels audit scope all');
  assert.ok(dictionaries.en['scope.all'].trim().length > 0);
  assert.ok(dictionaries.zh['scope.all'].trim().length > 0);
  assert.ok(dictionaries.en['entry.label']);
  assert.ok(dictionaries.zh['entry.label']);
  assert.ok(dictionaries.en['list.usage.mergedIndex']);
  assert.ok(dictionaries.zh['list.usage.mergedIndex']);
  assert.ok(dictionaries.en['maint.model.deploymentError']);
  assert.ok(dictionaries.zh['maint.model.deploymentError']);
  assert.ok(dictionaries.en['maint.model.deploymentError'].includes('{error}'));
  assert.ok(dictionaries.zh['maint.model.deploymentError'].includes('{error}'));
  assert.ok(dictionaries.en['maint.model.source.preference-default']);
  assert.ok(dictionaries.zh['maint.model.source.preference-default']);
  assert.ok(dictionaries.en['list.usage.index'].startsWith('Root index'));
  assert.ok(dictionaries.zh['list.usage.index'].startsWith('当前根索引'));
  const section = registrations.find((item) => item.options.name === 'settings.section');
  assert.ok(section, 'settings.section registration');
  assert.equal(section.options.id, 'memory');
  assert.equal(section.options.order, 11);
  assert.equal(section.options.locale, 'dsh-memory');
  assert.equal(typeof section.options.label, 'function');
  const icon = registrations.find((item) => item.options.name === 'settings.section.icon');
  assert.ok(icon, 'settings.section.icon registration');
  assert.equal(icon.options.id, 'memory');
  assert.equal(typeof icon.component, 'function');
  const usedKeys = new Set();
  const keyPattern = /\b(?:t|tr|translate)\('([a-zA-Z0-9_.]+)'/g;
  let match;
  while ((match = keyPattern.exec(source)) !== null) {
    if (match[1].endsWith('.')) continue;
    usedKeys.add(match[1]);
  }
  for (const key of usedKeys) {
    assert.ok(key in dictionaries.en, `en dictionary has ${key}`);
    assert.ok(key in dictionaries.zh, `zh dictionary has ${key}`);
  }
});

test('README files cover usage, data format pointer, and limitations', () => {
  const en = readText('README.md');
  const zh = readText('README.zh.md');
  for (const text of [en, zh]) {
    assert.ok(text.includes('@dyxang/dsh-memory'));
    assert.ok(text.includes('docs/memory-format.md'));
  }
  assert.ok(en.includes('Settings → Memory'));
  assert.ok(zh.includes('设置 → 记忆'));
  assert.match(en, /discard/i);
  assert.match(zh, /丢弃/);
  for (const key of Object.keys(EXPECTED_CONFIG)) {
    assert.ok(en.includes(key), `README.md documents ${key}`);
    assert.ok(zh.includes(key), `README.zh.md documents ${key}`);
  }
  assert.ok(listFiles(path.join(ROOT, 'docs')).some((file) => file.endsWith('memory-format.md')));
});

test('README documents injection semantics for injectRules, injectIndex, Memory, and MemoryIndex', () => {
  const en = readText('README.md');
  const zh = readText('README.zh.md');
  assert.match(en, /\| `injectRules` \| `true` \| [^\n]*always-on rule layer/);
  assert.match(en, /\| `injectIndex` \| `true` \| [^\n]*on-demand index layer/);
  assert.ok(en.includes('the `Memory` instruction section is always injected'));
  assert.ok(en.includes('`MemoryIndex` is registered as a required runtime context'));
  assert.match(zh, /\| `injectRules` \| `true` \| [^\n]*常驻规则层/);
  assert.match(zh, /\| `injectIndex` \| `true` \| [^\n]*按需索引层/);
  assert.ok(zh.includes('始终向系统提示注入 `Memory` 说明段'));
  assert.ok(zh.includes('`MemoryIndex` 以必需 runtime context（`required: true`）注册'));
});

test('client fixes cover trash reload, low-risk default selection, and merged index usage', () => {
  const source = readText('client.js');

  // 1. Trash: emptyTrash re-fetches /memory/trash instead of rendering the raw response,
  //    and only batch objects are rendered (never raw batch-name strings).
  const emptyStart = source.indexOf('const emptyTrash = async');
  const emptyEnd = source.indexOf('if (loading && trash === null)', emptyStart);
  assert.ok(emptyStart >= 0 && emptyEnd > emptyStart, 'emptyTrash function must exist');
  const emptyBody = source.slice(emptyStart, emptyEnd);
  assert.ok(emptyBody.includes('await load()'), 'emptyTrash reloads the trash list');
  assert.ok(!emptyBody.includes('setTrash('), 'emptyTrash must not render the raw response');
  assert.match(source, /function batchEntries\(payload\)[\s\S]*?typeof entry === 'object'[\s\S]*?typeof entry\.batch === 'string'/);

  // 2. Maintenance: only update/retag/link are ticked by default; apply is disabled with no
  //    selection and always sends an explicit proposalIds array.
  const kindsMatch = source.match(/const DEFAULT_SELECTED_KINDS = (\[[^\]]*\]);/);
  assert.ok(kindsMatch, 'DEFAULT_SELECTED_KINDS must exist');
  const defaultKinds = JSON.parse(kindsMatch[1].replace(/'/g, '"'));
  assert.deepEqual(defaultKinds, ['update', 'retag', 'link']);
  for (const destructive of ['discard', 'delete', 'merge', 'move-scope']) {
    assert.ok(!defaultKinds.includes(destructive), `${destructive} must not be selected by default`);
  }
  assert.match(source, /function defaultSelection\(proposals\)[\s\S]*?DEFAULT_SELECTED_KINDS\.includes\(proposal\.kind\)/);
  assert.ok(source.includes('const next = defaultSelection(proposals);'));
  assert.ok(source.includes('disabled: applying || selectedCount === 0'));
  assert.ok(source.includes('proposalIds: ids,'));
  assert.ok(source.includes("tr('maint.plan.noneSelected')"));

  // 3. Usage: show usage.mergedIndex when present and keep the current-root index with a clear label.
  assert.ok(source.includes('usage.mergedIndex'));
  assert.ok(source.includes("'list.usage.mergedIndex'"));
  assert.ok(source.includes("'list.usage.index': 'Root index:"));
  assert.ok(source.includes("'list.usage.index': '当前根索引："));
});

test('maintenance model card handles partial discovery failure and resets dependent choices', () => {
  const source = readText('client.js');
  assert.ok(source.includes('Promise.allSettled([getJson(API.maintenanceModel), getJson(API.models)])'));
  const providerStart = source.indexOf('const changeProvider =');
  const modelStart = source.indexOf('const changeModel =', providerStart);
  const canSaveStart = source.indexOf('const canSave =', modelStart);
  assert.ok(providerStart >= 0 && modelStart > providerStart && canSaveStart > modelStart);
  const providerBody = source.slice(providerStart, modelStart);
  assert.ok(providerBody.includes("setModel('')"));
  assert.ok(providerBody.includes("setEffort('')"));
  const modelBody = source.slice(modelStart, canSaveStart);
  assert.ok(modelBody.includes("setEffort('')"));
  assert.ok(source.includes('function routeLabel('));
});

test('maintenance proposal UI reports reviewed scope, model route, and empty-result reasons', () => {
  const source = readText('client.js');
  assert.ok(source.includes('reviewed: payload.reviewed ?? null'));
  assert.ok(source.includes('model: payload.model ?? null'));
  assert.ok(source.includes('emptyReason: payload.emptyReason ?? null'));
  assert.ok(source.includes("tr('maint.plan.reviewed'"));
  assert.ok(source.includes("'maint.plan.modelUsed'"));
  assert.ok(source.includes("'maint.plan.modelRetried'"));
  assert.ok(source.includes('planModelRetried ?'));
  assert.ok(source.includes("'maint.plan.empty.noMemories'"));
  assert.ok(source.includes("'maint.plan.empty.modelError'"));
  assert.ok(source.includes("'maint.plan.empty.modelEmpty'"));
});
