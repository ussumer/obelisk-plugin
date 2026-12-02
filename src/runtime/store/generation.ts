import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

// Explicit archives have no archive_space. Do not turn them into workspace archives.
export function ensureGeneration(db: DatabaseSync, workspace?: string) {
  const columns = () => db.prepare('PRAGMA table_info(archive_space)').all();
  const existing = columns();
  if (!workspace && !existing.length) return;
  if (existing.some((row) => row.name === 'archive_generation')) {
    const row = db.prepare('SELECT workspace,archive_generation FROM archive_space WHERE singleton=1').get();
    if (workspace && row && row.workspace !== workspace)
      throw new Error('Database belongs to another workspace');
    if (row?.archive_generation) return;
  }
  const transaction = !db.isTransaction;
  if (transaction) db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS archive_space(singleton INTEGER PRIMARY KEY CHECK(singleton=1),workspace TEXT NOT NULL,archive_generation TEXT)',
    );
    if (!columns().some((row) => row.name === 'archive_generation'))
      db.exec('ALTER TABLE archive_space ADD COLUMN archive_generation TEXT');
    if (workspace)
      db.prepare('INSERT OR IGNORE INTO archive_space(singleton,workspace) VALUES(1,?)').run(workspace);
    const row = db.prepare('SELECT workspace FROM archive_space WHERE singleton=1').get();
    if (!row || (workspace && row.workspace !== workspace))
      throw new Error('Database belongs to another workspace');
    db.prepare('UPDATE archive_space SET archive_generation=? WHERE archive_generation IS NULL').run(
      randomUUID(),
    );
    if (transaction) db.exec('COMMIT');
  } catch (error) {
    if (transaction) db.exec('ROLLBACK');
    throw error;
  }
}
