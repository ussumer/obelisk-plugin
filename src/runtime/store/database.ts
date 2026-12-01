import { DatabaseSync } from 'node:sqlite';

export function openHistory(database: string, mode: 'read' | 'write', timeout = 5_000) {
  const db = new DatabaseSync(database, { readOnly: mode === 'read', timeout });
  if (mode === 'read') return db;
  try {
    // A file with no database pages has not had its schema initialized yet.
    if (db.prepare('PRAGMA page_count').get()?.page_count === 0) db.exec('PRAGMA journal_mode=WAL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
