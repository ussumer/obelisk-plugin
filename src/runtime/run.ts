import { openHistory } from './store/database.js';
import { constants as c } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { prepareRetrieval } from './semantics.js';
import { primitives } from './primitives.js';

const [database, script, caller] = process.argv.slice(2);
const db = openHistory(database, 'read');
try {
  db.exec('BEGIN');
  const current =
    caller && db.prepare("SELECT 1 FROM sessions WHERE source='penguin' AND id=?").get(caller)
      ? caller
      : null;
  db.function('invoking_session', () => current);
  // Connect FTS5 before installing the statement authorizer.
  db.prepare('SELECT rowid FROM messages LIMIT 0').all();
  const api = primitives(db, prepareRetrieval(db));
  const permitted = new Set<number>([c.SQLITE_SELECT, c.SQLITE_READ, c.SQLITE_FUNCTION, c.SQLITE_RECURSIVE]);
  db.setAuthorizer((action, name, arg) =>
    permitted.has(action) || (action === c.SQLITE_PRAGMA && name === 'data_version' && arg === null)
      ? c.SQLITE_OK
      : c.SQLITE_DENY,
  );
  const { default: query } = await import(pathToFileURL(script).href);
  if (typeof query !== 'function') throw new Error('Export a default query function');
  process.stdout.write(JSON.stringify(await query(api)) + '\n');
} finally {
  db.close();
}
