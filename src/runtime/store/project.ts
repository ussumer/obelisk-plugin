import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { openHistory } from './database.js';
import { adapters } from '../adapters/index.js';
import { directorySpelling, sameWorkspace } from './scope.js';
import { WorkspaceCache } from './workspace-cache.js';
import { importDirectory } from './trace.js';

const spaceKey = (path: string) => createHash('sha256').update(path).digest('hex');

const busyBinding = Symbol('busy workspace binding');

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
    if ('errcode' in error && typeof error.errcode === 'number' && [5, 6].includes(error.errcode & 0xff))
      return busyBinding;
  } finally {
    db?.close();
  }
}

function indexWorkspace(projects: string, requested: string) {
  const database = (workspace: string) => join(projects, spaceKey(workspace), 'history.sqlite');
  const exact = existsSync(database(requested));
  const spelling = exact ? requested : directorySpelling(requested);
  const pending = join(projects, spaceKey(spelling), 'pending-bindings');
  const existing = exact || existsSync(database(spelling));
  // An interrupted first lookup may have only partly created the marker directory.
  // Until the evidence database exists, always repeat the full discovery.
  const retry = existing && existsSync(pending);
  if (existing && !retry) return spelling;

  // Only a key created during an inconclusive discovery can carry this retry list.
  // Genuine pre-existing exact keys retain priority, even if their history is empty.
  const candidates = retry ? readdirSync(pending) : existsSync(projects) ? readdirSync(projects) : [];
  const busy: string[] = [];
  for (const name of candidates.sort()) {
    if (!/^[0-9a-f]{64}$/.test(name) || name === spaceKey(spelling)) continue;
    const file = join(projects, name, 'history.sqlite');
    if (!existsSync(file)) continue;
    const marker = join(pending, name);
    const matches = (bound: string) =>
      spaceKey(bound) === name &&
      bound.toLowerCase() === requested.toLowerCase() && sameWorkspace(bound, requested);

    if (retry) {
      // A verified spelling remains usable for routing even if its database locks again.
      // Treat a partial marker from an interrupted writer just like an unknown spelling.
      try {
        const hint = readFileSync(marker, 'utf8');
        if (matches(hint)) return hint;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        continue;
      }
    }
    const bound = readCandidateBinding(file);
    if (typeof bound === 'string' && matches(bound)) {
      if (retry) {
        writeFileSync(marker, bound);
        console.warn('Recovered legacy workspace archive: ' + file +
          '. The index used during discovery remains available at ' + database(spelling));
      }
      return bound;
    }
    if (bound === busyBinding) busy.push(name);
    else if (retry && typeof bound === 'string' && spaceKey(bound) === name) {
      // A verified foreign binding cannot later become the requested spelling.
      if (bound.toLowerCase() !== requested.toLowerCase()) {
        try {
          unlinkSync(marker);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }
  }
  if (busy.length) {
    if (!retry) {
      // Publish the retry state before creating history.sqlite, so a later process
      // cannot mistake a newly created key for a pre-existing exact archive.
      mkdirSync(pending, { recursive: true, mode: 0o700 });
      for (const name of busy) writeFileSync(join(pending, name), '', { flag: 'a', mode: 0o600 });
    }
    console.warn('Historical workspace bindings are locked; current results may be incomplete. Retrying on the next sync.');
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
