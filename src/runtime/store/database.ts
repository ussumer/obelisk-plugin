import { DatabaseSync } from 'node:sqlite';

export function openHistory(database: string, mode: 'read' | 'write' | 'live', timeout = 5_000) {
  const db = new DatabaseSync(database, { readOnly: mode === 'read', timeout });
  // Ordinary import leaves a new single-file archive in SQLite's DELETE mode.
  // Only owners of a live index (workspace or track) opt into persistent WAL.
  if (mode !== 'live') return db;
  try {
    db.exec('PRAGMA journal_mode=WAL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
