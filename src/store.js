// File-backed memory store for one scope root: CRUD, line edits, trash, backup and index rebuild.

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  MEMORY_INDEX_NAME,
  ALWAYS_ON_FILE,
  SCOPES,
  STATUSES,
  isMemoryIndexName,
} from './constants.js';
import {
  parseMemoryFile,
  renderMemoryFile,
  validateMemoryMeta,
  today,
  formatIndexLine,
  isTag,
  nonEmptyLines,
  rulesFromBody,
} from './format.js';
import { isSafeMemoryFile, resolveMemoryPath, isPathInside } from './paths.js';
import { withRootLock, atomicWriteFile, ensureDir } from './fs.js';
import { memoryError } from './errors.js';

export function revisionOf(content) {
  return crypto.createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex').slice(0, 32);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function compactTimestamp(date = new Date()) {
  return (
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  );
}

function isSafeBatchName(batch) {
  return (
    typeof batch === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(batch) &&
    !batch.includes('..')
  );
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export class MemoryStore {
  constructor({ rootDir, scope, sessionId } = {}) {
    if (typeof rootDir !== 'string' || !rootDir.trim()) {
      throw memoryError('MEMORY_ARGUMENT', 'rootDir is required');
    }
    if (!SCOPES.includes(scope)) {
      throw memoryError('MEMORY_ARGUMENT', `invalid scope: ${String(scope)}`);
    }
    this.rootDir = path.resolve(rootDir);
    this.scope = scope;
    this.sessionId = sessionId;
  }

  _buildEntry(file, content, mtimeMs, filePath) {
    const parsed = parseMemoryFile(content);
    const errors = [...parsed.errors];
    if (parsed.hasFrontmatter) {
      errors.push(...validateMemoryMeta(parsed.meta, { scope: this.scope, file }).errors);
    }
    return {
      file,
      filePath,
      content,
      meta: parsed.meta,
      body: parsed.body,
      revision: revisionOf(content),
      valid: parsed.hasFrontmatter && errors.length === 0,
      errors,
      mtimeMs: mtimeMs ?? 0,
    };
  }

  // Resolve a direct child through symlinks and require the real target to stay inside the root.
  async _resolveContainedPath(file, filePath) {
    let realRoot;
    try {
      realRoot = await fs.realpath(this.rootDir);
    } catch (err) {
      if (err && err.code === 'ENOENT') throw memoryError('MEMORY_NOT_FOUND', `memory not found: ${file}`);
      throw err;
    }
    let realTarget;
    try {
      realTarget = await fs.realpath(filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') throw memoryError('MEMORY_NOT_FOUND', `memory not found: ${file}`);
      if (err && (err.code === 'ELOOP' || err.code === 'ENOTDIR')) {
        throw memoryError('MEMORY_ARGUMENT', `unsafe memory path: ${file}`);
      }
      throw err;
    }
    if (!isPathInside(realRoot, realTarget)) {
      throw memoryError('MEMORY_ARGUMENT', `memory path escapes root: ${file}`);
    }
    return realTarget;
  }

  async _readEntryUnlocked(file) {
    if (!isSafeMemoryFile(file)) throw memoryError('MEMORY_ARGUMENT', `invalid memory file: ${String(file)}`);
    const filePath = resolveMemoryPath(this.rootDir, file);
    const realPath = await this._resolveContainedPath(file, filePath);
    let content;
    let stat;
    try {
      [content, stat] = await Promise.all([fs.readFile(realPath, 'utf8'), fs.stat(realPath)]);
    } catch (err) {
      if (err && err.code === 'ENOENT') throw memoryError('MEMORY_NOT_FOUND', `memory not found: ${file}`);
      throw err;
    }
    if (!stat.isFile()) throw memoryError('MEMORY_NOT_FOUND', `memory not found: ${file}`);
    return this._buildEntry(file, content, stat.mtimeMs, filePath);
  }

  async _readIndexUnlocked() {
    const indexPath = path.join(this.rootDir, MEMORY_INDEX_NAME);
    let realPath;
    try {
      realPath = await this._resolveContainedPath(MEMORY_INDEX_NAME, indexPath);
    } catch (err) {
      if (err && err.code === 'MEMORY_NOT_FOUND') return '';
      throw err;
    }
    try {
      return await fs.readFile(realPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return '';
      throw err;
    }
  }

  _assertEditable(entry, file) {
    if (!entry.meta || Object.keys(entry.meta).length === 0) {
      throw memoryError('MEMORY_INVALID', `memory has no frontmatter: ${file}`);
    }
  }

  async _scanEntriesUnlocked({ includeInvalid = false } = {}) {
    let dirents;
    try {
      dirents = await fs.readdir(this.rootDir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
    const names = dirents
      .filter(
        dirent =>
          dirent.isFile() &&
          !dirent.name.startsWith('.') &&
          dirent.name.endsWith('.md') &&
          !isMemoryIndexName(dirent.name),
      )
      .map(dirent => dirent.name)
      .sort(compareStrings);
    const entries = [];
    for (const file of names) {
      const filePath = path.join(this.rootDir, file);
      let realPath;
      try {
        realPath = await this._resolveContainedPath(file, filePath);
      } catch (err) {
        if (err && (err.code === 'MEMORY_NOT_FOUND' || err.code === 'MEMORY_ARGUMENT')) continue;
        throw err;
      }
      let content;
      let stat;
      try {
        [content, stat] = await Promise.all([fs.readFile(realPath, 'utf8'), fs.stat(realPath)]);
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }
      if (!stat.isFile()) continue;
      const entry = this._buildEntry(file, content, stat.mtimeMs, filePath);
      if (!includeInvalid && (!entry.valid || entry.meta.status !== 'active')) continue;
      entries.push(entry);
    }
    return entries;
  }

  _buildIndexContent(entries) {
    const onFile = entries
      .filter(
        entry =>
          entry.valid &&
          entry.meta.status === 'active' &&
          entry.meta.layer === 'on-file' &&
          entry.file !== ALWAYS_ON_FILE,
      )
      .sort((a, b) => {
        const ua = String(a.meta.updated ?? '');
        const ub = String(b.meta.updated ?? '');
        if (ua !== ub) return ua < ub ? 1 : -1;
        return compareStrings(a.file, b.file);
      });
    if (onFile.length === 0) return '';
    const lines = onFile.map(entry =>
      formatIndexLine({
        file: entry.file,
        title: entry.meta.title,
        description: entry.meta.description,
        tags: entry.meta.tags,
      }),
    );
    return `${lines.join('\n')}\n`;
  }

  async ensureRoot() {
    return withRootLock(this.rootDir, async () => {
      await ensureDir(this.rootDir);
      return this.rootDir;
    });
  }

  async readIndex() {
    return withRootLock(this.rootDir, () => this._readIndexUnlocked());
  }

  async readIndexLines() {
    return nonEmptyLines(await this.readIndex());
  }

  async reconcileIndex() {
    return withRootLock(this.rootDir, async () => {
      const entries = await this._scanEntriesUnlocked({ includeInvalid: true });
      const content = this._buildIndexContent(entries);
      const current = await this._readIndexUnlocked();
      const changed = current !== content;
      if (changed) {
        await ensureDir(this.rootDir);
        await atomicWriteFile(path.join(this.rootDir, MEMORY_INDEX_NAME), content);
      }
      return { changed, content };
    });
  }

  async listEntries({ includeInvalid = false } = {}) {
    return withRootLock(this.rootDir, () => this._scanEntriesUnlocked({ includeInvalid }));
  }

  async readFile(file) {
    return withRootLock(this.rootDir, () => this._readEntryUnlocked(file));
  }

  async writeFile(file, content, { expectedRevision } = {}) {
    if (!isSafeMemoryFile(file)) throw memoryError('MEMORY_ARGUMENT', `invalid memory file: ${String(file)}`);
    if (typeof content !== 'string') throw memoryError('MEMORY_ARGUMENT', 'content must be a string');
    return withRootLock(this.rootDir, async () => {
      const filePath = resolveMemoryPath(this.rootDir, file);
      let currentRevision = null;
      try {
        const realPath = await this._resolveContainedPath(file, filePath);
        currentRevision = revisionOf(await fs.readFile(realPath, 'utf8'));
      } catch (err) {
        if (!err || err.code !== 'MEMORY_NOT_FOUND') throw err;
      }
      if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== currentRevision) {
        throw memoryError('MEMORY_STALE', `memory changed since read: ${file}`);
      }
      await ensureDir(this.rootDir);
      await atomicWriteFile(filePath, content);
      const stat = await fs.stat(filePath);
      return this._buildEntry(file, content, stat.mtimeMs, filePath);
    });
  }

  // Create a brand-new memory file atomically; fail if the name is taken so two
  // consolidation runs cannot silently overwrite each other's generated entry.
  async createFile(file, content) {
    if (!isSafeMemoryFile(file)) throw memoryError('MEMORY_ARGUMENT', `invalid memory file: ${String(file)}`);
    if (typeof content !== 'string') throw memoryError('MEMORY_ARGUMENT', 'content must be a string');
    return withRootLock(this.rootDir, async () => {
      const filePath = resolveMemoryPath(this.rootDir, file);
      let exists = false;
      try {
        await this._resolveContainedPath(file, filePath);
        exists = true;
      } catch (err) {
        if (!err || err.code !== 'MEMORY_NOT_FOUND') throw err;
      }
      if (exists) throw memoryError('MEMORY_EXISTS', `memory already exists: ${file}`);
      await ensureDir(this.rootDir);
      await atomicWriteFile(filePath, content);
      const stat = await fs.stat(filePath);
      return this._buildEntry(file, content, stat.mtimeMs, filePath);
    });
  }

  // Remove a generated file without using the trash, for rollback of a failed
  // create in a multi-file consolidation operation. User deletion still goes through trash.
  async removeFile(file, { expectedRevision } = {}) {
    if (!isSafeMemoryFile(file)) throw memoryError('MEMORY_ARGUMENT', `invalid memory file: ${String(file)}`);
    return withRootLock(this.rootDir, async () => {
      const entry = await this._readEntryUnlocked(file);
      if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== entry.revision) {
        throw memoryError('MEMORY_STALE', `memory changed since read: ${file}`);
      }
      await fs.unlink(entry.filePath);
      return { file };
    });
  }

  // Patch optional metadata fields while preserving the body and every other field.
  async patchMeta(file, patch = {}, expectedRevision) {
    if (!isSafeMemoryFile(file)) throw memoryError('MEMORY_ARGUMENT', `invalid memory file: ${String(file)}`);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw memoryError('MEMORY_ARGUMENT', 'patch must be an object');
    }
    return withRootLock(this.rootDir, async () => {
      const entry = await this._readEntryUnlocked(file);
      if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== entry.revision) {
        throw memoryError('MEMORY_STALE', `memory changed since read: ${file}`);
      }
      this._assertEditable(entry, file);
      const meta = { ...entry.meta, ...patch, updated: today() };
      const content = renderMemoryFile(meta, entry.body);
      const filePath = resolveMemoryPath(this.rootDir, file);
      await atomicWriteFile(filePath, content);
      const stat = await fs.stat(filePath);
      return this._buildEntry(file, content, stat.mtimeMs, filePath);
    });
  }

  // Tombstone an original after consolidation. The file stays in place so links,
  // paths and rollback work; status invalid takes it out of retrieval and index.
  async archiveEntry(file, { supersededBy, reason, expectedRevision } = {}) {
    return withRootLock(this.rootDir, async () => {
      const entry = await this._readEntryUnlocked(file);
      if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== entry.revision) {
        throw memoryError('MEMORY_STALE', `memory changed since read: ${file}`);
      }
      this._assertEditable(entry, file);
      const meta = {
        ...entry.meta,
        status: 'invalid',
        archived_at: today(),
        ...(supersededBy ? { superseded_by: supersededBy } : {}),
        ...(reason ? { archived_reason: reason } : {}),
        updated: today(),
      };
      const content = renderMemoryFile(meta, entry.body);
      const filePath = resolveMemoryPath(this.rootDir, file);
      await atomicWriteFile(filePath, content);
      const stat = await fs.stat(filePath);
      return this._buildEntry(file, content, stat.mtimeMs, filePath);
    });
  }

  async updateFile(file, changes = {}) {
    const { body, title, description, tags, expectedRevision } = changes ?? {};
    if (!isSafeMemoryFile(file)) throw memoryError('MEMORY_ARGUMENT', `invalid memory file: ${String(file)}`);
    if (title !== undefined) {
      if (typeof title !== 'string' || title.trim() === '' || /[\r\n]/.test(title)) {
        throw memoryError('MEMORY_ARGUMENT', 'title must be a non-empty single line');
      }
    }
    if (description !== undefined) {
      if (typeof description !== 'string' || description.trim() === '' || /[\r\n]/.test(description)) {
        throw memoryError('MEMORY_ARGUMENT', 'description must be a non-empty single line');
      }
    }
    if (tags !== undefined) {
      if (!Array.isArray(tags) || tags.length === 0) {
        throw memoryError('MEMORY_ARGUMENT', 'tags must be a non-empty array');
      }
      const seen = new Set();
      for (const tag of tags) {
        if (typeof tag !== 'string' || !isTag(tag)) {
          throw memoryError('MEMORY_ARGUMENT', `invalid tag: ${JSON.stringify(tag)}`);
        }
        if (seen.has(tag)) throw memoryError('MEMORY_ARGUMENT', `duplicate tag: ${tag}`);
        seen.add(tag);
      }
    }
    if (body !== undefined && typeof body !== 'string') {
      throw memoryError('MEMORY_ARGUMENT', 'body must be a string');
    }

    return withRootLock(this.rootDir, async () => {
      const entry = await this._readEntryUnlocked(file);
      if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== entry.revision) {
        throw memoryError('MEMORY_STALE', `memory changed since read: ${file}`);
      }
      this._assertEditable(entry, file);
      const meta = { ...entry.meta };
      if (title !== undefined) meta.title = title.trim();
      if (description !== undefined) meta.description = description.trim();
      if (tags !== undefined) meta.tags = [...tags];
      meta.updated = today();
      const nextBody = body !== undefined ? body : entry.body;
      const content = renderMemoryFile(meta, nextBody);
      const filePath = resolveMemoryPath(this.rootDir, file);
      await atomicWriteFile(filePath, content);
      const stat = await fs.stat(filePath);
      return this._buildEntry(file, content, stat.mtimeMs, filePath);
    });
  }

  async deleteLine(file, lineIndex, expectedRevision) {
    if (!Number.isInteger(lineIndex) || lineIndex < 0) {
      throw memoryError('MEMORY_ARGUMENT', 'lineIndex must be a non-negative integer');
    }
    if (!isSafeMemoryFile(file)) throw memoryError('MEMORY_ARGUMENT', `invalid memory file: ${String(file)}`);
    return withRootLock(this.rootDir, async () => {
      const entry = await this._readEntryUnlocked(file);
      if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== entry.revision) {
        throw memoryError('MEMORY_STALE', `memory changed since read: ${file}`);
      }
      this._assertEditable(entry, file);
      const lines = entry.body === '' ? [] : entry.body.split('\n');
      if (lineIndex >= lines.length) {
        throw memoryError('MEMORY_ARGUMENT', `line index out of range: ${lineIndex}`);
      }
      const nextLines = lines.slice();
      nextLines.splice(lineIndex, 1);
      const meta = { ...entry.meta, updated: today() };
      const content = renderMemoryFile(meta, nextLines.join('\n'));
      const filePath = resolveMemoryPath(this.rootDir, file);
      await atomicWriteFile(filePath, content);
      const stat = await fs.stat(filePath);
      return this._buildEntry(file, content, stat.mtimeMs, filePath);
    });
  }

  async setStatus(file, status, expectedRevision) {
    if (!STATUSES.includes(status)) {
      throw memoryError('MEMORY_ARGUMENT', `invalid status: ${String(status)}`);
    }
    if (!isSafeMemoryFile(file)) throw memoryError('MEMORY_ARGUMENT', `invalid memory file: ${String(file)}`);
    return withRootLock(this.rootDir, async () => {
      const entry = await this._readEntryUnlocked(file);
      if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== entry.revision) {
        throw memoryError('MEMORY_STALE', `memory changed since read: ${file}`);
      }
      this._assertEditable(entry, file);
      const meta = { ...entry.meta, status, updated: today() };
      // Restoring a discarded or archived memory clears the tombstone markers.
      if (status === 'active') {
        delete meta.archived_at;
        delete meta.archived_reason;
        delete meta.superseded_by;
      }
      const content = renderMemoryFile(meta, entry.body);
      const filePath = resolveMemoryPath(this.rootDir, file);
      await atomicWriteFile(filePath, content);
      const stat = await fs.stat(filePath);
      return this._buildEntry(file, content, stat.mtimeMs, filePath);
    });
  }

  async deleteToTrash(file) {
    if (!isSafeMemoryFile(file)) throw memoryError('MEMORY_ARGUMENT', `invalid memory file: ${String(file)}`);
    return withRootLock(this.rootDir, async () => {
      const source = resolveMemoryPath(this.rootDir, file);
      let stat;
      try {
        stat = await fs.stat(source);
      } catch (err) {
        if (err && err.code === 'ENOENT') throw memoryError('MEMORY_NOT_FOUND', `memory not found: ${file}`);
        throw err;
      }
      if (!stat.isFile()) throw memoryError('MEMORY_NOT_FOUND', `memory not found: ${file}`);
      const batch = compactTimestamp();
      const batchDir = path.join(this.rootDir, '.trash', batch);
      const target = path.join(batchDir, file);
      let conflict = false;
      try {
        await fs.stat(target);
        conflict = true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (conflict) {
        throw memoryError('MEMORY_TRASH_CONFLICT', `trash already contains ${file} in batch ${batch}`);
      }
      await ensureDir(batchDir);
      await fs.rename(source, target);
      return { batch, file };
    });
  }

  async listTrash() {
    return withRootLock(this.rootDir, async () => {
      const trashDir = path.join(this.rootDir, '.trash');
      let batchDirs;
      try {
        batchDirs = await fs.readdir(trashDir, { withFileTypes: true });
      } catch (err) {
        if (err && err.code === 'ENOENT') return [];
        throw err;
      }
      const batches = batchDirs
        .filter(dirent => dirent.isDirectory() && !dirent.name.startsWith('.'))
        .map(dirent => dirent.name)
        .sort((a, b) => compareStrings(b, a));
      const result = [];
      for (const batch of batches) {
        const batchDir = path.join(trashDir, batch);
        let dirents;
        try {
          dirents = await fs.readdir(batchDir, { withFileTypes: true });
        } catch {
          continue;
        }
        const names = dirents
          .filter(dirent => dirent.isFile() && !dirent.name.startsWith('.') && dirent.name.endsWith('.md'))
          .map(dirent => dirent.name)
          .sort(compareStrings);
        const files = [];
        for (const file of names) {
          const filePath = path.join(batchDir, file);
          try {
            const [content, stat] = await Promise.all([fs.readFile(filePath, 'utf8'), fs.stat(filePath)]);
            const parsed = parseMemoryFile(content);
            const item = { file, content, mtimeMs: stat.mtimeMs };
            if (parsed.hasFrontmatter) item.meta = parsed.meta;
            files.push(item);
          } catch {
            // skip unreadable trash entries
          }
        }
        result.push({ batch, files });
      }
      return result;
    });
  }

  async restoreTrash(batch, file) {
    if (!isSafeBatchName(batch)) throw memoryError('MEMORY_ARGUMENT', `invalid trash batch: ${String(batch)}`);
    if (!isSafeMemoryFile(file)) throw memoryError('MEMORY_ARGUMENT', `invalid memory file: ${String(file)}`);
    return withRootLock(this.rootDir, async () => {
      const batchDir = path.join(this.rootDir, '.trash', batch);
      const source = path.join(batchDir, file);
      let stat;
      try {
        stat = await fs.stat(source);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          throw memoryError('MEMORY_NOT_FOUND', `trash entry not found: ${batch}/${file}`);
        }
        throw err;
      }
      if (!stat.isFile()) throw memoryError('MEMORY_NOT_FOUND', `trash entry not found: ${batch}/${file}`);
      const target = resolveMemoryPath(this.rootDir, file);
      let exists = false;
      try {
        await fs.stat(target);
        exists = true;
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (exists) throw memoryError('MEMORY_EXISTS', `memory already exists: ${file}`);
      await ensureDir(this.rootDir);
      await fs.rename(source, target);
      try {
        const left = await fs.readdir(batchDir);
        if (left.length === 0) await fs.rmdir(batchDir);
      } catch {
        // leave non-empty or concurrently modified batch directory alone
      }
      return { batch, file };
    });
  }

  async emptyTrash(batch) {
    return withRootLock(this.rootDir, async () => {
      const trashDir = path.join(this.rootDir, '.trash');
      if (batch !== undefined && batch !== null) {
        if (!isSafeBatchName(batch)) {
          throw memoryError('MEMORY_ARGUMENT', `invalid trash batch: ${String(batch)}`);
        }
        const batchDir = path.join(trashDir, batch);
        let exists = false;
        try {
          await fs.stat(batchDir);
          exists = true;
        } catch (err) {
          if (!err || err.code !== 'ENOENT') throw err;
        }
        if (!exists) return { batches: [] };
        await fs.rm(batchDir, { recursive: true, force: true });
        return { batches: [batch] };
      }
      let names = [];
      try {
        names = await fs.readdir(trashDir);
      } catch (err) {
        if (err && err.code === 'ENOENT') return { batches: [] };
        throw err;
      }
      await fs.rm(trashDir, { recursive: true, force: true });
      return { batches: names.sort(compareStrings) };
    });
  }

  // Copy every non-hidden direct file in the root into <root>/.backup/<timestamp>-<label>/.
  async backup(label = 'backup') {
    return withRootLock(this.rootDir, async () => {
      const stamp = compactTimestamp();
      const safeLabel =
        String(label ?? '')
          .trim()
          .replace(/[^A-Za-z0-9._-]+/g, '-')
          .replace(/^[-.]+|[-.]+$/g, '') || 'backup';
      const backupDir = path.join(this.rootDir, '.backup', `${stamp}-${safeLabel}`);
      await ensureDir(backupDir);
      let dirents = [];
      try {
        dirents = await fs.readdir(this.rootDir, { withFileTypes: true });
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      for (const dirent of dirents) {
        if (!dirent.isFile() || dirent.name.startsWith('.')) continue;
        await fs.copyFile(path.join(this.rootDir, dirent.name), path.join(backupDir, dirent.name));
      }
      return backupDir;
    });
  }

  async alwaysOnRules() {
    return withRootLock(this.rootDir, async () => {
      let entry;
      try {
        entry = await this._readEntryUnlocked(ALWAYS_ON_FILE);
      } catch (err) {
        if (err && err.code === 'MEMORY_NOT_FOUND') return [];
        throw err;
      }
      if (!entry.valid || entry.meta.status !== 'active') return [];
      return rulesFromBody(entry.body);
    });
  }

  async usage() {
    return withRootLock(this.rootDir, async () => {
      const entries = await this._scanEntriesUnlocked({ includeInvalid: true });
      const alwaysOnEntry = entries.find(entry => entry.file === ALWAYS_ON_FILE);
      let rules = [];
      if (alwaysOnEntry && alwaysOnEntry.valid && alwaysOnEntry.meta.status === 'active') {
        rules = rulesFromBody(alwaysOnEntry.body);
      }
      const alwaysOnChars = rules.reduce((sum, line) => sum + line.length, 0);
      const indexText = await this._readIndexUnlocked();
      const indexLines = nonEmptyLines(indexText);
      const indexChars = indexLines.reduce((sum, line) => sum + line.length, 0);
      const activeOnFile = entries.filter(
        entry =>
          entry.valid &&
          entry.meta.status === 'active' &&
          entry.meta.layer === 'on-file' &&
          entry.file !== ALWAYS_ON_FILE,
      ).length;
      return {
        alwaysOn: { lines: rules.length, chars: alwaysOnChars },
        index: { lines: indexLines.length, chars: indexChars },
        activeOnFile,
      };
    });
  }
}
