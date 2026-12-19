import type { SQLInputValue } from 'node:sqlite';
import { type Locator, type Scope, type Cite, select } from '../../../src/runtime/types.js';
import type { DatabaseSync } from 'node:sqlite';
import { sessionCatalog } from './sessions.js';
import { toolEvents } from '../../../src/runtime/tool-events.js';

interface ToolRow extends Locator {
  raw: Uint8Array;
  ordinal: number;
  timestamp: string | null;
}

const fields = 'r.source,r.session,r.segment,r.start,r.end,r.sha256,r.timestamp';

export function toolHistory(db: DatabaseSync, visible: string, message: Cite) {
  const tables = `FROM tool_facts f JOIN ${visible} r ON r.id=f.record_id
    LEFT JOIN retrieval_policy p ON p.record_id=r.id`;
  const eligible = "coalesce(p.visibility,'visible')='visible'";
  function detail(row: ToolRow) {
    const fact = toolEvents(row.source, JSON.parse(Buffer.from(row.raw).toString()))[row.ordinal];
    if (!fact?.id) throw new Error('Invalid indexed tool event');
    return { ...fact, id: fact.id, citation: message(row), timestamp: row.timestamp };
  }
  function findRows(
    options: Scope,
    predicate: string,
    bindings: SQLInputValue[],
    latest: boolean,
    defaultLimit: number
  ) {
    const filters: Record<string, string> = {
      source: 'r.source=?',
      sessionId: 'r.session=?',
      after: 'julianday(r.timestamp)>julianday(?)',
      before: 'julianday(r.timestamp)<julianday(?)',
      project: 's.project LIKE ?',
      projectPath: 's.project_path=?',
      branch: 's.git_branch=?',
    };
    const clauses = [predicate, eligible];
    for (const [key, value] of Object.entries(options)) {
      if (key === 'limit') continue;
      if (!Object.hasOwn(filters, key)) throw new Error(`Unsupported tool history option: ${key}`);
      clauses.push(filters[key]);
      bindings.push(value);
    }
    const limit = options.limit ?? defaultLimit;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Expected nonnegative limit');
    const scoped = ['project', 'projectPath', 'branch'].some((k) => Object.hasOwn(options, k));
    return select<ToolRow>(
      db,
      `${scoped ? sessionCatalog(visible) : ''} SELECT ${fields},r.raw,f.ordinal ${tables}
      ${scoped ? 'JOIN catalog s ON s.source=r.source AND s.id=r.session' : ''}
      WHERE ${clauses.join(' AND ')} ORDER BY julianday(r.timestamp) ${latest ? 'DESC' : 'ASC'},
      r.source,r.session,r.segment,r.start,f.ordinal LIMIT ?`
    ).all(...bindings, limit);
  }
  function failures(opts: Scope | string = {}) {
    const options = typeof opts === 'string' ? { sessionId: opts } : opts;
    const rows = findRows(options, 'f.failed=1', [], true, 50);
    const calls = select<ToolRow>(
      db,
      `SELECT ${fields},r.raw,f.ordinal ${tables} WHERE ${eligible} AND r.source=? AND
      r.session=? AND f.call_id=? AND f.kind='call' AND (r.segment,r.start)<=(?,?)
      ORDER BY r.segment DESC,r.start DESC LIMIT 1`
    );
    const next = db.prepare(`SELECT ${fields},m.body AS text FROM ${visible} r JOIN messages_fts m ON m.rowid=r.id
      JOIN retrieval_policy p ON p.record_id=r.id WHERE ${eligible} AND r.source=? AND r.session=?
      AND julianday(r.timestamp)>julianday(?) ORDER BY julianday(r.timestamp),r.segment,r.start LIMIT 3`);
    return rows.map((r) => {
      const result = detail(r);
      const parent = calls.get(r.source, r.session, result.id, r.segment, r.start);
      return {
        result,
        toolCall: parent ? detail(parent) : null,
        session: { source: r.source, id: r.session },
        nextMessages: next.all(r.source, r.session, r.timestamp),
      };
    });
  }
  function fileHistory(path: string, options: Scope = {}) {
    return findRows(options, 'f.file_path=?', [path], false, 200).map((r) => ({
      toolCall: detail(r),
      session: { source: r.source, id: r.session },
      timestamp: r.timestamp,
    }));
  }
  return { failures, fileHistory };
}
