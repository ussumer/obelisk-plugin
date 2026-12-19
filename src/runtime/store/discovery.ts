import { statSync, type BigIntStats } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { HarnessAdapter } from '../adapters/contract.js';
import type { IndexUnit } from '../adapters/discovery.js';
import { select } from '../types.js';
import { matchesCursor, type Cursor } from './delta.js';
import type { WorkspaceCache } from './workspace-cache.js';

export interface ScanOptions {
  changedPaths?: readonly string[];
  force?: boolean;
}

export interface ImportOptions extends ScanOptions {
  warn?: (message: string) => void;
  workspace?: string;
  cache?: WorkspaceCache;
  scanCounts?: { files: number };
  earlierRoots?: readonly string[];
}

export function discoveryRoots(adapter: HarnessAdapter) {
  const key = 'OBELISK_' + adapter.id.toUpperCase() + '_ROOT';
  const single = process.env[key];
  const multiple = process.env[key + 'S'];
  const roots: unknown = single !== undefined ? [single]
    : multiple !== undefined ? JSON.parse(multiple)
    : adapter.defaultRoots();
  if (!Array.isArray(roots) || !roots.length || roots.some((r) => typeof r !== 'string' || !isAbsolute(r)))
    throw Error(`Expected absolute history roots in ${key} or a JSON array in ${key}S`);
  return { roots: [...new Set(roots.map((r) => resolve(r)))], explicit: single !== undefined || multiple !== undefined };
}

// Reconciliation can skip unchanged files before opening a transaction.
// A targeted scan reads only the requested checkpoints inside the file savepoint.
export function* planDiscovery(
  db: DatabaseSync, adapter: HarnessAdapter, root: string, options: ImportOptions,
): Generator<IndexUnit & { observed?: BigIntStats }> {
  const { warn = console.warn, workspace, cache, scanCounts, force } = options;
  const source = adapter.id;
  const changedPaths = options.changedPaths?.map((path) => resolve(root, path));
  const units = adapter.discover({
    root, changedPaths,
    reportIncompleteInventory({ path, error }) {
      if (!workspace) throw error;
      // An unreadable subtree might belong to another workspace.
      warn('Incomplete ' + source + ' inventory: ' + (path === root ? 'root unavailable' : 'unreadable entry'));
    },
  });
  const state = !force && !changedPaths && workspace && cache && !adapter.nativeRecords && {
    cursors: new Map(select<Cursor & { segment: string }>(db,
      'SELECT * FROM file_offsets WHERE root=? AND source=?').all(root, source).map((row) => [row.segment, row])),
    failed: new Set(db.prepare('SELECT segment FROM import_issues WHERE root=? AND source=?')
      .all(root, source).map((r) => r.segment)),
  };
  for (const unit of units) {
    if (scanCounts) scanCounts.files++;
    const { key, path } = unit;
    if (!state || state.failed.has(key) || adapter.parentTranscript?.(key) ||
        (adapter.ownerFile?.(path) ?? path) !== path) {
      yield unit;
      continue;
    }
    let observed: BigIntStats | undefined;
    try {
      observed = statSync(path, { bigint: true });
    } catch {
      // Disappearance or access failure is diagnosed on the authoritative read.
    }
    if (observed) {
      const prior = state.cursors.get(key);
      if (prior ? matchesCursor(observed, prior) : cache.excludes(source, path, observed)) continue;
    }
    yield { ...unit, observed };
  }
}
