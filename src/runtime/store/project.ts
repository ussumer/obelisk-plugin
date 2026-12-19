import { createHash } from 'node:crypto';
import { existsSync, statSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { openHistory } from './database.js';
import { adapters } from '../adapters/index.js';
import { ensureGeneration } from './generation.js';
import { WorkspaceCache } from './workspace-cache.js';
import { importDirectory } from './trace.js';

export function workspaceDatabase(workspace: string) {
  const space = createHash('sha256').update(workspace).digest('hex');
  const base = process.env.OBELISK_DATA_HOME ?? join(homedir(), '.local', 'share', 'penguin-obelisk');
  return join(base, 'projects', space, 'history.sqlite');
}

// The workspace is the space boundary. Explicit archive mode has its own caller-selected scope.
export function syncWorkspace(
  directory = process.cwd(),
  current?: { source: string; root: string; file: string },
  timeout = 10_000,
) {
  const workspace = realpathSync(directory);
  const database = workspaceDatabase(workspace);
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const db = openHistory(database, 'live', timeout);
  const cache = new WorkspaceCache(join(dirname(database), 'discovery.sqlite'));
  try {
    // A prompt should never wait for a full archive rewrite. The next complete
    // workspace sync will migrate the database and catch up from its cursor.
    if (current && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='records'").get())
      return database;
    ensureGeneration(db, workspace);
    db.exec(
      'CREATE TABLE IF NOT EXISTS workspace_scans(source TEXT PRIMARY KEY,root TEXT NOT NULL,status TEXT NOT NULL,diagnostic TEXT)',
    );
    const scan = db.prepare(`INSERT INTO workspace_scans(source,root,status,diagnostic) VALUES(?,?,?,?)
      ON CONFLICT(source) DO UPDATE SET root=excluded.root,status=excluded.status,diagnostic=excluded.diagnostic
      WHERE (root,status,diagnostic) IS NOT (excluded.root,excluded.status,excluded.diagnostic)`);
    for (const adapter of adapters) {
      if (current && current.source !== adapter.id) continue;
      const override = process.env['OBELISK_' + adapter.id.toUpperCase() + '_ROOT'];
      const root = current?.root ?? override ?? adapter.defaultRoot();
      if (!isAbsolute(root)) throw new Error('Expected absolute history root: ' + root);
      // Initialize the schema even on a new machine with no prior sessions.
      let diagnostic: string | null = null;
      const observed = { files: 0 };
      let status: string;
      try {
        const exists = !!current || existsSync(root);
        if (!exists) {
          // Stage 1 skips inaccessible roots. Distinguish them from missing roots for coverage.
          try {
            statSync(root, { throwIfNoEntry: false });
          } catch (error) {
            diagnostic = String(error);
          }
        }
        importDirectory(
          db,
          root,
          adapter.id,
          (message) => {
            diagnostic = message;
            console.warn(message);
          },
          workspace,
          current ? [current.file] : exists ? undefined : [],
          cache,
          observed,
        );
        status = diagnostic
          ? 'read-failed'
          : current
            ? 'partial'
            : !exists
              ? 'unscanned-missing-root'
              : observed.files === 0
                ? 'scanned-empty'
                : 'scanned';
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_SQLITE')))
          scan.run(adapter.id, root, 'read-failed', String(error));
        throw error;
      }
      scan.run(adapter.id, root, status, diagnostic);
    }
    cache.flush();
  } finally {
    cache.close();
    db.close();
  }
  return database;
}
