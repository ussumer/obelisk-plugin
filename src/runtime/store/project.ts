import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { openHistory } from './database.js';
import { adapters } from '../adapters/index.js';
import { directorySpelling, sameWorkspace } from './scope.js';
import { WorkspaceCache } from './workspace-cache.js';
import { importDirectory } from './trace.js';

const spaceKey = (path: string) => createHash('sha256').update(path).digest('hex');

// A hash alone does not identify this workspace. Probe unknown candidates without
// waiting for a lock. The normal open of a selected archive keeps its error policy.
function readCandidateBinding(file: string) {
  let db: ReturnType<typeof openHistory> | undefined;
  try {
    db = openHistory(file, 'read', 0);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='archive_space'").get())
      return db.prepare('SELECT workspace FROM archive_space WHERE singleton=1').get()?.workspace;
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_SQLITE'))) throw error;
  } finally {
    db?.close();
  }
}

function indexWorkspace(projects: string, requested: string) {
  const database = (workspace: string) => join(projects, spaceKey(workspace), 'history.sqlite');
  if (existsSync(database(requested))) return requested;
  const spelling = directorySpelling(requested);
  if (existsSync(database(spelling))) return spelling;

  // An older release could have bound the only archive to an arbitrary case spelling.
  // On a key miss, inspect workspace bindings only. Never combine two historical archives.
  if (existsSync(projects)) {
    for (const name of readdirSync(projects).sort()) {
      if (!/^[0-9a-f]{64}$/.test(name)) continue;
      const file = join(projects, name, 'history.sqlite');
      if (!existsSync(file)) continue;
      const bound = readCandidateBinding(file);
      if (typeof bound === 'string' && spaceKey(bound) === name &&
          bound.toLowerCase() === requested.toLowerCase() && sameWorkspace(bound, requested)) return bound;
    }
  }
  return spelling;
}

// The workspace is the space boundary. Explicit archive mode has its own caller-selected scope.
export function syncWorkspace(
  directory = process.cwd(),
  current?: { source: string; root: string; file: string },
) {
  const base = process.env.OBELISK_DATA_HOME ?? join(homedir(), '.local', 'share', 'penguin-obelisk');
  const projects = join(base, 'projects');
  const workspace = indexWorkspace(projects, realpathSync(directory));
  const database = join(projects, spaceKey(workspace), 'history.sqlite');
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const db = openHistory(database, 'live', 10_000);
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
