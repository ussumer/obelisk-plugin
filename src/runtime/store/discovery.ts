import { lstatSync, statSync, type BigIntStats } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { HarnessAdapter } from '../adapters/contract.js';
import type { DiscoverContext, IndexUnit, InventoryIssue } from '../adapters/discovery.js';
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

// Bulk reads are for reconciliation only. A one-file notification must not
// materialize every checkpoint, issue or session on the machine.
export function planDiscovery(
  db: DatabaseSync, adapter: HarnessAdapter, root: string, options: ImportOptions,
) {
  const { warn = console.warn, workspace, cache, scanCounts, earlierRoots } = options;
  const source = adapter.id;
  const force = options.force === true;
  const changedPaths = force || !options.changedPaths ? undefined
    : [...new Set(options.changedPaths.map((path) => resolve(root, path)))];
  const full = !changedPaths && !!cache && !adapter.nativeRecords;
  const offsets = 'SELECT * FROM file_offsets WHERE root=? AND source=?';
  const cursor = select<Cursor>(db, offsets + ' AND segment=?');
  const issues = 'SELECT segment FROM import_issues WHERE root=? AND source=?';
  const issue = db.prepare(issues + ' AND segment=?');
  const cursors = full ? new Map(select<Cursor & { segment: string }>(db, offsets)
    .all(root, source).map((row) => [row.segment, row])) : undefined;
  const failed = full ? new Set(db.prepare(issues).all(root, source).map((r) => r.segment)) : undefined;
  const sessionSegments = select<{ segment: string }>(db,
    'SELECT segment FROM raw_records WHERE source=? AND session=? AND start=0');
  const previousCursor = (key: string) => cursors ? cursors.get(key) : cursor.get(root, source, key);
  const report = (problem: InventoryIssue) => {
    // A subtree may contain other projects. Do not expose their paths via Skill SQL.
    if (!workspace) throw problem.error;
    warn('Incomplete ' + source + ' inventory: ' + (problem.path === root ? 'root unavailable' : 'unreadable entry'));
  };
  const context: DiscoverContext = {
    root, changedPaths, force, previousCursor,
    lastCursor: force ? () => undefined : previousCursor,
    indexedSessions: (id) => sessionSegments.all(source, id).map((r) => r.segment),
    reportIncompleteInventory: report,
    reportSkippedArtifact: ({ path, error }) => warn(`Skipped ${path}: ${String(error)}`),
  };
  function* units(): Generator<IndexUnit & { observed?: BigIntStats }> {
    for (const unit of adapter.discover(context)) {
      if (scanCounts) scanCounts.files++;
      const { key, path } = unit;
      // A mutable sidecar has one published head per relative path. Never
      // flip it between two roots on every refresh, including partial scans.
      const sidecar = (adapter.ownerFile?.(path) ?? path) !== path;
      if (earlierRoots?.length && sidecar) {
        try {
          if (earlierRoots.some((dir) => lstatSync(resolve(dir, key), { throwIfNoEntry: false })?.isFile())) {
            warn('Conflicting ' + source + ' sidecar in multiple roots, keeping the first root');
            continue;
          }
        } catch (error) {
          report({ path, error });
          continue;
        }
      }
      let observed: BigIntStats | undefined;
      if (!force && cache && workspace && !adapter.nativeRecords && !adapter.parentTranscript?.(key) && !sidecar &&
          !(failed ? failed.has(key) : issue.get(root, source, key))) {
        try {
          observed = statSync(path, { bigint: true });
        } catch {
          // Disappearance or access failure is diagnosed on the authoritative read.
        }
        if (observed) {
          const prior = context.lastCursor(key);
          if (prior && matchesCursor(observed, prior)) continue;
          if (!prior && full && cache.excludes(source, path, observed)) continue;
        }
      }
      yield { ...unit, observed };
    }
  }
  return { context, units: units() };
}
