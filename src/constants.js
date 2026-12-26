// Shared constants, config defaults and budget helpers for dsh-memory core.

export const MEMORY_INDEX_NAME = 'MEMORY.md';
export const ALWAYS_ON_FILE = 'always-on.md';

const MEMORY_INDEX_NAME_LOWER = MEMORY_INDEX_NAME.toLowerCase();

// The index name is reserved on case-insensitive filesystems too.
export function isMemoryIndexName(file) {
  return typeof file === 'string' && file.toLowerCase() === MEMORY_INDEX_NAME_LOWER;
}

export const TYPES = ['semantic', 'episodic', 'procedural'];
export const SCOPES = ['user', 'project'];
export const LAYERS = ['always-on', 'on-file'];
export const STATUSES = ['active', 'invalid'];

export const CONFIG_DEFAULTS = {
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

export const DEFAULT_LIMITS = {
  alwaysOn: {
    user: { lines: CONFIG_DEFAULTS.alwaysOnUserLines, chars: CONFIG_DEFAULTS.alwaysOnUserChars },
    project: { lines: CONFIG_DEFAULTS.alwaysOnProjectLines, chars: CONFIG_DEFAULTS.alwaysOnProjectChars },
  },
  index: { lines: CONFIG_DEFAULTS.indexLines, chars: CONFIG_DEFAULTS.indexChars },
  bodyChars: CONFIG_DEFAULTS.bodyChars,
  maxActivePerScope: CONFIG_DEFAULTS.maxActivePerScope,
};

export const MEMORY_SECTION_ORDER = 450;
export const MEMORY_INDEX_ORDER = 460;

const NUMERIC_CONFIG_KEYS = [
  'alwaysOnUserLines',
  'alwaysOnUserChars',
  'alwaysOnProjectLines',
  'alwaysOnProjectChars',
  'indexLines',
  'indexChars',
  'bodyChars',
  'maxActivePerScope',
];

const BOOLEAN_CONFIG_KEYS = ['enabled', 'injectRules', 'injectIndex', 'allowMemoryWrites'];

const FALSE_STRINGS = new Set(['false', '0', 'no', 'off', '']);

// Merge raw plugin config over CONFIG_DEFAULTS and coerce primitive fields.
// Keeps index.js free of any schema dependency.
export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { ...CONFIG_DEFAULTS };
  for (const key of Object.keys(CONFIG_DEFAULTS)) {
    if (input[key] !== undefined && input[key] !== null) out[key] = input[key];
  }
  for (const key of NUMERIC_CONFIG_KEYS) {
    const n = Number(out[key]);
    out[key] = Number.isFinite(n) && n >= 0 ? Math.floor(n) : CONFIG_DEFAULTS[key];
  }
  for (const key of BOOLEAN_CONFIG_KEYS) {
    const v = out[key];
    if (typeof v === 'string') out[key] = !FALSE_STRINGS.has(v.trim().toLowerCase());
    else out[key] = Boolean(v);
  }
  out.storageRoot = typeof out.storageRoot === 'string' ? out.storageRoot.trim() : '';
  out.maintenanceProvider = typeof out.maintenanceProvider === 'string' ? out.maintenanceProvider.trim() : '';
  out.maintenanceModel = typeof out.maintenanceModel === 'string' ? out.maintenanceModel.trim() : '';
  out.maintenanceReasoningEffort = typeof out.maintenanceReasoningEffort === 'string' ? out.maintenanceReasoningEffort.trim() : '';
  return out;
}

// Convert plugin config into the budget shape used by layers, audit and host.
export function limitsFor(config) {
  const c = normalizeConfig(config);
  return {
    alwaysOn: {
      user: { lines: c.alwaysOnUserLines, chars: c.alwaysOnUserChars },
      project: { lines: c.alwaysOnProjectLines, chars: c.alwaysOnProjectChars },
    },
    index: { lines: c.indexLines, chars: c.indexChars },
    bodyChars: c.bodyChars,
    maxActivePerScope: c.maxActivePerScope,
  };
}
