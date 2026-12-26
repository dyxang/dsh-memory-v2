// Always-on budget accounting. Prompt rendering lives in src/agent-view.js.

function normalizeLines(lines) {
  return (Array.isArray(lines) ? lines : []).map(line => String(line ?? '').trim()).filter(Boolean);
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
