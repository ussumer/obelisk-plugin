import { createHash } from 'node:crypto';
import { statSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { openHistory } from './database.js';
import { adapters } from '../adapters/index.js';
import { ensureGeneration } from './generation.js';
import { WorkspaceCache } from './workspace-cache.js';
import { historyVersion, prepareHistory } from './schema.js';
import { importSource } from './trace.js';
import { discoveryRoots, type ScanOptions } from './discovery.js';

export function workspaceDatabase(workspace: string) {
  const space = createHash('sha256').update(workspace).digest('hex');
  const base = process.env.OBELISK_DATA_HOME ?? join(homedir(), '.local', 'share', 'penguin-obelisk');
  return join(base, 'projects', space, 'history.sqlite');
}

// The workspace is the space boundary. Explicit archive mode has its own caller-selected scope.
export function syncWorkspace(
  directory = process.cwd(),
  request: ScanOptions & { source?: string; root?: string; file?: string } = {},
  timeout = 10_000,
) {
  if (request.source !== undefined && !adapters.some((a) => a.id === request.source))
    throw Error('Unknown source: ' + request.source);
  const changedPaths = request.file ? [request.file] : request.changedPaths;
  if ((changedPaths || request.root) && !request.source) throw Error('A targeted scan needs a source');
  if (request.force && changedPaths) throw Error('Cannot force a partial scan');
  const workspace = realpathSync(directory);
  const database = workspaceDatabase(workspace);
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const db = openHistory(database, 'live', timeout);
  const cache = new WorkspaceCache(join(dirname(database), 'discovery.sqlite'), workspace);
  try {
    // A prompt should never wait for a full archive rewrite. The next complete
    // workspace sync will migrate the database and catch up from its cursor.
    if (timeout === 0 && changedPaths) {
      const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
      if (version < 0 || version > historyVersion) throw Error('Unsupported history schema version ' + version);
      if (version < historyVersion &&
          db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('records','raw_records')").get())
        return database;
    }
    ensureGeneration(db, workspace);
    db.exec(
      'CREATE TABLE IF NOT EXISTS workspace_scans(source TEXT PRIMARY KEY,root TEXT NOT NULL,status TEXT NOT NULL,diagnostic TEXT)',
    );
    const scan = db.prepare(`INSERT INTO workspace_scans(source,root,status,diagnostic) VALUES(?,?,?,?)
      ON CONFLICT(source) DO UPDATE SET root=excluded.root,status=excluded.status,diagnostic=excluded.diagnostic
      WHERE (root,status,diagnostic) IS NOT (excluded.root,excluded.status,excluded.diagnostic)`);
    let initialized = false;
    for (const adapter of adapters) {
      if (request.source && request.source !== adapter.id) continue;
      const { roots, explicit } = request.root === undefined
        ? discoveryRoots(adapter)
        : { roots: [request.root], explicit: true };
      const inventory = roots.length === 1 ? roots[0] : JSON.stringify(roots);
      const observed = { files: 0 };
      let diagnostic: string | null = null;
      const available: string[] = [];
      const warn = (message: string) => {
        diagnostic ??= message;
        console.warn(message);
      };
      for (const root of roots) {
        if (!isAbsolute(root)) throw Error('Expected absolute history root: ' + root);
        let exists = false;
        try {
          const stat = statSync(root, { throwIfNoEntry: false });
          exists = stat?.isDirectory() === true;
          if (stat && !exists) warn('History root is not a directory: ' + root);
        } catch (error) {
          warn(String(error));
        }
        if (!exists) continue;
        importSource(db, root, adapter.id, {
          warn, workspace, cache, scanCounts: observed, force: request.force, changedPaths,
          earlierRoots: available,
        });
        available.push(root);
        initialized = true;
      }
      // Optional default directories (e.g. Codex archives) need not exist.
      // Never let one healthy root conceal a missing explicitly configured one.
      if (explicit && available.length && available.length < roots.length)
        warn(`Only ${available.length} of ${roots.length} configured ${adapter.id} roots were available`);
      let status: string;
      if (diagnostic) status = 'read-failed';
      else if (changedPaths) status = 'partial';
      else if (!available.length) status = 'unscanned-missing-root';
      else status = observed.files ? 'scanned' : 'scanned-empty';
      scan.run(adapter.id, inventory, status, diagnostic);
    }
    if (!initialized) {
      // A new machine with no logs still needs a queryable, empty archive.
      db.exec('BEGIN IMMEDIATE');
      prepareHistory(db);
      db.exec('COMMIT');
    }
    cache.flush();
  } finally {
    cache.close();
    db.close();
  }
  return database;
}
