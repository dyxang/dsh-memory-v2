// Filesystem primitives: per-root in-process lock, atomic writes, directory creation.

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const lockTails = new Map();

// Serialize async tasks per resolved root directory within this process.
export async function withRootLock(rootDir, task) {
  if (typeof task !== 'function') throw new TypeError('withRootLock requires a task function');
  const key = path.resolve(String(rootDir ?? ''));
  const previous = lockTails.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  lockTails.set(key, tail);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (lockTails.get(key) === tail) lockTails.delete(key);
  }
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

// Write to a temp file in the same directory, fsync, then rename into place.
export async function atomicWriteFile(filePath, data) {
  const dir = path.dirname(filePath);
  await ensureDir(dir);
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let handle = null;
  try {
    handle = await fs.open(tmp, 'w');
    await handle.writeFile(data, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmp, filePath);
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close failure while cleaning up
      }
    }
    try {
      await fs.unlink(tmp);
    } catch {
      // temp file may not exist
    }
    throw err;
  }
  return filePath;
}
