import { adapters } from './adapters/index.js';
import { prepareRetrieval, searchTable } from './semantics.js';
import { resolveRef } from './archive.js';
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';

type Visibility = { includeHidden?: boolean; includeMeta?: boolean };

export function eligibleRecords(view: ReturnType<typeof prepareRetrieval>, { includeHidden, includeMeta }: Visibility = {}) {
  const filters: string[] = [];
  if (includeHidden !== true) filters.push("p.visibility='visible'");
  if (includeMeta !== true) filters.push('p.is_meta=0');
  if (!filters.length) return `(SELECT r.*,NULL AS unchecked_raw FROM ${view} r)`;
  // Non-text records such as tool approvals may have no message policy row.
  return `(SELECT r.*,CASE WHEN p.record_id IS NULL THEN r.raw END AS unchecked_raw
    FROM ${view} r LEFT JOIN retrieval_policy p ON p.record_id=r.id
    WHERE p.record_id IS NULL OR (${filters.join(' AND ')}))`;
}

export function visible(row: Record<string, SQLOutputValue>, options: Visibility = {}) {
  const raw = row.unchecked_raw;
  delete row.unchecked_raw;
  if (!(raw instanceof Uint8Array)) return true;
  // Older indexes have no policy entry for bodyless JSONL. Use the source's
  // annotation for those rows; native adapters may archive non-JSON bytes.
  const adapter = adapters.find(a => a.id === row.source && !a.nativeRecords);
  const flags = adapter?.parse(JSON.parse(Buffer.from(raw).toString())).annotation;
  return (!flags?.hidden || options.includeHidden === true) && (!flags?.meta || options.includeMeta === true);
}

export function primitives(db: DatabaseSync, preparedView?: ReturnType<typeof prepareRetrieval>) {
  function fts(
    expression: string | string[],
    options: Visibility & { limit?: number; projectPath?: string | null } = {},
  ) {
    const { limit = 20, projectPath = null } = options;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Expected nonnegative limit');
    const records = eligibleRecords(preparedView ?? prepareRetrieval(db), options);
    const columns = 'r.stable_ref,r.source,r.session,r.project_path,r.speaker,r.timestamp';
    const index = searchTable(db);
    const from = `FROM ${index} JOIN ${records} r ON r.id=${index}.rowid`;
    const project = '(? IS NULL OR r.project_path=?)';
    // unicode61 treats a run of Han characters as one token. Explicit literal
    // searches can trade a full scan for recall without interpreting FTS syntax.
    if (Array.isArray(expression)) {
      if (expression.length > 32 || expression.some((s) => typeof s !== 'string' || !s.trim()))
        throw Error('Expected up to 32 nonempty literal terms');
      if (!expression.length || !limit) return [];
      return db.prepare(
        `SELECT ${columns},substr(body,max(1,min(instr(body,t.value))-60),160) AS excerpt
         ${from} CROSS JOIN json_each(?) t
         WHERE ${project} AND instr(body,t.value)>0 GROUP BY r.id
         ORDER BY count(*) DESC,r.ingest_seq DESC LIMIT ?`,
      ).all(JSON.stringify([...new Set(expression)]), projectPath, projectPath, limit);
    }
    return db.prepare(
      `SELECT ${columns},snippet(${index},0,'[',']','…',24) AS excerpt
       ${from} WHERE ${index} MATCH ? AND ${project} ORDER BY rank,r.ingest_seq LIMIT ?`,
    ).all(expression, projectPath, projectPath, limit);
  }

  function sessionWindow(ref: string, before = 3, after = 3, options: Visibility = {}) {
    if (![before, after].every((n) => Number.isSafeInteger(n) && n >= 0)) throw new Error('Invalid window');
    const records = eligibleRecords(preparedView ?? prepareRetrieval(db), options);
    const fields = 'stable_ref,source,session,project_path,speaker,segment,start,timestamp,kind,unchecked_raw';
    const anchor = db.prepare(`SELECT ${fields} FROM ${records} WHERE stable_ref=?`).get(ref);
    if (!anchor) {
      if (db.prepare('SELECT 1 FROM records WHERE stable_ref=?').get(ref)) return [];
      throw new Error('Unknown evidence reference');
    }
    if (!visible(anchor, options)) return [];
    function side(previous: boolean, limit: number) {
      const rows: Record<string, SQLOutputValue>[] = [];
      if (!limit) return rows;
      const order = previous ? 'DESC' : 'ASC';
      const statement = db.prepare(
        `SELECT ${fields} FROM ${records} WHERE source=? AND session=? AND project_path IS ? AND
        (segment,start) ${previous ? '<' : '>'} (?,?) ORDER BY segment ${order},start ${order}`,
      );
      for (const row of statement.iterate(anchor!.source, anchor!.session, anchor!.project_path, anchor!.segment, anchor!.start)) {
        if (visible(row, options)) rows.push(row);
        if (rows.length === limit) break;
      }
      return rows;
    }
    return [...side(true, before).reverse(), anchor, ...side(false, after)];
  }
  function toolChain(source: string, session: string, ...ids: string[]) {
    if (!ids.length) throw new Error('Expected at least one call ID');
    return db
      .prepare(
        `SELECT r.stable_ref,r.source,r.session,r.project_path,r.speaker,r.timestamp,c.call_id,c.kind
      FROM record_calls c JOIN ${preparedView ?? prepareRetrieval(db)} r ON r.id=c.record_id
      WHERE r.source=? AND r.session=? AND c.call_id IN (SELECT value FROM json_each(?))
      ORDER BY r.segment,r.start,c.kind`,
      )
      .all(source, session, JSON.stringify(ids));
  }
  return {
    sql(statement: string, ...bindings: SQLInputValue[]) {
      const query = db.prepare(statement);
      // SQLite only prepares the first statement. Don't silently ignore the rest.
      if (statement.slice(query.sourceSQL.length).replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '').trim())
        throw Error('sql() accepts one statement per call');
      return query.all(...bindings);
    },
    fts,
    resolve: (ref: string) => resolveRef(db, ref),
    sessionWindow,
    toolChain,
  };
}
