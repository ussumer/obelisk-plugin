import { select } from '../types.js';
import { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import { importDirectory } from './trace.js';

export function track(db: DatabaseSync, directory: string, source = 'penguin') {
  const root = realpathSync(directory);
  db.exec('BEGIN IMMEDIATE');
  try {
    const added = importDirectory(db, root, source);
    db.exec('CREATE TABLE IF NOT EXISTS tracked_roots (source TEXT, root TEXT, PRIMARY KEY(source,root))');
    db.prepare('INSERT OR IGNORE INTO tracked_roots VALUES(?,?)').run(source, root);
    db.exec('COMMIT');
    return { source, root, added };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Ordinary imports create frozen archives. Only the explicit track command
// enrolls a live directory, so old, shared and read-only archives stay usable.
export function refresh(database: string) {
  const probe = new DatabaseSync(database, { readOnly: true });
  try {
    if (
      !probe.prepare("SELECT 1 FROM sqlite_master WHERE name='tracked_roots'").get() ||
      !probe.prepare('SELECT 1 FROM tracked_roots LIMIT 1').get()
    )
      return { roots: 0, added: 0 };
  } finally {
    probe.close();
  }
  const db = new DatabaseSync(database, { timeout: 5000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    const roots = select<{ source: string; root: string }>(
      db,
      'SELECT * FROM tracked_roots ORDER BY source,root'
    ).all();
    let added = 0;
    for (const { source, root } of roots) added += importDirectory(db, root, source);
    db.exec('COMMIT');
    return { roots: roots.length, added };
  } finally {
    // Closing rolls back all refreshed roots together after any failure.
    db.close();
  }
}

export function trackMain() {
  const [database, source, directory, ...extra] = process.argv.slice(2);
  if (!database || !source || !directory || extra.length)
    throw new Error('Usage: node refresh.mjs DATABASE SOURCE DIRECTORY');
  const db = new DatabaseSync(database, { timeout: 5000 });
  try {
    console.log(JSON.stringify(track(db, directory, source)));
  } finally {
    db.close();
  }
}

if (import.meta.main) trackMain();
