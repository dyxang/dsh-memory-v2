// Conservative credential scan for consolidation output. It only blocks the
// derived entry; the original memory stays untouched, so a false positive is safe.

const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  /\b(?:api[_-]?key|password|passwd|secret|access[_-]?token)\s*[:=]\s*['"]?[A-Za-z0-9_./+=-]{12,}/i,
];

export function findCredential(text) {
  const value = String(text ?? '');
  for (const pattern of PATTERNS) {
    const match = value.match(pattern);
    if (match) return match[0];
  }
  return null;
}
