import type { DatabaseSync } from 'node:sqlite';
import { primitives } from './primitives.js';
import { prepareRetrieval } from './semantics.js';
import { evidenceQueries } from './query-evidence.js';
import { messageQueries } from './query-messages.js';
import { sessionQueries } from './query-sessions.js';
import { limit, scope, type QueryScope } from './query-filters.js';

type SearchOptions = QueryScope & {
  contextLimit?: number;
  snippetTokens?: number;
  includeMeta?: boolean;
  includeInactive?: boolean;
  fallback?: 'or';
};

type Caller = { source: string; id: string } | null;

function tokens(text: string) {
  return (text.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 12).map(word => '"' + word + '"');
}

// A host-provided ID wins. For CodeAct outside Penguin, look for the script
// path or body in a recent invocation. Never infer identity from recency alone.
function invocation(db: DatabaseSync, id: string, path?: string, body?: string): Caller {
  if (id) return db.prepare("SELECT 1 FROM sessions WHERE source='penguin' AND id=?").get(id)
    ? { source: 'penguin', id } : null;
  if (!path) return null;
  const since = new Date(Date.now() - 15 * 60_000).toISOString();
  const script = body?.trim() ?? '';
  const command = `(instr(search_text,'--query') OR instr(search_text,'query.mjs') OR instr(search_text,'trace.mjs query'))`;
  const match = '(instr(search_text,?) OR instr(search_text,?))';
  for (const byPath of [true, false]) {
    if (!byPath && script.length < 40) break;
    const value = byPath ? path : script;
    // The script write and its invocation can be separate tool calls.
    // A commonly reused script body alone cannot identify a session.
    const hits = db.prepare(`SELECT source,session_id,max(timestamp) AS at FROM messages
      WHERE timestamp>=? AND role<>'tool' ${byPath ? 'AND ' + command + ' AND ' + match : ''}
      GROUP BY source,session_id ${byPath ? '' : 'HAVING max(' + command + ') AND max(' + match + ')'}
      ORDER BY at DESC LIMIT 2`).all(since, value, JSON.stringify(value).slice(1, -1));
    if (!hits.length) continue;
    if (hits.length > 1 && (!byPath || Date.parse(String(hits[0].at)) - Date.parse(String(hits[1].at)) <= 10_000))
      return null;
    return { source: String(hits[0].source), id: String(hits[0].session_id) };
  }
  return null;
}

function searchQuery(db: DatabaseSync, caller: Caller) {
  return function search(text: string, opts: SearchOptions = {}) {
    const max = limit(opts.limit, 20);
    const { contextLimit = 6, snippetTokens } = opts;
    if (!Number.isInteger(contextLimit) || contextLimit < 0 || contextLimit > 6)
      throw RangeError('search() contextLimit must be an integer from 0 to 6');
    if (snippetTokens !== undefined && (!Number.isInteger(snippetTokens) || snippetTokens < 1 || snippetTokens > 64))
      throw RangeError('search() snippetTokens must be an integer from 1 to 64');
    if (!max || !text.trim()) return [];
    const { where, params } = scope(opts, {
      sessionId: 'm.session_id', source: 'm.source', timestamp: 'm.timestamp', project: 's.project',
      projectPath: 'm.project_path', branch: 's.git_branch', cwd: 'm.cwd',
    });
    const visible = `m.visibility IN ('visible'${opts.includeInactive ? ",'inactive'" : ''})` +
      (opts.includeMeta ? '' : ' AND m.is_meta=0');
    const fields = 'm.uuid,m.stable_ref,m.content_type,m.is_meta,m.role,m.timestamp,m.model,m.cwd,m.visibility,m.source';
    const body = snippetTokens === undefined ? 'm.text'
      : `snippet(messages_fts,0,'','','…',${snippetTokens}) AS text,length(m.search_text) AS textLength`;
    const hits = db.prepare(`SELECT ${fields},${body},messages_fts.rank,m.session_id,m.project_path,
      s.title,s.project,s.started_at FROM messages_fts
      CROSS JOIN all_messages m ON m.record_id=messages_fts.rowid
      LEFT JOIN sessions s ON s.source=m.source AND s.id=m.session_id AND s.project_path IS m.project_path
      WHERE messages_fts MATCH ? AND ${visible} AND ${where} ORDER BY messages_fts.rank LIMIT ?`);
    const match = (expression: string) => expression ? hits.all(expression, ...params, max) : [];
    let rows;
    try {
      rows = match(text);
    } catch (error) {
      // FTS interprets punctuation in otherwise ordinary searches as syntax.
      if (!(error instanceof Error) ||
          !/fts5: syntax|no such column|unterminated string|malformed MATCH|unknown special query/i.test(error.message))
        throw error;
      rows = match(tokens(text).join(' '));
    }
    if (!rows.length && opts.fallback === 'or') rows = match(tokens(text).join(' OR '));

    // Select the nearest messages first, then display them chronologically.
    const neighbors = contextLimit && db.prepare(`SELECT * FROM (
      SELECT ${fields},m.text FROM all_messages m WHERE ${visible}
        AND m.source=? AND m.session_id=? AND m.project_path IS ? AND m.uuid<>?
      ORDER BY abs(julianday(m.timestamp)-julianday(?)),m.record_id LIMIT ?
    ) ORDER BY timestamp`);
    return rows.map(({ rank, session_id, project_path, title, project, started_at, ...message }) => {
      const invoking = caller && caller.source === message.source && caller.id === session_id;
      return {
        message: snippetTokens === undefined ? message : { ...message, isSnippet: true },
        session: { id: session_id, title, project, project_path, started_at, source: message.source,
          ...(invoking && { is_invoking: true }) },
        rank,
        context: neighbors ? neighbors.all(message.source, session_id, project_path, message.uuid,
          message.timestamp, contextLimit) : [],
      };
    });
  };
}

export function createQueryApi(db: DatabaseSync, callerId: string, path?: string, body?: string, opened?: Set<string>) {
  const base = primitives(db, prepareRetrieval(db));
  const read = base.resolve;
  if (opened) base.resolve = ref => {
    const bytes = read(ref);
    opened.add(ref);
    return bytes;
  };
  // Sealed legacy archives must remain usable without a schema migration.
  const current = db.prepare("SELECT 1 FROM sqlite_master WHERE name='session_index'").get();
  const caller = invocation(db, callerId, current ? path : undefined, body);
  db.function('invoking_session', () => caller?.id ?? null);
  if (!current) return base;
  return {
    ...base,
    ...messageQueries(db, read, opened),
    ...sessionQueries(db, caller?.id ?? null, caller?.source),
    ...evidenceQueries(db),
    search: searchQuery(db, caller),
  };
}
