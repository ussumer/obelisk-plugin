import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { openHistory } from './database.js';
import { adapters } from '../adapters/index.js';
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
    db.exec(
      'CREATE TABLE IF NOT EXISTS archive_space(singleton INTEGER PRIMARY KEY CHECK(singleton=1),workspace TEXT NOT NULL)',
    );
    db.prepare('INSERT OR IGNORE INTO archive_space VALUES(1,?)').run(workspace);
    if (db.prepare('SELECT workspace FROM archive_space').get()?.workspace !== workspace)
      throw new Error('Database belongs to another workspace');
    for (const adapter of adapters) {
      if (current && current.source !== adapter.id) continue;
      const override = process.env['OBELISK_' + adapter.id.toUpperCase() + '_ROOT'];
      const root = current?.root ?? override ?? adapter.defaultRoot();
      if (!isAbsolute(root)) throw new Error('Expected absolute history root: ' + root);
      // Initialize the schema even on a new machine with no prior sessions.
      importDirectory(
        db,
        root,
        adapter.id,
        console.warn,
        workspace,
        current ? [current.file] : existsSync(root) ? undefined : [],
        cache,
      );
    }
    cache.flush();
  } finally {
    cache.close();
    db.close();
  }
  return database;
}
