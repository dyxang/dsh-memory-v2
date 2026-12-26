// Entry-level memory consolidation: exact dedup, safe compaction, similarity
// merges, root-cause abstraction, conflict and stale flags. Originals are never
// deleted: derived entries are created and the originals are tombstoned.

import crypto from 'node:crypto';
import { ALWAYS_ON_FILE, SCOPES } from './constants.js';
import { isSafeMemoryFile, isAlwaysOnFile } from './paths.js';
import {
  isMetaTrue,
  renderMemoryFile,
  today,
  validateMemoryMeta,
  isIsoDate,
} from './format.js';
import { findCredential } from './secrets.js';

export const CONSOLIDATION_KINDS = [
  'dedup_exact',
  'merge_similar',
  'abstract',
  'compact',
  'flag_conflict',
  'flag_stale',
  'recheck_inferred',
];

const FUNCTION_CHARS = '的了是在有和与就也都还又再把被对向从到给让使为以并或而但等个这那其之所于中上下面里后前时先着过';
const NARRATION_WORDS = [
  '我们', '我', '用户', '首先', '然后', '接着', '最后', '之后', '随后', '经过',
  '排查', '过程', '尝试', '检查', '运行', '执行', '修改', '发现', '确认', '因为',
  '所以', '但是', '不过', '而且', '当时', '这次', '后来', '最终', '结果', '步骤',
  '问题', '情况', '已经', '当前', '需要', '可以', '进行', '处理', '操作', '看到',
  '得到', '完成', '测试', '验证',
];

const NARRATION_LINE_RE = /^(?:首先|然后|接着|最后|之后|随后|我|我们|用户|经过|排查|尝试|检查|运行|执行|修改|发现|确认|因为|所以|但是|不过|而且|当时|这次|后来|最终|结果|步骤|第[一二三四五1-5]步|step\s*\d)/i;
const NARRATION_CLAUSE_RE = /(?:首先|然后|接着|最后|之后|随后|我先|我们|用户|经过|排查过程|操作过程|处理过程|我检查|我运行|我修改|我尝试|然后发现|接着发现|最终发现)/i;
const STALE_RE = /(?:已过期|不再适用|已废弃|已失效|已被替代|deprecated|obsolete)/i;
const DECISION_RE = /(?:决定|采用|选择|定为|确定为|统一为|改为|不再|应当|必须使用|优先使用)/;
const PITFALL_RE = /(?:踩坑|踩过的坑|坑点|教训|报错|失败|故障|避免再次|问题根因)/;
const ROOT_CAUSE_RE = /(?:根因|根本原因|root\s*cause)\s*[:：]\s*(.+)/i;
const EXCLUDE_TAG_RE = /^(?:env|environment|config|configs|path|paths|version|versions|rule|rules|hard-rule|temp|temporary|环境|配置|路径|版本|规则|临时)$/i;
const EXCLUDE_TEXT_RE = /(?:环境|配置|路径|版本|硬规则|临时状态|临时|AGENTS\.md|skill|规则文件)/i;

const PREFERENCE_RULES = [
  { category: '清淡', clue: '不要辣', re: /不要辣|不吃辣|忌辣|不放辣|少辣|微辣/ },
  { category: '清淡', clue: '不要葱', re: /不要葱|不吃葱|忌葱|不放葱/ },
  { category: '清淡', clue: '不要蒜', re: /不要蒜|不吃蒜|忌蒜|不放蒜/ },
  { category: '清淡', clue: '不要香菜', re: /不要香菜|不吃香菜/ },
  { category: '清淡', clue: '少油少盐', re: /少油|少盐|少糖|不油腻|口味清淡|吃得清淡/ },
  { category: '清淡', clue: '牛肉要瘦', re: /牛肉要瘦|要瘦|不要肥|不吃肥|瘦肉/ },
  { category: '少糖', clue: '少糖', re: /不要糖|不吃糖|少糖|无糖|不加糖/ },
  { category: '不喝酒', clue: '不喝酒', re: /不喝酒|戒酒|忌酒/ },
];
const EXPLICIT_GENERALIZATION_RE = /(?:我一般|我一向|我平时|我习惯|通常|一律|总是|向来|一直)/;

function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function entryName(entry) {
  const meta = entry?.meta ?? {};
  if (typeof meta.name === 'string' && meta.name.trim()) return meta.name.trim();
  return String(entry?.file ?? '').replace(/\.md$/i, '');
}

function entryScope(entry) {
  return entry.scope ?? entry.meta?.scope ?? '';
}

function entryKey(entry) {
  return `${entryScope(entry)}:${entryName(entry)}`;
}

export function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[，,。.;；:：!！?？"'“”‘’()（）\[\]【】、]/g, '')
    .trim();
}

function uniqueStrings(list) {
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const value = String(item ?? '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function cjkTokens(text) {
  let value = String(text ?? '');
  for (const word of NARRATION_WORDS) value = value.split(word).join(' ');
  value = value.replace(new RegExp(`[${FUNCTION_CHARS}]`, 'g'), ' ');
  const out = new Set();
  for (const run of value.match(/[\u4e00-\u9fff]{2,}/g) ?? []) out.add(`zh:${run}`);
  return out;
}

// Tokens that must survive merge/compaction: numbers, paths, commands, and
// names. Chinese runs are kept conservatively after process words are removed.
export function extractKeyInfo(text) {
  const value = String(text ?? '');
  const all = new Set();
  const numbers = new Set();
  const paths = new Set();
  const commands = new Set();

  for (const match of value.match(/`[^`]+`/g) ?? []) {
    const token = `cmd:${match.slice(1, -1).trim()}`;
    commands.add(token);
    all.add(token);
  }
  for (const match of value.match(/\bhttps?:\/\/[^\s)>\]]+/gi) ?? []) {
    const token = `path:${match.replace(/[.,;，。；]+$/, '').toLowerCase()}`;
    paths.add(token);
    all.add(token);
  }
  for (const match of value.match(/(?:^|[\s(（])((?:~\/|\.\/|\/|[A-Za-z]:\\)[^\s，。；、)）]+)/g) ?? []) {
    const raw = match.trim().replace(/^[（(]/, '').replace(/[.,;，。；]+$/, '');
    if (!raw) continue;
    const token = `path:${raw.toLowerCase()}`;
    paths.add(token);
    all.add(token);
  }
  for (const match of value.match(/\b[\w.-]+\.(?:md|mjs|js|cjs|ts|json|ya?ml|py|sh|ps1|exe|dll|png|jpe?g|pdf|zip)\b/gi) ?? []) {
    const token = `path:${match.toLowerCase()}`;
    paths.add(token);
    all.add(token);
  }
  for (const match of value.match(/0x[0-9a-f]+|\d+(?:[.,:/-]\d+)*%?/gi) ?? []) {
    const token = `num:${match.toLowerCase()}`;
    numbers.add(token);
    all.add(token);
  }
  for (const match of value.match(/[A-Za-z][A-Za-z0-9_./-]{1,}/g) ?? []) {
    const token = `latin:${match.toLowerCase()}`;
    all.add(token);
  }
  for (const token of cjkTokens(value)) all.add(token);
  return { all, numbers, paths, commands };
}

function isSubset(small, large) {
  for (const item of small) if (!large.has(item)) return false;
  return true;
}

function infoOf(text) {
  return extractKeyInfo(text);
}

function entryInfo(entry, bodyOverride) {
  const meta = entry.meta ?? {};
  return infoOf([meta.title, meta.description, bodyOverride ?? entry.body].join('\n'));
}

function essentialTokens(info) {
  return info.all;
}

function lineTokens(line) {
  return extractKeyInfo(line).all;
}

function removeCoveredClauses(line, tokenCounts) {
  const clauses = String(line).split(/(?<=[，,；;])/).filter(part => part.length > 0);
  const kept = [];
  for (const clause of clauses) {
    const text = clause;
    const tokens = lineTokens(text);
    const isNarration = NARRATION_CLAUSE_RE.test(text);
    let removable = tokens.size === 0;
    if (isNarration) {
      removable = [...tokens].every((token) => {
        const total = tokenCounts.get(token) ?? 0;
        let own = 0;
        for (const t of tokens) if (t === token) own += 1;
        return total > own;
      });
    }
    if (!removable) {
      kept.push(text);
      continue;
    }
    for (const token of tokens) {
      const total = tokenCounts.get(token) ?? 0;
      if (total <= 1) tokenCounts.set(token, 0);
      else tokenCounts.set(token, total - 1);
    }
  }
  return kept.join('').replace(/[，,；;]\s*$/, '').trim();
}

function countTokens(lines) {
  const counts = new Map();
  for (const line of lines) {
    for (const token of lineTokens(line)) counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

function compactLinesCandidates(lines) {
  const deduped = [];
  const seen = new Set();
  for (const line of lines) {
    const key = normalizeText(line);
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(line);
  }
  // Try clause-level narration removal first.
  const counts = countTokens(deduped);
  const clauseCompacted = deduped.map(line => removeCoveredClauses(line, counts));
  const cleaned = [];
  const seen2 = new Set();
  for (const raw of clauseCompacted) {
    const line = String(raw ?? '').trim();
    if (!line) continue;
    if (/^[，,；;。.!！?？\s]+$/.test(line)) continue;
    const key = normalizeText(line);
    if (!key || seen2.has(key)) continue;
    seen2.add(key);
    cleaned.push(line);
  }
  return { lineOnly: deduped, clause: cleaned };
}

export function compactText(text) {
  const original = String(text ?? '');
  const originalLines = original.split('\n').map(line => line.trim()).filter(Boolean);
  const originalInfo = infoOf(original);
  const candidates = compactLinesCandidates(originalLines);
  for (const candidate of [candidates.clause, candidates.lineOnly]) {
    const body = candidate.join('\n');
    const info = infoOf(body);
    // Derived text must not add facts; and essential facts must not disappear.
    if (!isSubset(info.all, originalInfo.all)) continue;
    if (!isSubset(essentialTokens(originalInfo), info.all)) continue;
    if (body.length >= original.length) continue;
    return {
      changed: true,
      body,
      originalChars: original.length,
      chars: body.length,
      keyInfoBefore: [...originalInfo.all].sort(compareStrings),
      keyInfoAfter: [...info.all].sort(compareStrings),
    };
  }
  return { changed: false, body: original, chars: original.length };
}

export function detectConflict(a, b) {
  const linesA = String(a.body ?? '').split('\n').map(normalizeText).filter(Boolean);
  const linesB = String(b.body ?? '').split('\n').map(normalizeText).filter(Boolean);
  const values = (lines) => {
    const map = new Map();
    for (const line of lines) {
      const match = line.match(/^([^：:=]{1,40}?)(?:是|为|[:：=])(.+)$/);
      if (!match) continue;
      const key = match[1].trim();
      const value = match[2].trim();
      if (!key || !value) continue;
      const list = map.get(key) ?? [];
      list.push(value);
      map.set(key, list);
    }
    return map;
  };
  const va = values(linesA);
  const vb = values(linesB);
  for (const [key, listA] of va) {
    const listB = vb.get(key);
    if (!listB) continue;
    for (const one of listA) {
      for (const two of listB) {
        if (one === two) continue;
        if (one.includes(two) || two.includes(one)) continue;
        return { key, a: one, b: two };
      }
    }
  }
  const setA = new Set(linesA);
  const setB = new Set(linesB);
  for (const line of linesA) {
    for (const candidate of negationForms(line)) {
      if (setB.has(candidate)) return { key: 'negation', a: line, b: candidate };
    }
  }
  for (const line of linesB) {
    for (const candidate of negationForms(line)) {
      if (setA.has(candidate)) return { key: 'negation', a: line, b: candidate };
    }
  }
  return null;
}

function negationForms(line) {
  const out = [];
  const prefixes = ['不需要', '不支持', '不能', '不可以', '不要', '不吃', '不', '没有', '无', '未', '禁止', '避免', '无需'];
  for (const prefix of prefixes) {
    if (line.startsWith(prefix) && line.length > prefix.length) out.push(line.slice(prefix.length));
  }
  for (const prefix of ['需要', '支持', '可以', '要']) {
    if (line.startsWith(prefix)) out.push(`不${line}`);
  }
  return out;
}

function sharedTags(a, b) {
  const ta = new Set(Array.isArray(a.meta?.tags) ? a.meta.tags : []);
  return (Array.isArray(b.meta?.tags) ? b.meta.tags : []).filter(tag => ta.has(tag));
}

function contentTokens(entry) {
  const text = [entry.meta?.title, entry.meta?.description, entry.body, ...(entry.meta?.tags ?? [])].join('\n');
  return new Set(extractKeyInfo(text).all);
}

function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function areRelated(a, b) {
  if (sharedTags(a, b).length > 0) return true;
  return jaccard(contentTokens(a), contentTokens(b)) >= 0.2;
}

function isEligible(entry) {
  const meta = entry?.meta ?? {};
  if (!entry || entry.valid === false) return false;
  if (meta.status !== 'active') return false;
  if (meta.layer !== 'on-file') return false;
  if (entry.file === ALWAYS_ON_FILE) return false;
  if (meta.archived_at) return false;
  if (!isSafeMemoryFile(entry.file)) return false;
  if (isMetaTrue(meta.inferred) && !isMetaTrue(meta.confirmed)) return false;
  return true;
}

function isAutoEligible(entry) {
  return isEligible(entry) && entry.meta?.type !== 'procedural';
}

function isFlagged(entry) {
  return isMetaTrue(entry.meta?.conflict) || isMetaTrue(entry.meta?.stale);
}

function isAbstractExcluded(entry) {
  const meta = entry.meta ?? {};
  if (meta.type === 'procedural') return true;
  if (isMetaTrue(meta.inferred)) return true;
  if (isMetaTrue(meta.conflict) || isMetaTrue(meta.stale)) return true;
  const tags = Array.isArray(meta.tags) ? meta.tags : [];
  if (tags.some(tag => EXCLUDE_TAG_RE.test(String(tag)))) return true;
  const titleDesc = `${meta.title ?? ''}\n${meta.description ?? ''}`;
  if (EXCLUDE_TEXT_RE.test(titleDesc)) return true;
  return false;
}

function entryFullText(entry) {
  return [entry.meta?.title, entry.meta?.description, entry.body].join('\n');
}

function factKey(entry) {
  const meta = entry.meta ?? {};
  const explicit = typeof meta.fact_key === 'string' ? meta.fact_key.trim() : '';
  if (explicit) return `fact:${normalizeText(explicit)}`;
  const title = normalizeText(meta.title);
  const desc = normalizeText(meta.description);
  if (title && desc) return `td:${meta.type ?? ''}:${title}|${desc}`;
  return '';
}

function bodyKey(entry) {
  const lines = String(entry.body ?? '').split('\n').map(normalizeText).filter(Boolean).sort();
  return lines.length > 0 ? `body:${lines.join('|')}` : '';
}

function completeScore(entry) {
  const body = String(entry.body ?? '');
  return [
    body.split('\n').filter(Boolean).length,
    body.length,
    Array.isArray(entry.meta?.tags) ? entry.meta.tags.length : 0,
    String(entry.meta?.title ?? '').length + String(entry.meta?.description ?? '').length,
  ];
}

function betterEntry(a, b) {
  const sa = completeScore(a);
  const sb = completeScore(b);
  for (let i = 0; i < sa.length; i += 1) {
    if (sa[i] !== sb[i]) return sa[i] > sb[i] ? a : b;
  }
  return compareStrings(a.file, b.file) <= 0 ? a : b;
}

function earliestDate(entries) {
  const dates = entries
    .map(entry => entry.meta?.created)
    .filter(value => typeof value === 'string' && isIsoDate(value))
    .sort(compareStrings);
  return dates[0] ?? today();
}

function unionDescriptions(entries) {
  const values = uniqueStrings(entries.map(entry => entry.meta?.description ?? ''));
  if (values.length === 0) return '';
  let out = values[0];
  for (const value of values.slice(1)) {
    if (out.includes(value)) continue;
    if (value.includes(out)) out = value;
    else out = `${out}；${value}`;
  }
  return out;
}

function unionBodies(entries, newTitle, newDescription) {
  const lines = [];
  const seen = new Set();
  const push = (line) => {
    const text = String(line ?? '').trim();
    const key = normalizeText(text);
    if (!key || seen.has(key)) return;
    seen.add(key);
    lines.push(text);
  };
  for (const entry of entries) {
    for (const line of String(entry.body ?? '').split('\n')) push(line);
  }
  // If a source title or description carries information not present in the
  // chosen fields or body, keep it as a provenance line rather than dropping it.
  const baseText = [newTitle, newDescription, lines.join('\n')].join('\n');
  const baseInfo = infoOf(baseText);
  for (const entry of entries) {
    const meta = entry.meta ?? {};
    const sourceInfo = infoOf([meta.title, meta.description].join('\n'));
    if (!isSubset(sourceInfo.all, baseInfo.all)) {
      push(`${meta.title ?? entryName(entry)}：${meta.description ?? ''}`);
    }
  }
  return lines.join('\n');
}

function newFileBase(prefix, seed) {
  const hash = crypto.createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12);
  return `${prefix}-${hash}`;
}

function buildDerivedMeta({ kind, entries, name, title, description, body, inferred = false }) {
  const base = entries.reduce((best, entry) => (betterEntry(best, entry) === entry ? entry : best), entries[0]);
  const tags = uniqueStrings(entries.flatMap(entry => entry.meta?.tags ?? [])).sort(compareStrings);
  const meta = {
    name,
    title: title || String(base.meta?.title ?? '').trim() || name,
    description: description || unionDescriptions(entries) || String(base.meta?.description ?? '').trim() || name,
    type: inferred ? 'semantic' : (base.meta?.type ?? 'semantic'),
    scope: entryScope(base),
    layer: 'on-file',
    tags: tags.length > 0 ? tags : ['consolidated'],
    status: 'active',
    created: earliestDate(entries),
    updated: today(),
    source: 'consolidation',
  };
  if (kind === 'dedup_exact' || kind === 'merge_similar') meta.merged_from = entries.map(entryName).sort(compareStrings);
  if (kind === 'compact') meta.compacted_from = entries.map(entryName).sort(compareStrings);
  if (inferred) {
    meta.inferred = true;
    meta.inferred_from = entries.map(entryName).sort(compareStrings);
    meta.confirmed = true;
    meta.inference_depth = 1;
  }
  const finalTitle = meta.title;
  const finalDescription = meta.description;
  const finalBody = body !== undefined && body !== null
    ? String(body)
    : unionBodies(entries, finalTitle, finalDescription);
  return { meta, body: finalBody };
}

function buildAndValidateDerived(opts) {
  const { kind, entries, prefix, title, description, inferred = false, strictInfo = true } = opts;
  const seed = JSON.stringify({
    kind,
    names: entries.map(entryName).sort(compareStrings),
    title: title ?? '',
    description: description ?? '',
    body: opts.body ?? '',
    bodies: entries.map(entry => entry.body ?? '').sort(compareStrings),
  });
  const name = newFileBase(prefix, seed);
  const built = buildDerivedMeta({
    kind,
    entries,
    name,
    title,
    description,
    body: opts.body,
    inferred,
  });
  // Verify no key information vanished from the union.
  const sourceInfo = new Set();
  for (const entry of entries) {
    for (const token of entryInfo(entry).all) sourceInfo.add(token);
  }
  const derivedText = [built.meta.title, built.meta.description, built.body].join('\n');
  const derivedInfo = infoOf(derivedText);
  if (strictInfo) {
    if (!isSubset(sourceInfo, derivedInfo.all)) return null;
    if (!isSubset(derivedInfo.all, sourceInfo)) return null;
  }
  if (findCredential(derivedText)) return null;
  let finalBody = built.body;
  if (kind === 'dedup_exact' || kind === 'merge_similar') {
    // A merged entry is already compacted so a second maintenance pass is a no-op.
    const compacted = compactText(finalBody);
    if (compacted.changed) finalBody = compacted.body;
  }
  return { name, file: `${name}.md`, meta: built.meta, body: finalBody };
}

function createTargets(entries) {
  return entries.map(entry => ({
    scope: entryScope(entry),
    file: entry.file,
    name: entryName(entry),
    revision: entry.revision,
  }));
}

function makeOperation(kind, scope, entries, extra = {}) {
  return {
    kind,
    auto: extra.auto === true,
    scope,
    targets: entries.map(entry => ({
      scope: entryScope(entry),
      file: entry.file,
      name: entryName(entry),
      revision: entry.revision,
      ...(extra.patchFor ? { patch: extra.patchFor(entry) } : {}),
    })),
    rationale: extra.rationale ?? '',
    ...(extra.basis === undefined ? {} : { basis: extra.basis }),
    ...(extra.changes === undefined ? {} : { changes: extra.changes }),
    ...(extra.create === undefined ? {} : { create: extra.create }),
    ...(extra.requiresConfirmation === undefined ? {} : { requiresConfirmation: extra.requiresConfirmation }),
    ...(extra.inferred === undefined ? {} : { inferred: extra.inferred }),
  };
}

function preferenceEvidence(entries) {
  const byCategory = new Map();
  for (const entry of entries) {
    const text = entryFullText(entry);
    for (const rule of PREFERENCE_RULES) {
      if (!rule.re.test(text)) continue;
      const group = byCategory.get(rule.category) ?? { category: rule.category, clues: new Set(), entries: new Set(), generalized: false };
      group.clues.add(rule.clue);
      group.entries.add(entry);
      if (EXPLICIT_GENERALIZATION_RE.test(text)) group.generalized = true;
      byCategory.set(rule.category, group);
    }
  }
  return [...byCategory.values()];
}

function decisionSentences(entry) {
  const lines = String(entry.body ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  const out = lines.filter(line => DECISION_RE.test(line));
  if (out.length > 0) return out;
  if (DECISION_RE.test(entry.meta?.title ?? '') || DECISION_RE.test(entry.meta?.description ?? '')) {
    return [String(entry.meta?.title ?? '').trim()].filter(Boolean);
  }
  return [];
}

function rootCauseLines(entry) {
  return String(entry.body ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => ROOT_CAUSE_RE.test(line));
}

export function evidenceHash(evidenceEntries) {
  const parts = evidenceEntries
    .map((entry) => {
      const meta = entry.meta ?? {};
      return JSON.stringify({
        name: entryName(entry),
        title: meta.title ?? '',
        description: meta.description ?? '',
        type: meta.type ?? '',
        tags: Array.isArray(meta.tags) ? [...meta.tags].sort(compareStrings) : [],
        body: entry.body ?? '',
      });
    })
    .sort(compareStrings);
  return crypto.createHash('sha256').update(parts.join('\n'), 'utf8').digest('hex').slice(0, 32);
}

function findEvidenceByName(allEntries, names, scope) {
  const out = [];
  for (const name of names) {
    const candidates = allEntries.filter(entry => entryName(entry) === name);
    out.push(candidates.find(entry => entryScope(entry) === scope) ?? candidates[0]);
  }
  return out;
}

export function planConsolidation({ entriesByScope = {}, excludeKeys = [] } = {}) {
  const operations = [];
  const excluded = new Set((Array.isArray(excludeKeys) ? excludeKeys : []).map(String));
  const scopes = ['user', 'project'].filter(scope => Array.isArray(entriesByScope[scope]));
  let reviewed = 0;

  for (const scope of scopes) {
    const allEntries = entriesByScope[scope].map(entry => ({ ...entry, scope: entryScope(entry) || scope }));
    const eligible = allEntries
      .filter(entry => isEligible(entry) && !excluded.has(entryKey(entry)))
      .sort((a, b) => compareStrings(a.file, b.file));
    reviewed += eligible.length;
    const existingFiles = new Set(allEntries.map(entry => entry.file));
    const claimed = new Set();

    // Stale markers: only explicit, unambiguous phrases are flagged.
    for (const entry of eligible) {
      if (!isAutoEligible(entry)) continue;
      if (isMetaTrue(entry.meta?.stale)) continue;
      if (!STALE_RE.test(entryFullText(entry))) continue;
      operations.push(makeOperation('flag_stale', scope, [entry], {
        auto: true,
        rationale: `原文明确标出过期或失效：${entryName(entry)}`,
        patchFor: () => ({ stale: true }),
      }));
      claimed.add(entryKey(entry));
    }

    // Conflict detection first: conflicting entries must never be deduplicated.
    const conflictPairs = [];
    for (let i = 0; i < eligible.length; i += 1) {
      for (let j = i + 1; j < eligible.length; j += 1) {
        const a = eligible[i];
        const b = eligible[j];
        if (!isAutoEligible(a) || !isAutoEligible(b)) continue;
        if (claimed.has(entryKey(a)) || claimed.has(entryKey(b))) continue;
        const sameFact = factKey(a) !== '' && factKey(a) === factKey(b);
        const sameBody = bodyKey(a) !== '' && bodyKey(a) === bodyKey(b);
        if (!sameFact && !sameBody && !areRelated(a, b)) continue;
        const conflict = detectConflict(a, b);
        if (conflict) conflictPairs.push({ a, b, conflict });
      }
    }
    const conflictByKey = new Map();
    for (const { a, b } of conflictPairs) {
      const add = (entry, other) => {
        const key = entryKey(entry);
        const record = conflictByKey.get(key) ?? { entry, neighbors: new Map() };
        record.neighbors.set(entryName(other), other);
        conflictByKey.set(key, record);
      };
      add(a, b);
      add(b, a);
    }
    // Collapse conflicting pairs into one connected component so targets with
    // shared files never produce overlapping plan operations with stale revisions.
    const conflictVisited = new Set();
    for (const start of conflictByKey.keys()) {
      if (conflictVisited.has(start)) continue;
      const component = [];
      const queue = [start];
      conflictVisited.add(start);
      while (queue.length > 0) {
        const key = queue.shift();
        component.push(conflictByKey.get(key));
        for (const neighborName of conflictByKey.get(key).neighbors.keys()) {
          const neighbor = eligible.find(entry => entryName(entry) === neighborName);
          if (!neighbor) continue;
          const neighborKey = entryKey(neighbor);
          if (conflictVisited.has(neighborKey)) continue;
          conflictVisited.add(neighborKey);
          queue.push(neighborKey);
        }
      }
      const names = component.map(record => entryName(record.entry));
      const targets = component.map(record => {
        const existing = Array.isArray(record.entry.meta?.conflict_with) ? record.entry.meta.conflict_with : [];
        return {
          scope: entryScope(record.entry),
          file: record.entry.file,
          name: entryName(record.entry),
          revision: record.entry.revision,
          patch: {
            conflict: true,
            conflict_with: uniqueStrings([
              ...existing,
              ...[...record.neighbors.keys()].sort(compareStrings),
            ]),
          },
        };
      });
      const missing = component.some(record => {
        const existing = Array.isArray(record.entry.meta?.conflict_with) ? record.entry.meta.conflict_with : [];
        if (!isMetaTrue(record.entry.meta?.conflict)) return true;
        for (const neighborName of record.neighbors.keys()) {
          if (!existing.includes(neighborName)) return true;
        }
        return false;
      });
      if (!missing) {
        for (const record of component) claimed.add(entryKey(record.entry));
        continue;
      }
      operations.push({
        kind: 'flag_conflict',
        auto: true,
        scope,
        targets,
        rationale: `疑似矛盾组件（${names.sort(compareStrings).join('、')}），不自动裁决，只标为冲突。`,
      });
      for (const record of component) claimed.add(entryKey(record.entry));
    }

    // Re-evaluate inferred memories when their evidence changed.
    for (const entry of eligible) {
      if (claimed.has(entryKey(entry))) continue;
      if (!isAutoEligible(entry)) continue;
      if (!isMetaTrue(entry.meta?.inferred)) continue;
      if (isMetaTrue(entry.meta?.stale)) continue;
      const evidenceNames = Array.isArray(entry.meta?.inferred_from) ? entry.meta.inferred_from : [];
      if (evidenceNames.length === 0) continue;
      const evidence = findEvidenceByName(allEntries, evidenceNames, scope);
      const current = evidenceHash(evidence.filter(Boolean));
      if (typeof entry.meta?.evidence_hash !== 'string' || entry.meta.evidence_hash === '') continue;
      if (current === entry.meta.evidence_hash) continue;
      operations.push({
        kind: 'recheck_inferred',
        auto: true,
        scope,
        targets: [{ scope: entryScope(entry), file: entry.file, name: entryName(entry), revision: entry.revision, patch: { stale: true, confirmed: false } }],
        rationale: '推断依据的内容已变化，标记 stale 并要求重新确认。',
      });
      claimed.add(entryKey(entry));
    }

    // Exact duplicates: same explicit fact key, same title+description, or same normalized body.
    const active = eligible.filter(entry => !claimed.has(entryKey(entry)) && isAutoEligible(entry) && !isFlagged(entry));
    const parent = new Map(active.map(entry => [entryKey(entry), entryKey(entry)]));
    const find = (key) => {
      let current = key;
      while (parent.get(current) !== current) current = parent.get(current);
      let walk = key;
      while (parent.get(walk) !== walk) {
        const next = parent.get(walk);
        parent.set(walk, current);
        walk = next;
      }
      return current;
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra === rb) return;
      if (compareStrings(ra, rb) <= 0) parent.set(rb, ra);
      else parent.set(ra, rb);
    };
    const groupsByKey = new Map();
    for (const entry of active) {
      for (const key of [factKey(entry), bodyKey(entry)]) {
        if (!key) continue;
        const list = groupsByKey.get(key) ?? [];
        list.push(entry);
        groupsByKey.set(key, list);
      }
    }
    for (const list of groupsByKey.values()) {
      if (list.length < 2) continue;
      for (const entry of list.slice(1)) union(entryKey(list[0]), entryKey(entry));
    }
    const components = new Map();
    for (const entry of active) {
      const root = find(entryKey(entry));
      const list = components.get(root) ?? [];
      list.push(entry);
      components.set(root, list);
    }
    for (const component of [...components.values()].sort((a, b) => compareStrings(a[0].file, b[0].file))) {
      if (component.length < 2) continue;
      let hasConflict = false;
      for (let i = 0; i < component.length && !hasConflict; i += 1) {
        for (let j = i + 1; j < component.length; j += 1) {
          if (detectConflict(component[i], component[j])) {
            hasConflict = true;
            break;
          }
        }
      }
      if (hasConflict) continue;
      const derived = buildAndValidateDerived({ kind: 'dedup_exact', entries: component, prefix: 'consolidated' });
      if (!derived || existingFiles.has(derived.file)) continue;
      operations.push(makeOperation('dedup_exact', scope, component, {
        auto: true,
        rationale: `规范化后为同一条事实，保留信息最全的合并结果并归档 ${component.length} 条原记录。`,
        create: { scope, file: derived.file, meta: derived.meta, body: derived.body },
      }));
      for (const entry of component) claimed.add(entryKey(entry));
    }

    // Preference/style abstraction.
    const abstractable = eligible.filter(entry => !claimed.has(entryKey(entry)) && !isAbstractExcluded(entry));
    for (const group of preferenceEvidence(abstractable)) {
      const entries = [...group.entries];
      const clues = [...group.clues];
      if (clues.length < 2 && entries.length < 2 && !group.generalized) continue;
      if (entries.some(entry => claimed.has(entryKey(entry)))) continue;
      const description = `偏好${group.category}：${clues.join('、')}`;
      const body = `偏好${group.category}。\n线索：${clues.join('、')}`;
      const derived = buildAndValidateDerived({
        kind: 'abstract',
        entries,
        prefix: 'consolidated',
        title: `偏好${group.category}`,
        description,
        body,
        inferred: true,
        strictInfo: false,
      });
      if (!derived || existingFiles.has(derived.file)) continue;
      derived.meta.inferred = true;
      derived.meta.confirmed = true;
      derived.meta.inference_depth = 1;
      derived.meta.inferred_from = entries.map(entryName).sort(compareStrings);
      derived.meta.basis = `由 ${clues.length} 条同向线索归纳（${clues.join('、')}）`;
      derived.meta.evidence_hash = evidenceHash(entries);
      operations.push(makeOperation('abstract', scope, entries, {
        auto: false,
        inferred: true,
        requiresConfirmation: true,
        rationale: `同类偏好线索归纳为稳定需求：${description}`,
        basis: derived.meta.basis,
        create: { scope, file: derived.file, meta: derived.meta, body: derived.body },
      }));
      for (const entry of entries) claimed.add(entryKey(entry));
    }

    // Decision records: at least two same-class decisions on one shared tag.
    const decisionEntries = abstractable.filter(entry => !claimed.has(entryKey(entry)) && decisionSentences(entry).length > 0);
    const tagGroups = new Map();
    for (const entry of decisionEntries) {
      for (const tag of Array.isArray(entry.meta?.tags) ? entry.meta.tags : []) {
        const list = tagGroups.get(tag) ?? [];
        list.push(entry);
        tagGroups.set(tag, list);
      }
    }
    for (const tag of [...tagGroups.keys()].sort(compareStrings)) {
      const entries = tagGroups.get(tag);
      if (!Array.isArray(entries) || entries.length < 2) continue;
      if (entries.some(entry => claimed.has(entryKey(entry)))) continue;
      const sentences = uniqueStrings(entries.flatMap(decisionSentences));
      if (sentences.length === 0) continue;
      const body = sentences.join('\n');
      const derived = buildAndValidateDerived({
        kind: 'abstract',
        entries,
        prefix: 'consolidated',
        title: `同类决策：${tag}`,
        description: `归纳 ${entries.length} 条同类决策`,
        body,
        inferred: true,
        strictInfo: false,
      });
      if (!derived || existingFiles.has(derived.file)) continue;
      derived.meta.inferred = true;
      derived.meta.confirmed = true;
      derived.meta.inference_depth = 1;
      derived.meta.inferred_from = entries.map(entryName).sort(compareStrings);
      derived.meta.basis = `来自 ${entries.length} 条同类决策，共享标签 ${tag}`;
      derived.meta.evidence_hash = evidenceHash(entries);
      operations.push(makeOperation('abstract', scope, entries, {
        auto: false,
        inferred: true,
        requiresConfirmation: true,
        rationale: `归纳 ${entries.length} 条共享标签 ${tag} 的决策，单次决策不会触发。`,
        basis: derived.meta.basis,
        create: { scope, file: derived.file, meta: derived.meta, body: derived.body },
      }));
      for (const entry of entries) claimed.add(entryKey(entry));
    }

    // Pitfalls with an explicit root cause.
    for (const entry of abstractable) {
      if (claimed.has(entryKey(entry))) continue;
      if (!PITFALL_RE.test(entryFullText(entry))) continue;
      const causes = rootCauseLines(entry);
      if (causes.length === 0) continue;
      const description = `根因已定位：${causes.join('；')}`.slice(0, 240);
      const derived = buildAndValidateDerived({
        kind: 'abstract',
        entries: [entry],
        prefix: 'consolidated',
        title: `踩坑根因：${entry.meta?.title ?? entryName(entry)}`,
        description,
        body: causes.join('\n'),
        inferred: true,
        strictInfo: false,
      });
      if (!derived || existingFiles.has(derived.file)) continue;
      derived.meta.inferred = true;
      derived.meta.confirmed = true;
      derived.meta.inference_depth = 1;
      derived.meta.inferred_from = [entryName(entry)];
      derived.meta.basis = '原文已定位根因';
      derived.meta.evidence_hash = evidenceHash([entry]);
      operations.push(makeOperation('abstract', scope, [entry], {
        auto: false,
        inferred: true,
        requiresConfirmation: true,
        rationale: `踩坑根因已定位，抽象为可复用的语义记忆。`,
        basis: derived.meta.basis,
        create: { scope, file: derived.file, meta: derived.meta, body: derived.body },
      }));
      claimed.add(entryKey(entry));
    }

    // Similar entries: proposal only, fields are unioned.
    const similarPool = eligible.filter(entry => !claimed.has(entryKey(entry))
      && !isFlagged(entry)
      && !isMetaTrue(entry.meta?.inferred));
    const similarParent = new Map(similarPool.map(entry => [entryKey(entry), entryKey(entry)]));
    let similarFind = null;
    similarFind = (key) => {
      let current = key;
      while (similarParent.get(current) !== current) current = similarParent.get(current);
      return current;
    };
    const similarUnion = (a, b) => {
      const ra = similarFind(a);
      const rb = similarFind(b);
      if (ra === rb) return;
      if (compareStrings(ra, rb) <= 0) similarParent.set(rb, ra);
      else similarParent.set(ra, rb);
    };
    for (let i = 0; i < similarPool.length; i += 1) {
      for (let j = i + 1; j < similarPool.length; j += 1) {
        const a = similarPool[i];
        const b = similarPool[j];
        if (detectConflict(a, b)) continue;
        const tags = sharedTags(a, b);
        const similarity = jaccard(contentTokens(a), contentTokens(b));
        const titleOverlap = jaccard(
          new Set(extractKeyInfo(`${a.meta?.title ?? ''} ${a.meta?.description ?? ''}`).all),
          new Set(extractKeyInfo(`${b.meta?.title ?? ''} ${b.meta?.description ?? ''}`).all),
        );
        if (similarity >= 0.34 || tags.length >= 2 || (tags.length >= 1 && titleOverlap >= 0.2)) {
          similarUnion(entryKey(a), entryKey(b));
        }
      }
    }
    const similarComponents = new Map();
    for (const entry of similarPool) {
      const root = similarFind(entryKey(entry));
      const list = similarComponents.get(root) ?? [];
      list.push(entry);
      similarComponents.set(root, list);
    }
    for (const component of [...similarComponents.values()].sort((a, b) => compareStrings(a[0].file, b[0].file))) {
      if (component.length < 2) continue;
      const derived = buildAndValidateDerived({ kind: 'merge_similar', entries: component, prefix: 'consolidated' });
      if (!derived || existingFiles.has(derived.file)) continue;
      operations.push(makeOperation('merge_similar', scope, component, {
        auto: false,
        rationale: `同主题近邻（共享标签或关键词重合），字段并集，不丢数字、路径、命令与专名。`,
        create: { scope, file: derived.file, meta: derived.meta, body: derived.body },
      }));
      for (const entry of component) claimed.add(entryKey(entry));
    }

    // Safe compaction for the remaining entries.
    for (const entry of eligible) {
      if (claimed.has(entryKey(entry))) continue;
      if (isMetaTrue(entry.meta?.inferred)) continue;
      if (!isAutoEligible(entry) || isFlagged(entry)) continue;
      const original = String(entry.body ?? '');
      const bodyResult = compactText(original);
      const descriptionResult = compactText(String(entry.meta?.description ?? ''));
      const nextBody = bodyResult.changed ? bodyResult.body : original;
      const nextDesc = descriptionResult.changed ? descriptionResult.body : String(entry.meta?.description ?? '');
      if (!bodyResult.changed && !descriptionResult.changed) continue;
      const sourceInfo = entryInfo(entry, original);
      const nextInfo = infoOf([entry.meta?.title, nextDesc, nextBody].join('\n'));
      if (!isSubset(nextInfo.all, sourceInfo.all)) continue;
      if (!isSubset(sourceInfo.all, nextInfo.all)) continue;
      const seed = JSON.stringify({
        kind: 'compact',
        name: entryName(entry),
        title: entry.meta?.title ?? '',
        description: nextDesc,
        body: nextBody,
      });
      const name = newFileBase('compacted', seed);
      const file = `${name}.md`;
      if (existingFiles.has(file)) continue;
      const meta = {
        ...entry.meta,
        name,
        scope,
        layer: 'on-file',
        description: nextDesc,
        status: 'active',
        updated: today(),
        source: 'consolidation',
        compacted_from: [entryName(entry)],
        supersedes: entryName(entry),
      };
      delete meta.archived_at;
      delete meta.archived_reason;
      delete meta.superseded_by;
      const derivedText = [meta.title, meta.description, nextBody].join('\n');
      if (findCredential(derivedText)) continue;
      operations.push(makeOperation('compact', scope, [entry], {
        auto: true,
        rationale: `去除过程叙述与重复复述，关键信息集合保持为原集合的子集。`,
        create: { scope, file, meta, body: nextBody },
      }));
      claimed.add(entryKey(entry));
    }
  }

  const withIds = operations.map((op, index) => ({ id: `c${index + 1}`, ...op }));
  const counts = {
    reviewed,
    auto: withIds.filter(op => op.auto).length,
    proposals: withIds.filter(op => !op.auto).length,
    conflicts: withIds.filter(op => op.kind === 'flag_conflict').length,
    stale: withIds.filter(op => op.kind === 'flag_stale').length,
  };
  return { operations: withIds, counts };
}

async function checkTargets(targets, stores) {
  for (const target of targets) {
    const store = stores[target.scope];
    let entry;
    try {
      entry = await store.readFile(target.file);
    } catch (err) {
      if (err && err.code === 'MEMORY_NOT_FOUND') {
        return { reason: 'not_found', scope: target.scope, file: target.file, expectedRevision: target.revision, actualRevision: null };
      }
      throw err;
    }
    if (entry.revision !== target.revision) {
      return { reason: 'stale', scope: target.scope, file: target.file, expectedRevision: target.revision, actualRevision: entry.revision };
    }
    target._entry = entry;
  }
  return null;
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

async function restoreSnapshot(store, file, content, expectedRevision) {
  await store.writeFile(file, content, expectedRevision === undefined ? {} : { expectedRevision });
}

async function rollbackOperation({ created, modified, stores }) {
  const errors = [];
  const remaining = [];
  if (created !== undefined) {
    try {
      await stores[created.scope].removeFile(created.file, { expectedRevision: created.revision });
    } catch (err) {
      errors.push(`${created.scope}:${created.file}: ${err?.message ?? String(err)}`);
      remaining.push(`${created.scope}:${created.file}`);
    }
  }
  for (const item of [...modified].reverse()) {
    try {
      await restoreSnapshot(stores[item.target.scope], item.target.file, item.original, item.revision);
    } catch (err) {
      errors.push(`${item.target.scope}:${item.target.file}: ${err?.message ?? String(err)}`);
      remaining.push(`${item.target.scope}:${item.target.file}`);
    }
  }
  return {
    rolledBack: errors.length === 0,
    ...(errors.length > 0 ? { rollbackError: errors.join('; ') } : {}),
    ...(remaining.length > 0 ? { remaining } : {}),
  };
}

// Apply one consolidation operation. Every target revision is checked before
// any write; a stale target skips the whole operation.
export async function applyConsolidationOperation(operation, { userStore, projectStore } = {}) {
  const op = operation && typeof operation === 'object' ? operation : {};
  const stores = { user: userStore, project: projectStore };
  if (!CONSOLIDATION_KINDS.includes(op.kind)) return { ok: false, error: `unsupported consolidation kind: ${String(op.kind)}` };
  if (!Array.isArray(op.targets) || op.targets.length === 0) return { ok: false, error: 'operation has no targets' };
  const seen = new Set();
  for (const target of op.targets) {
    if (!target || !SCOPES.includes(target.scope)) return { ok: false, error: `invalid target scope: ${String(target?.scope)}` };
    if (!isSafeMemoryFile(target.file)) return { ok: false, error: `invalid target file: ${String(target?.file)}` };
    if (isAlwaysOnFile(target.file)) return { ok: false, error: `always-on rules are not part of consolidation: ${target.file}` };
    if (typeof target.revision !== 'string' || target.revision === '') return { ok: false, error: `target revision is required: ${target.file}` };
    if (!stores[target.scope]) return { ok: false, error: `store not available for scope: ${target.scope}` };
    const key = `${target.scope}:${target.file}`;
    if (seen.has(key)) return { ok: false, error: `duplicate target: ${key}` };
    seen.add(key);
  }

  try {
    const stale = await checkTargets(op.targets, stores);
    if (stale) return { ok: false, skipped: stale };

    if (op.kind === 'flag_conflict' || op.kind === 'flag_stale' || op.kind === 'recheck_inferred') {
      const modified = [];
      try {
        for (const target of op.targets) {
          if (!target.patch || typeof target.patch !== 'object' || Array.isArray(target.patch)) {
            return { ok: false, error: `flag operation requires a patch for ${target.file}` };
          }
          const original = target._entry.content;
          const entry = await stores[target.scope].patchMeta(target.file, target.patch, target.revision);
          modified.push({ target, original, revision: entry.revision });
        }
        return {
          ok: true,
          applied: {
            kind: op.kind,
            scope: op.scope,
            targets: op.targets.map(target => ({ scope: target.scope, file: target.file })),
            files: op.targets.map(target => `${target.scope}:${target.file}`),
            flags: op.targets.map(target => ({ scope: target.scope, file: target.file, patch: target.patch })),
          },
        };
      } catch (err) {
        return failureResult(err, await rollbackOperation({ modified, stores }));
      }
    }

    if (!op.create || typeof op.create !== 'object') return { ok: false, error: `${op.kind} requires a created entry` };
    const create = op.create;
    if (!SCOPES.includes(create.scope)) return { ok: false, error: `invalid create scope: ${String(create.scope)}` };
    if (!stores[create.scope]) return { ok: false, error: `store not available for create scope: ${create.scope}` };
    if (!isSafeMemoryFile(create.file)) return { ok: false, error: `invalid create file: ${String(create.file)}` };
    if (isAlwaysOnFile(create.file)) return { ok: false, error: `always-on rules cannot be generated: ${create.file}` };
    if (!create.meta || typeof create.meta !== 'object') return { ok: false, error: 'created entry metadata is required' };
    const expectedName = create.file.replace(/\.md$/, '');
    if (create.meta.name !== expectedName) return { ok: false, error: `created name must match file name: ${create.file}` };
    if (create.meta.layer !== 'on-file') return { ok: false, error: 'consolidation entries must be on-file' };
    if (isMetaTrue(create.meta.inferred) && create.meta.layer === 'always-on') return { ok: false, error: 'inferred entries cannot be always-on' };
    const content = renderMemoryFile(create.meta, create.body);
    const validation = validateMemoryMeta(create.meta, { scope: create.scope, file: create.file });
    if (!validation.ok) return { ok: false, error: `created entry is invalid: ${validation.errors.join('; ')}` };
    const secret = findCredential(content);
    if (secret) return { ok: false, error: `credential-like content detected in generated entry: ${create.file}` };

    let exists = true;
    try {
      await stores[create.scope].readFile(create.file);
    } catch (err) {
      if (err && err.code === 'MEMORY_NOT_FOUND') exists = false;
      else throw err;
    }
    if (exists) return { ok: false, skipped: { reason: 'exists', scope: create.scope, file: create.file } };

    const modified = [];
    let created;
    try {
      const createdEntry = await stores[create.scope].createFile(create.file, content);
      created = { scope: create.scope, file: create.file, revision: createdEntry.revision };
      for (const target of op.targets) {
        const original = target._entry.content;
        const archived = await stores[target.scope].archiveEntry(target.file, {
          supersededBy: create.meta.name,
          reason: op.kind,
          expectedRevision: target.revision,
        });
        modified.push({ target, original, revision: archived.revision });
      }
      return {
        ok: true,
        applied: {
          kind: op.kind,
          scope: op.scope,
          targets: op.targets.map(target => ({ scope: target.scope, file: target.file })),
          files: [
            ...op.targets.map(target => `${target.scope}:${target.file}`),
            `${create.scope}:${create.file}`,
          ],
          created: `${create.scope}:${create.file}`,
          archived: op.targets.map(target => `${target.scope}:${target.file}`),
        },
      };
    } catch (err) {
      return failureResult(err, await rollbackOperation({ created, modified, stores }));
    }
  } catch (err) {
    if (err && err.code === 'MEMORY_STALE') return { ok: false, skipped: { reason: 'stale', message: err.message } };
    if (err && err.code === 'MEMORY_NOT_FOUND') return { ok: false, skipped: { reason: 'not_found', message: err.message } };
    return { ok: false, error: err?.message ?? String(err) };
  }
}
