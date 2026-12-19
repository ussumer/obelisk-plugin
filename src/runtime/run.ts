import { openHistory } from './store/database.js';
import { DatabaseSync, constants as c } from 'node:sqlite';
import { closeSync, writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { prepareRetrieval, searchTable } from './semantics.js';
import { primitives } from './primitives.js';
import type { QueryGraph } from './graph/query-binding.js';

import { fileDigest } from './graph/binding.js';

const [database, script, caller, request] = process.argv.slice(2);
const options: QueryGraph | null = JSON.parse(request ?? 'null');
const db = openHistory(database, 'read');
let graphDb: DatabaseSync | undefined;
const permitted = new Set<number>([c.SQLITE_SELECT, c.SQLITE_READ, c.SQLITE_FUNCTION, c.SQLITE_RECURSIVE]);
function protect(connection: DatabaseSync) {
  connection.setAuthorizer((action, name, arg) =>
    permitted.has(action) || (action === c.SQLITE_PRAGMA && name === 'data_version' && arg === null)
      ? c.SQLITE_OK
      : c.SQLITE_DENY,
  );
}
try {
  db.exec('BEGIN');
  db.prepare('SELECT count(*) FROM sqlite_master').get();
  if (options?.workspace || options?.phase)
    (await import('./graph/query-binding.js')).checkRaw(db, database, options);
  const current =
    caller && db.prepare("SELECT 1 FROM sessions WHERE source='penguin' AND id=?").get(caller)
      ? caller
      : null;
  db.function('invoking_session', () => current);
  db.prepare(`SELECT rowid FROM ${searchTable(db)} LIMIT 0`).all();
  const api = primitives(db, prepareRetrieval(db));
  let graph = null;
  let bindingStatus: Record<string, unknown> = {};
  if (options?.file) {
    try {
      graphDb = new DatabaseSync(options.file, { readOnly: true, timeout: 1000 });
      graphDb.exec('BEGIN');
      const { graphBinding } = await import('./graph/query-binding.js');
      const { graphQueries } = await import('./graph/queries.js');
      const bound = graphBinding(db, graphDb, database, options);
      const opened = new Set<string>();
      const resolve = api.resolve;
      api.resolve = (ref: string) => {
        const bytes = resolve(ref);
        opened.add(ref);
        return bytes;
      };
      graph = graphQueries(graphDb, bound, opened);
      bindingStatus = {
        status: bound.lagging ? 'lagging' : 'ready',
        head: bound.head,
        processed: bound.processed,
        extracted: bound.extracted,
        validator: bound.validator,
        requiresRevalidation: bound.requiresRevalidation,
        crystalsCurrent: bound.crystals && !bound.lagging,
      };
      protect(graphDb);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'graph_unreadable';
      writeSync(3, /^[a-z_]+$/.test(message) ? message : 'graph_unreadable');
      process.exitCode = 78;
    }
  }
  if (process.exitCode !== 78) {
    if (options?.file) closeSync(3);
    protect(db);
    const { default: query } = await import(pathToFileURL(script).href);
    if (typeof query !== 'function') throw Error('Export a default query function');
    const value = await query(
      options
        ? {
            ...api,
            graph,
            graphStatus: {
              status: 'fallback',
              ...bindingStatus,
              reason: options.reason ?? null,
              phase: options?.phase?.phase ?? null,
              H: options?.phase?.H ?? null,
              snapshot: options?.phase
                ? {
                    phase: options.phase.phase,
                    H: options.phase.H,
                    prefix: options.phase.prefix,
                    workspace: options.phase.workspace,
                    generation: options.phase.generation,
                    history_sha256: options.phase.history_sha256,
                    graph_sha256: options.phase.graph_sha256,
                  }
                : null,
            },
          }
        : api,
      process.argv.slice(6),
    );
    if (
      options?.phase &&
      (fileDigest(database) !== options.phase.history_sha256 ||
        (options.file && fileDigest(options.file) !== options.phase.graph_sha256))
    )
      throw Error('Frozen files changed during query');
    process.stdout.write(JSON.stringify(value) + '\n');
  }
} finally {
  graphDb?.close();
  db.close();
}
