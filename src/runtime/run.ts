import { openHistory } from './store/database.js';
import { DatabaseSync, constants as c } from 'node:sqlite';
import { closeSync, writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { Console } from 'node:console';
import { isEntry } from './platform.js';
import { searchTable } from './semantics.js';
import { createQueryApi } from './query-api.js';
import type { QueryGraph } from './graph/query-binding.js';
import { fileDigest } from './graph/binding.js';

const permitted = new Set<number>([c.SQLITE_SELECT, c.SQLITE_READ, c.SQLITE_FUNCTION, c.SQLITE_RECURSIVE]);
const metadata = new Set(['table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info', 'foreign_key_list']);
function protect(connection: DatabaseSync) {
  connection.setAuthorizer((action, name, arg) =>
    permitted.has(action) || (action === c.SQLITE_PRAGMA &&
      (metadata.has(name ?? '') || (name === 'data_version' && arg === null)))
      ? c.SQLITE_OK
      : c.SQLITE_DENY,
  );
}

export async function executeQuery(database: string, script: string, caller: string,
  options: QueryGraph | undefined, args: string[], body?: string) {
  const db = openHistory(database, 'read');
  let graphDb: DatabaseSync | undefined;
  try {
    db.exec('BEGIN');
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    if (options?.workspace || options?.phase)
      (await import('./graph/query-binding.js')).checkRaw(db, database, options);
    db.prepare(`SELECT rowid FROM ${searchTable(db)} LIMIT 0`).all();
    const api = createQueryApi(db, caller, body && !options?.phase ? script : undefined, body);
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
        const queries = graphQueries(graphDb, bound, opened);
        graph = { ...queries, overview: queries.graphOverview };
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
        const reason = /^[a-z_]+$/.test(message) ? message : 'graph_unreadable';
        // The module worker must relinquish its graph file permission before fallback.
        if (body === undefined) {
          writeSync(3, reason);
          return 78;
        }
        graph = null;
        bindingStatus = {};
        options = { ...options, file: undefined, reason };
      }
    }
    if (options?.file && body === undefined) closeSync(3);
    protect(db);
    if (options) {
      const { phase } = options;
      Object.assign(api, {
        graph,
        graphStatus: {
          status: 'fallback', ...bindingStatus, reason: options.reason ?? null,
          phase: phase?.phase ?? null, H: phase?.H ?? null,
          snapshot: phase ? {
            phase: phase.phase, H: phase.H, prefix: phase.prefix, workspace: phase.workspace,
            generation: phase.generation, history_sha256: phase.history_sha256, graph_sha256: phase.graph_sha256,
          } : null,
        },
      });
    }

    let value;
    if (body !== undefined) {
      // Scope trusted CodeAct scripts like Obelisk. Keep stdout for the JSON result.
      value = await runInNewContext(`(async () => {\n${body}\n})()`,
        { ...api, args, console: new Console(process.stderr), setTimeout, clearTimeout },
        { filename: script, lineOffset: -1, timeout: 30_000 });
    } else {
      const { default: query } = await import(pathToFileURL(script).href);
      if (typeof query !== 'function') throw Error('Export a default query function');
      value = await query(api, args);
    }
    if (
      options?.phase &&
      (fileDigest(database) !== options.phase.history_sha256 ||
        (options.file && fileDigest(options.file) !== options.phase.graph_sha256))
    )
      throw Error('Frozen files changed during query');
    process.stdout.write(JSON.stringify(value ?? null) + '\n');
    return 0;
  } finally {
    graphDb?.close();
    db.close();
  }
}

if (isEntry(import.meta.url)) {
  const [database, script, caller, request, ...args] = process.argv.slice(2);
  process.exitCode = await executeQuery(database, script, caller, request ? JSON.parse(request) : undefined, args);
}
