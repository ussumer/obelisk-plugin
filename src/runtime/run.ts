import type { SQLInputValue } from 'node:sqlite';
import { prepareDshViews } from './dsh-seeds.js';
import { hasToolFacts, prepareToolFacts } from './tool-events.js';
import { hasSemantics, prepareSemantics } from './semantics.js';
import { DatabaseSync, constants as c } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { evidence } from './evidence.js';

const [database, script, caller] = process.argv.slice(2);
const db = new DatabaseSync(database, { readOnly: true, allowExtension: false });
try {
  db.exec('BEGIN');
  prepareDshViews(db, true);
  if (!hasSemantics(db)) prepareSemantics(db, true);
  if (!hasToolFacts(db)) prepareToolFacts(db, true);
  db.exec('PRAGMA query_only=ON');
  // Connect FTS5 before installing the statement authorizer.
  db.prepare('SELECT rowid FROM messages LIMIT 0').all();
  const permitted = new Set<number>([c.SQLITE_SELECT, c.SQLITE_READ, c.SQLITE_FUNCTION, c.SQLITE_RECURSIVE]);
  db.setAuthorizer((action, name, arg) =>
    permitted.has(action) || (action === c.SQLITE_PRAGMA && name === 'data_version' && arg === null)
      ? c.SQLITE_OK
      : c.SQLITE_DENY
  );
  const api = {
    sql: (statement: string, ...bindings: SQLInputValue[]) => db.prepare(statement).all(...bindings),
    ...evidence(db, caller),
  };
  const { default: query } = await import(pathToFileURL(script).href);
  if (typeof query !== 'function') throw new Error('Export a default query function');
  process.stdout.write(JSON.stringify(await query(api)) + '\n');
} finally {
  db.close();
}
