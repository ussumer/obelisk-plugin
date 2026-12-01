import { closeSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep, win32 } from 'node:path';
import type { HarnessAdapter } from '../adapters/contract.js';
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

export function sameWorkspace(candidate: string | null, workspace: string) {
  const owner = resolvedOwner(candidate);
  return owner !== null && relative(owner, workspace) === '';
}

// After the session owner has matched exactly, commands may run in its subdirectories.
export function withinWorkspace(candidate: string, workspace: string) {
  if (candidate === workspace) return true;
  if (process.platform !== 'win32' && /^(?:[a-z]:[\\/]|\\\\)/i.test(workspace)) {
    if (!win32.isAbsolute(candidate)) return false;
    const rel = win32.relative(workspace, candidate);
    return rel !== '..' && !rel.startsWith('..' + win32.sep) && !win32.isAbsolute(rel);
  }
  if (!isAbsolute(candidate)) return false;
  const observed = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    } // Historical cwd can have been removed.
  };
  const rel = relative(observed(workspace), observed(candidate));
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

// Inspect complete lines only, stopping as soon as the adapter has an owner.
// zstd positions and evidence always refer to decompressed bytes.
export function fileProject(adapter: HarnessAdapter, file: string): string | null {
  const firstPath = (bytes: Buffer) => {
    for (const { row } of (adapter.readLines ?? lines)(bytes)) {
      const path = adapter.normalize(row).projectPath;
      if (path) return path;
    }
    return null;
  };
  if (/\.zstd?$/.test(file)) return firstPath(readSegment(file));
  const fd = openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let pending: Buffer = Buffer.alloc(0);
    for (;;) {
      const n = readSync(fd, chunk);
      if (!n) return null;
      const bytes = Buffer.concat([pending, chunk.subarray(0, n)]);
      const end = bytes.lastIndexOf(10) + 1;
      const path = firstPath(bytes.subarray(0, end));
      if (path) return path;
      pending = bytes.subarray(end);
    }
  } finally {
    closeSync(fd);
  }
}
