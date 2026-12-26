// Memory file format: frontmatter parsing/rendering, validation, links and index lines.

import { TYPES, SCOPES, LAYERS, STATUSES, ALWAYS_ON_FILE, isMemoryIndexName } from './constants.js';

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const REQUIRED_FIELDS = ['name', 'title', 'description', 'type', 'scope', 'layer', 'tags', 'status', 'created', 'updated'];
const FIELD_ORDER = [
  'name', 'title', 'description', 'type', 'scope', 'layer', 'tags', 'status', 'created', 'updated',
  'source', 'supersedes',
  // Consolidation provenance and lifecycle markers. Optional; absent on hand-written memories.
  'fact_key', 'merged_from', 'compacted_from', 'superseded_by', 'archived_at', 'archived_reason',
  'inferred', 'inferred_from', 'basis', 'confirmed', 'inference_depth', 'evidence_hash',
  'conflict', 'conflict_with', 'stale',
];

const ARRAY_FIELDS = ['merged_from', 'compacted_from', 'inferred_from', 'conflict_with'];
const BOOLEAN_FIELDS = ['inferred', 'confirmed', 'conflict', 'stale'];
const NUMERIC_FIELDS = ['inference_depth'];

export function isSlug(value) {
  return typeof value === 'string' && SLUG_RE.test(value);
}

export function isTag(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 32 && SLUG_RE.test(value);
}

// Parse booleans as either real booleans or their frontmatter string form.
export function isMetaTrue(value) {
  return value === true || value === 'true' || value === 'yes' || value === '1';
}

export function isIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= daysInMonth(year, month);
}

function daysInMonth(year, month) {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function slugify(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function today() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Normalize body text: CRLF -> LF, drop every blank line and trailing whitespace.
export function normalizeBody(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter(line => line.trim().length > 0)
    .join('\n')
    .replace(/\s+$/, '');
}

function parseQuotedScalar(raw) {
  const quote = raw[0];
  let out = '';
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === '"' && ch === '\\') {
      const next = raw[++i];
      if (next === undefined) return { ok: false, error: 'unterminated escape sequence' };
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === '"') out += '"';
      else if (next === '\\') out += '\\';
      else if (next === '/') out += '/';
      else out += next;
      continue;
    }
    if (ch === quote) {
      if (quote === "'" && raw[i + 1] === "'") {
        out += "'";
        i++;
        continue;
      }
      const rest = raw.slice(i + 1).trim();
      if (rest !== '' && !rest.startsWith('#')) return { ok: false, error: 'unexpected characters after quoted value' };
      return { ok: true, value: out };
    }
    out += ch;
  }
  return { ok: false, error: `unterminated ${quote === '"' ? 'double' : 'single'}-quoted string` };
}

function parseInlineList(raw, errors, context) {
  const inner = raw.slice(1, -1).trim();
  if (inner === '') return [];
  const pieces = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        cur += inner[++i];
      } else if (ch === quote) {
        if (quote === "'" && inner[i + 1] === "'") {
          cur += inner[++i];
        } else {
          quote = null;
        }
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      pieces.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (quote) errors.push(`invalid list value for ${context}: unterminated quoted string`);
  pieces.push(cur);
  const out = [];
  for (const piece of pieces) {
    const trimmed = piece.trim();
    if (trimmed === '') continue;
    const value = parseValue(trimmed, errors, context);
    out.push(typeof value === 'string' ? value : String(value));
  }
  return out;
}

function parseValue(raw, errors, context) {
  const s = raw.trim();
  if (s === '') return '';
  if (s.startsWith('[')) {
    if (!s.endsWith(']')) {
      errors.push(`invalid list value for ${context}: missing closing "]"`);
      return [];
    }
    return parseInlineList(s, errors, context);
  }
  if (s.startsWith('"') || s.startsWith("'")) {
    const parsed = parseQuotedScalar(s);
    if (!parsed.ok) {
      errors.push(`invalid quoted value for ${context}: ${parsed.error}`);
      return '';
    }
    return parsed.value;
  }
  return s;
}

// Parse a memory file. Never throws: structural problems are collected in errors.
export function parseMemoryFile(text) {
  const errors = [];
  const raw = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  const meta = {};
  let hasFrontmatter = false;

  if ((lines[0] ?? '').trim() !== '---') {
    errors.push('missing frontmatter');
    return { hasFrontmatter, meta, body: normalizeBody(raw), errors };
  }

  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) {
    errors.push('unterminated frontmatter');
    return { hasFrontmatter, meta, body: normalizeBody(raw), errors };
  }

  hasFrontmatter = true;
  const body = normalizeBody(lines.slice(end + 1).join('\n'));
  let pendingKey = null;
  let pendingItems = null;

  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    const lineNo = i + 1;

    const listMatch = line.match(/^\s*-\s*(.*)$/);
    if (listMatch) {
      if (!pendingKey) {
        errors.push(`line ${lineNo}: list item without a preceding key`);
        continue;
      }
      if (!Array.isArray(meta[pendingKey])) meta[pendingKey] = pendingItems;
      const itemRaw = listMatch[1].trim();
      const value = itemRaw === '' ? '' : parseValue(itemRaw, errors, `line ${lineNo}`);
      meta[pendingKey].push(typeof value === 'string' ? value : String(value));
      continue;
    }

    const kv = line.match(/^([A-Za-z0-9_-]+):(?:\s*(.*))?$/);
    if (!kv) {
      errors.push(`line ${lineNo}: invalid frontmatter line`);
      pendingKey = null;
      pendingItems = null;
      continue;
    }
    const key = kv[1];
    const rawValue = (kv[2] ?? '').trim();
    if (Object.prototype.hasOwnProperty.call(meta, key)) {
      errors.push(`line ${lineNo}: duplicate field "${key}"`);
    }
    if (rawValue === '') {
      meta[key] = '';
      pendingKey = key;
      pendingItems = [];
      continue;
    }
    pendingKey = null;
    pendingItems = null;
    meta[key] = parseValue(rawValue, errors, `field "${key}"`);
  }

  return { hasFrontmatter, meta, body, errors };
}

function needsQuoting(s) {
  if (/^\s|\s$/.test(s)) return true;
  if (/[:#\[\]{}&*!|>'"%@`,]/.test(s)) return true;
  if (/^(?:true|false|null|yes|no|on|off|~)$/i.test(s)) return true;
  if (/^[-?]/.test(s)) return true;
  return false;
}

function formatScalar(value) {
  const s = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n+/g, ' ');
  if (s === '') return '""';
  if (needsQuoting(s)) return JSON.stringify(s);
  return s;
}

// Render canonical memory text: fixed field order, tags as [a, b], optional fields omitted.
export function renderMemoryFile(meta, body) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const tags = Array.isArray(m.tags) ? m.tags.map(String) : [];
  const lines = [];
  for (const field of FIELD_ORDER) {
    if (field === 'tags') {
      lines.push(`tags: [${tags.map(formatScalar).join(', ')}]`);
      continue;
    }
    const value = m[field];
    if (ARRAY_FIELDS.includes(field)) {
      if (!Array.isArray(value) || value.length === 0) continue;
      lines.push(`${field}: [${value.map(formatScalar).join(', ')}]`);
      continue;
    }
    if (BOOLEAN_FIELDS.includes(field)) {
      if (value === undefined || value === null || value === '') continue;
      lines.push(`${field}: ${isMetaTrue(value) ? 'true' : 'false'}`);
      continue;
    }
    if (NUMERIC_FIELDS.includes(field)) {
      if (value === undefined || value === null || value === '') continue;
      const n = Number(value);
      if (!Number.isFinite(n)) continue;
      lines.push(`${field}: ${n}`);
      continue;
    }
    if (field !== 'name' && field !== 'title' && field !== 'description' && field !== 'type' && field !== 'scope' && field !== 'layer' && field !== 'status' && field !== 'created' && field !== 'updated') {
      if (value === undefined || value === null || String(value) === '') continue;
    }
    lines.push(`${field}: ${formatScalar(value)}`);
  }
  const header = `---\n${lines.join('\n')}\n---`;
  const bodyText = normalizeBody(body);
  return bodyText ? `${header}\n\n${bodyText}\n` : `${header}\n`;
}

function isSafeFileName(file) {
  return (
    typeof file === 'string' &&
    file.endsWith('.md') &&
    file.length > 3 &&
    !file.startsWith('.') &&
    !file.includes('/') &&
    !file.includes('\\') &&
    !file.includes('..') &&
    !file.includes('\0')
  );
}

// Detailed validation: array of { code, message } used by audit; validateMemoryMeta wraps it.
export function validateMemoryMetaDetailed(meta, { scope, file } = {}) {
  const issues = [];
  const push = (code, message) => issues.push({ code, message });

  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    push('MISSING_FIELD', 'frontmatter meta is missing or not an object');
    return issues;
  }

  let expectedName = null;
  if (typeof file === 'string') {
    if (isMemoryIndexName(file) || !isSafeFileName(file)) {
      push('INVALID_FILE', `unsafe memory file name: ${file}`);
    } else if (file === ALWAYS_ON_FILE) {
      expectedName = 'always-on';
    } else {
      expectedName = file.replace(/\.md$/, '');
    }
  }

  for (const field of REQUIRED_FIELDS) {
    if (field === 'tags') continue;
    const value = meta[field];
    const missing =
      value === undefined ||
      value === null ||
      (typeof value === 'string' && value.trim() === '') ||
      (Array.isArray(value) && value.length === 0);
    if (missing) push('MISSING_FIELD', `missing required field: ${field}`);
  }

  if (meta.tags === undefined || meta.tags === null) {
    push('MISSING_FIELD', 'missing required field: tags');
  } else if (!Array.isArray(meta.tags)) {
    push('INVALID_TAGS', 'tags must be an array of lowercase hyphenated tags');
  } else if (meta.tags.length === 0) {
    push('INVALID_TAGS', 'tags must contain at least one tag');
  } else {
    const seen = new Set();
    for (const tag of meta.tags) {
      if (typeof tag !== 'string' || !isTag(tag)) {
        push('INVALID_TAGS', `invalid tag: ${JSON.stringify(tag)}`);
        continue;
      }
      if (seen.has(tag)) push('INVALID_TAGS', `duplicate tag: ${tag}`);
      seen.add(tag);
    }
  }

  for (const field of ['title', 'description']) {
    const value = meta[field];
    if (typeof value === 'string' && /[\r\n]/.test(value)) {
      push('INVALID_FIELD', `${field} must be a single line`);
    } else if (value !== undefined && value !== null && typeof value !== 'string') {
      push('INVALID_FIELD', `${field} must be a string`);
    }
  }

  if (meta.type !== undefined && meta.type !== null && meta.type !== '' && !TYPES.includes(meta.type)) {
    push('INVALID_FIELD', `invalid type: ${JSON.stringify(meta.type)}`);
  }

  if (meta.scope !== undefined && meta.scope !== null && meta.scope !== '' && !SCOPES.includes(meta.scope)) {
    push('INVALID_FIELD', `invalid scope: ${JSON.stringify(meta.scope)}`);
  } else if (scope && meta.scope && meta.scope !== scope) {
    push('SCOPE_MISMATCH', `scope "${meta.scope}" does not match root scope "${scope}"`);
  }

  if (meta.layer !== undefined && meta.layer !== null && meta.layer !== '' && !LAYERS.includes(meta.layer)) {
    push('INVALID_FIELD', `invalid layer: ${JSON.stringify(meta.layer)}`);
  } else if (typeof file === 'string' && meta.layer) {
    if (file === ALWAYS_ON_FILE && meta.layer !== 'always-on') {
      push('LAYER_MISMATCH', 'always-on.md must use layer "always-on"');
    } else if (file !== ALWAYS_ON_FILE && meta.layer === 'always-on') {
      push('LAYER_MISMATCH', `layer "always-on" is only allowed for ${ALWAYS_ON_FILE}`);
    }
  }

  if (meta.name !== undefined && meta.name !== null && meta.name !== '') {
    if (typeof meta.name !== 'string' || !isSlug(meta.name)) {
      push('INVALID_NAME', `name must be a lowercase hyphenated slug: ${JSON.stringify(meta.name)}`);
    } else if (expectedName !== null && meta.name !== expectedName) {
      push('INVALID_NAME', `name "${meta.name}" must match file name "${file}"`);
    }
  }

  if (meta.status !== undefined && meta.status !== null && meta.status !== '' && !STATUSES.includes(meta.status)) {
    push('INVALID_FIELD', `invalid status: ${JSON.stringify(meta.status)}`);
  }

  for (const field of ['created', 'updated']) {
    const value = meta[field];
    if (value !== undefined && value !== null && value !== '' && !isIsoDate(value)) {
      push('INVALID_DATE', `${field} must be a YYYY-MM-DD date: ${JSON.stringify(value)}`);
    }
  }

  if (meta.source !== undefined && meta.source !== null && typeof meta.source !== 'string') {
    push('INVALID_FIELD', 'source must be a string');
  }

  if (meta.supersedes !== undefined && meta.supersedes !== null && meta.supersedes !== '') {
    if (typeof meta.supersedes !== 'string' || !isSlug(meta.supersedes)) {
      push('INVALID_FIELD', `supersedes must be a valid memory name: ${JSON.stringify(meta.supersedes)}`);
    } else if (meta.name && meta.supersedes === meta.name) {
      push('INVALID_FIELD', 'supersedes cannot reference itself');
    }
  }

  if (meta.superseded_by !== undefined && meta.superseded_by !== null && meta.superseded_by !== '') {
    if (typeof meta.superseded_by !== 'string' || !isSlug(meta.superseded_by)) {
      push('INVALID_FIELD', `superseded_by must be a valid memory name: ${JSON.stringify(meta.superseded_by)}`);
    }
  }
  for (const field of ARRAY_FIELDS) {
    const value = meta[field];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) {
      push('INVALID_FIELD', `${field} must be an array of memory names`);
      continue;
    }
    for (const name of value) {
      if (typeof name !== 'string' || !isSlug(name)) {
        push('INVALID_FIELD', `${field} must contain valid memory names: ${JSON.stringify(name)}`);
      }
    }
  }
  for (const field of BOOLEAN_FIELDS) {
    const value = meta[field];
    if (value === undefined || value === null || value === '') continue;
    if (![true, false, 'true', 'false'].includes(value)) {
      push('INVALID_FIELD', `${field} must be true or false`);
    }
  }
  if (meta.archived_at !== undefined && meta.archived_at !== null && meta.archived_at !== '' && !isIsoDate(meta.archived_at)) {
    push('INVALID_DATE', `archived_at must be a YYYY-MM-DD date: ${JSON.stringify(meta.archived_at)}`);
  }
  if (meta.inference_depth !== undefined && meta.inference_depth !== null && meta.inference_depth !== '') {
    const depth = Number(meta.inference_depth);
    if (!Number.isInteger(depth) || depth < 1) {
      push('INVALID_FIELD', `inference_depth must be a positive integer: ${JSON.stringify(meta.inference_depth)}`);
    }
  }
  if (isMetaTrue(meta.inferred) && meta.layer === 'always-on') {
    push('INVALID_FIELD', 'inferred memories cannot be always-on rules');
  }

  return issues;
}

export function validateMemoryMeta(meta, options = {}) {
  const detailed = validateMemoryMetaDetailed(meta, options);
  return { ok: detailed.length === 0, errors: detailed.map(issue => issue.message) };
}

// Extract [[name]] / [[name|alias]] links in order, deduplicated by target.
export function parseLinks(body) {
  const out = [];
  const seen = new Set();
  const re = /\[\[([^\[\]]+)\]\]/g;
  const text = String(body ?? '');
  let match;
  while ((match = re.exec(text)) !== null) {
    const inner = match[1];
    const pipe = inner.indexOf('|');
    const target = (pipe === -1 ? inner : inner.slice(0, pipe)).trim();
    const alias = pipe === -1 ? '' : inner.slice(pipe + 1).trim();
    if (!target || seen.has(target)) continue;
    seen.add(target);
    const link = { target };
    if (alias) link.alias = alias;
    out.push(link);
  }
  return out;
}

export function nonEmptyLines(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
}

// Always-on rules: drop HTML comments, trim, keep non-empty lines.
export function rulesFromBody(body) {
  const cleaned = String(body ?? '').replace(/<!--[\s\S]*?-->/g, '');
  return cleaned
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
}

// Index line: `- [title](file.md) — description · #tag1 #tag2`
export function formatIndexLine(metaOrEntry, maybeFile) {
  let file;
  let title;
  let description;
  let tags;
  if (typeof maybeFile === 'string') {
    file = maybeFile;
    const meta = metaOrEntry && typeof metaOrEntry === 'object' ? metaOrEntry : {};
    title = meta.title;
    description = meta.description;
    tags = meta.tags;
  } else {
    const entry = metaOrEntry && typeof metaOrEntry === 'object' ? metaOrEntry : {};
    file = entry.file;
    title = entry.title;
    description = entry.description;
    tags = entry.tags;
  }
  const cleanTitle = String(title ?? '').replace(/\s+/g, ' ').trim();
  const cleanDesc = String(description ?? '').replace(/\s+/g, ' ').trim();
  const tagList = Array.isArray(tags) ? tags.map(String).filter(Boolean) : [];
  let line = `- [${cleanTitle}](${file})`;
  if (cleanDesc) line += ` — ${cleanDesc}`;
  if (tagList.length > 0) line += ` · ${tagList.map(tag => `#${tag}`).join(' ')}`;
  return line;
}

export function parseIndexLine(line) {
  const text = String(line ?? '').trim();
  const match = text.match(/^-\s+\[(.*)\]\(([^()]+)\)\s*(.*)$/);
  if (!match) return null;
  const title = match[1];
  const file = match[2].trim();
  let rest = match[3] ?? '';
  if (rest.startsWith('—')) rest = rest.slice(1).trimStart();
  let description = '';
  let tags = [];
  const sep = rest.lastIndexOf(' · #');
  if (sep !== -1) {
    description = rest.slice(0, sep).trim();
    const tagPart = rest.slice(sep + 3).trim();
    tags = tagPart
      .split(/\s+/)
      .filter(Boolean)
      .map(tag => (tag.startsWith('#') ? tag.slice(1) : tag));
  } else {
    description = rest.trim();
  }
  return { title, file, description, tags };
}
