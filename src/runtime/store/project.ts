import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { adapters } from '../adapters/index.js';
import { importDirectory } from './trace.js';

// The workspace is the space boundary. Explicit archive mode has its own caller-selected scope.
export function syncWorkspace(
  directory = process.cwd(),
  current?: { source: string; root: string; file: string },
) {
  const workspace = realpathSync(directory);
  const space = createHash('sha256').update(workspace).digest('hex');
  const base = process.env.OBELISK_DATA_HOME ?? join(homedir(), '.local', 'share', 'penguin-obelisk');
  const database = join(base, 'projects', space, 'history.sqlite');
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(database, { timeout: 10000 });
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
      );
    }
  } finally {
    db.close();
  }
  return database;
}
