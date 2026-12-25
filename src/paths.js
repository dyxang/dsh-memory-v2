// Storage root and memory path resolution with containment checks.

import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { ALWAYS_ON_FILE, isMemoryIndexName } from './constants.js';
import { slugify } from './format.js';
import { memoryError } from './errors.js';

function homeDir(env) {
  const home = env?.HOME || env?.USERPROFILE;
  return typeof home === 'string' && home.trim() ? home.trim() : os.homedir();
}

function expandHome(value, home) {
  if (value === '~') return home;
  if (value.startsWith('~/')) return path.join(home, value.slice(2));
  return value;
}

// config.storageRoot > $DSH_HOME/memories > ~/.dsh/memories
export function resolveStorageRoot(config = {}, env = process.env) {
  const home = homeDir(env);
  const configured = typeof config?.storageRoot === 'string' ? config.storageRoot.trim() : '';
  if (configured) return path.resolve(expandHome(configured, home));
  const dshHome = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (dshHome) return path.resolve(expandHome(dshHome, home), 'memories');
  return path.resolve(home, '.dsh', 'memories');
}

export function resolveUserMemoryRoot({ storageRoot } = {}) {
  if (typeof storageRoot !== 'string' || !storageRoot.trim()) {
    throw memoryError('MEMORY_ARGUMENT', 'storageRoot is required');
  }
  return path.join(path.resolve(storageRoot), 'user', 'memory');
}

function safeSegment(value) {
  const cleaned = String(value ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned || 'workspace';
}

// workspaceId wins: projects/project-<id>/memory; otherwise projects/<dirname-slug>-<sha256(cwd)[0..16]>/memory.
export function resolveProjectMemoryRoot({ storageRoot, workspacePath, workspaceId } = {}) {
  if (typeof storageRoot !== 'string' || !storageRoot.trim()) {
    throw memoryError('MEMORY_ARGUMENT', 'storageRoot is required');
  }
  const root = path.resolve(storageRoot);
  let key;
  if (workspaceId !== undefined && workspaceId !== null && String(workspaceId).trim() !== '') {
    key = `project-${safeSegment(workspaceId)}`;
  } else {
    if (typeof workspacePath !== 'string' || !workspacePath.trim()) {
      throw memoryError('MEMORY_ARGUMENT', 'workspaceId or workspacePath is required');
    }
    const cwd = path.resolve(workspacePath);
    const slug = slugify(path.basename(cwd)) || 'workspace';
    const hash = crypto.createHash('sha256').update(cwd, 'utf8').digest('hex').slice(0, 16);
    key = `${slug}-${hash}`;
  }
  return path.join(root, 'projects', key, 'memory');
}

// Bare *.md file name, no separators or traversal, never MEMORY.md (any case), not hidden.
export function isSafeMemoryFile(file) {
  if (typeof file !== 'string') return false;
  if (file.length <= 3 || !file.endsWith('.md')) return false;
  if (isMemoryIndexName(file)) return false;
  if (file.startsWith('.') || file.startsWith(' ') || file.endsWith(' ')) return false;
  if (file.includes('/') || file.includes('\\') || file.includes('\0') || file.includes('..')) return false;
  if (path.basename(file) !== file) return false;
  return true;
}

// Join a bare file name under rootDir; reject any path that is not a direct child.
export function resolveMemoryPath(rootDir, file) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw memoryError('MEMORY_ARGUMENT', 'rootDir is required');
  }
  if (typeof file !== 'string' || file === '' || file !== file.trim()) {
    throw memoryError('MEMORY_ARGUMENT', `invalid memory file: ${String(file)}`);
  }
  if (
    file === '.' ||
    file === '..' ||
    file.startsWith('.') ||
    file.includes('/') ||
    file.includes('\\') ||
    file.includes('\0') ||
    file.includes('..') ||
    path.isAbsolute(file)
  ) {
    throw memoryError('MEMORY_ARGUMENT', `unsafe memory path: ${file}`);
  }
  const root = path.resolve(rootDir);
  const target = path.resolve(root, file);
  if (path.dirname(target) !== root || path.basename(target) !== file) {
    throw memoryError('MEMORY_ARGUMENT', `memory path escapes root: ${file}`);
  }
  return target;
}

export function isAlwaysOnFile(file) {
  return file === ALWAYS_ON_FILE;
}

export function isIndexFile(file) {
  return isMemoryIndexName(file);
}

// True when targetPath is strictly inside rootDir (not rootDir itself).
export function isPathInside(rootDir, targetPath) {
  if (typeof rootDir !== 'string' || typeof targetPath !== 'string') return false;
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
