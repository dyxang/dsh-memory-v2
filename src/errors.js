// Error helper shared by core modules; callers branch on err.code.

export function memoryError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function isMemoryError(err, code) {
  return Boolean(err && err.code === code);
}
