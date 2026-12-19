import { closeSync, openSync, readSync, realpathSync, readdirSync, statSync, lstatSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, win32 } from 'node:path';
import type { HarnessAdapter } from '../adapters/contract.js';
import { workspaceHint } from '../adapters/transcript.js';
import { lines } from '../adapters/contract.js';
import { readSegment } from './sources.js';

export function resolvedOwner(candidate: string | null) {
  if (!candidate || !isAbsolute(candidate)) return null;
  try {
    return realpathSync.native(candidate);
  } catch {
    return null;
  }
}

// realpath can preserve a case alias on DrvFS. Only substitute a directory entry's
// spelling when enumeration is unambiguous and both names have a usable directory ID.
function matchingDirectoryIds(a: string, b: string) {
  try {
    const left = statSync(a, { bigint: true });
    const right = statSync(b, { bigint: true });
    return left.isDirectory() && right.isDirectory() && left.dev > 0n && left.ino > 0n &&
      left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
}

function directorySpelling(path: string): string {
  const parent = dirname(path);
  if (parent === path) return path;
  const base = directorySpelling(parent);
  const name = basename(path);
  try {
    const entries = readdirSync(base);
    if (entries.includes(name)) return join(base, name);
    const matches = entries.filter(entry => entry.toLowerCase() === name.toLowerCase());
    if (matches.length === 1) {
      const entry = join(base, matches[0]);
      if (matchingDirectoryIds(path, entry)) return entry;
    }
  } catch {
    // Inaccessible parents or unavailable identities do not establish an alias.
  }
  return join(base, name);
}

export function sameDirectory(a: string, b: string) {
  return a === b || (a.toLowerCase() === b.toLowerCase() && matchingDirectoryIds(a, b) &&
    directorySpelling(a) === directorySpelling(b));
}

export function sameWorkspace(candidate: string | null, workspace: string) {
  const owner = resolvedOwner(candidate);
  return owner !== null && sameDirectory(owner, workspace);
}

// A historical cwd may have disappeared. Resolve its surviving prefix before
// accepting a missing descendant, so a symlink crossing the boundary stays visible.
function historicalPath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    try {
      if (lstatSync(path, { throwIfNoEntry: false })) return null;
    } catch {
      return null;
    }
    const parent = dirname(path);
    const base = parent !== path && historicalPath(parent);
    return base ? join(base, basename(path)) : null;
  }
}

export function withinWorkspace(candidate: string, workspace: string) {
  if (candidate === workspace) return true;
  if (process.platform !== 'win32' && /^(?:[a-z]:[\\/]|\\\\)/i.test(workspace)) {
    if (!win32.isAbsolute(candidate)) return false;
    const rel = win32.relative(workspace, candidate);
    return rel !== '..' && !rel.startsWith('..' + win32.sep) && !win32.isAbsolute(rel);
  }
  if (!isAbsolute(candidate) || !isAbsolute(workspace)) return false;
  const base = historicalPath(workspace);
  let path = historicalPath(candidate);
  if (!base || !path) return false;
  for (;;) {
    if (sameDirectory(path, base)) return true;
    const parent = dirname(path);
    if (parent === path) return false;
    path = parent;
  }
}

// Inspect complete lines only, stopping as soon as the adapter has an owner.
// zstd positions and evidence always refer to decompressed bytes.
export function fileProject(adapter: HarnessAdapter, file: string): string | null {
  const firstPath = (bytes: Buffer) => {
    for (const { row } of (adapter.readLines ?? lines)(bytes)) {
      const path = workspaceHint(adapter.parse(row));
      if (path) return path;
    }
    return null;
  };
  if (/\.zstd?$/.test(file)) return firstPath(readSegment(file));
  const fd = openSync(file, 'r');
  try {
    // Keep fragments of a split line until its newline arrives. Rejoining
    // the whole prefix on every read is quadratic for large tool outputs.
    const pending: Buffer[] = [];
    for (;;) {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      const n = readSync(fd, chunk);
      if (!n) return null;
      const bytes = chunk.subarray(0, n);
      const end = bytes.lastIndexOf(10) + 1;
      if (!end) {
        pending.push(bytes);
        continue;
      }
      const complete = bytes.subarray(0, end);
      const path = firstPath(pending.length ? Buffer.concat([...pending, complete]) : complete);
      if (path) return path;
      pending.length = 0;
      if (end < n) pending.push(bytes.subarray(end));
    }
  } finally {
    closeSync(fd);
  }
}
