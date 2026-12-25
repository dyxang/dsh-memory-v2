// Prompt view rendering with per-scope always-on budgets and a merged index budget.

import { DEFAULT_LIMITS } from './constants.js';

function normalizeLines(lines) {
  return (Array.isArray(lines) ? lines : []).map(line => String(line ?? '').trim()).filter(Boolean);
}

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

function resolveBudget(limits) {
  const lineLimit = Number.isFinite(limits?.lines) ? limits.lines : Infinity;
  const charLimit = Number.isFinite(limits?.chars) ? limits.chars : Infinity;
  return { lineLimit, charLimit };
}

// lines is an array of rules; limits is the scope-level { lines, chars } budget.
export function alwaysOnUsage(lines, limits = {}) {
  const clean = normalizeLines(lines);
  const chars = clean.reduce((sum, line) => sum + line.length, 0);
  const { lineLimit, charLimit } = resolveBudget(limits);
  return {
    lines: clean.length,
    chars,
    lineLimit,
    charLimit,
    overBudget: clean.length > lineLimit || chars > charLimit,
  };
}

function truncateLines(lines, limits) {
  const { lineLimit, charLimit } = resolveBudget(limits);
  const kept = [];
  let chars = 0;
  for (const line of lines) {
    if (kept.length + 1 > lineLimit) break;
    if (chars + line.length > charLimit) break;
    kept.push(line);
    chars += line.length;
  }
  return { kept, omitted: lines.length - kept.length };
}

function ruleHint(omitted, budget) {
  return `_(${omitted} more rule${omitted === 1 ? '' : 's'} truncated to fit budget ${budget.lines} lines / ${budget.chars} chars)_`;
}

function indexHint(omitted, budget) {
  return `_(${omitted} more index entr${omitted === 1 ? 'y' : 'ies'} truncated to fit budget ${budget.lines} lines / ${budget.chars} chars)_`;
}

export function formatPromptView({
  user = {},
  project = {},
  limits = DEFAULT_LIMITS,
  includeRules = true,
  includeIndex = true,
} = {}) {
  const lim = mergeLimits(limits);
  const showRules = includeRules !== false;
  const showIndex = includeIndex !== false;
  const out = [];

  if (showRules) {
    const userRules = normalizeLines(user.alwaysOnRules);
    const projectRules = normalizeLines(project.alwaysOnRules);
    const userTrunc = truncateLines(userRules, lim.alwaysOn.user);
    const projectTrunc = truncateLines(projectRules, lim.alwaysOn.project);
    out.push('## Always on — how you work');
    out.push('');
    out.push('### User — all workspaces');
    out.push(...userTrunc.kept);
    if (userTrunc.omitted > 0) out.push(ruleHint(userTrunc.omitted, lim.alwaysOn.user));
    out.push('');
    out.push('### This workspace');
    out.push(...projectTrunc.kept);
    if (projectTrunc.omitted > 0) out.push(ruleHint(projectTrunc.omitted, lim.alwaysOn.project));
  }

  if (showIndex) {
    if (out.length > 0) out.push('');
    const userIndex = normalizeLines(user.indexLines).map(line => `[user] ${line}`);
    const projectIndex = normalizeLines(project.indexLines);
    const indexTrunc = truncateLines([...userIndex, ...projectIndex], lim.index);
    out.push('## On file — read a body when its topic comes up');
    out.push(...indexTrunc.kept);
    if (indexTrunc.omitted > 0) out.push(indexHint(indexTrunc.omitted, lim.index));
  }

  return out.join('\n');
}
