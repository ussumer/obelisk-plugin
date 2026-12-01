import { resolveRef } from './archive.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export function primitives(db: DatabaseSync) {
  function fts(
    expression: string,
    { limit = 20, projectPath = null }: { limit?: number; projectPath?: string | null } = {},
  ) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Expected nonnegative limit');
    return db
      .prepare(
        `SELECT r.stable_ref,r.source,r.session,r.project_path,r.speaker,r.timestamp,
      snippet(messages,0,'[',']','…',24) AS excerpt FROM messages JOIN records r ON r.id=messages.rowid
      WHERE messages MATCH ? AND (? IS NULL OR r.project_path=?) ORDER BY rank,r.ingest_seq LIMIT ?`,
      )
      .all(expression, projectPath, projectPath, limit);
  }
  function sessionWindow(ref: string, before = 3, after = 3) {
    if (![before, after].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new Error('Invalid window');
    const anchor = db
      .prepare('SELECT source,session,project_path,segment,start FROM records WHERE stable_ref=?')
      .get(ref);
    if (!anchor) throw new Error('Unknown evidence reference');
    const fields = 'stable_ref,source,session,project_path,speaker,segment,start,timestamp,kind';
    function side(previous: boolean, limit: number) {
      const order = previous ? 'DESC' : 'ASC';
      return db
        .prepare(
          `SELECT ${fields} FROM records WHERE source=? AND session=? AND project_path IS ? AND
        (segment,start) ${previous ? '<' : '>'} (?,?) ORDER BY segment ${order},start ${order} LIMIT ?`,
        )
        .all(anchor!.source, anchor!.session, anchor!.project_path, anchor!.segment, anchor!.start, limit);
    }
    return [
      ...side(true, before).reverse(),
      db.prepare(`SELECT ${fields} FROM records WHERE stable_ref=?`).get(ref),
      ...side(false, after),
    ];
  }
  function toolChain(source: string, session: string, ...ids: string[]) {
    if (!ids.length) throw new Error('Expected at least one call ID');
    return db
      .prepare(
        `SELECT r.stable_ref,r.source,r.session,r.project_path,r.speaker,r.timestamp,c.call_id,c.kind
      FROM record_calls c JOIN records r ON r.id=c.record_id
      WHERE r.source=? AND r.session=? AND c.call_id IN (SELECT value FROM json_each(?))
      ORDER BY r.segment,r.start,c.kind`,
      )
      .all(source, session, JSON.stringify(ids));
  }
  return {
    sql: (statement: string, ...bindings: SQLInputValue[]) => db.prepare(statement).all(...bindings),
    fts,
    resolve: (ref: string) => resolveRef(db, ref),
    sessionWindow,
    toolChain,
  };
}
