import type { SQLInputValue } from 'node:sqlite';
import { type Locator, type Source, type Scope, select } from '../../../src/runtime/types.js';
import type { DatabaseSync } from 'node:sqlite';
import { sessionCatalog } from './sessions.js';

interface Hit extends Locator {
  timestamp: string | null;
  kind: string;
  text: string;
  visibility: string;
  is_meta: number;
  sortTime: number;
  is_invoking?: boolean;
  isSnippet?: boolean;
  context?: Locator[];
}
interface WindowOptions {
  around: Locator;
  relation?: 'parents' | 'timeline';
  includeMeta?: boolean;
  beforeCount?: number;
  afterCount?: number;
}
interface PageOptions {
  source: Source;
  sessionId: string;
  after?: string;
  before?: string;
  limit?: number;
  includeMeta?: boolean;
  cursor?: Pick<Hit, 'source' | 'session' | 'sortTime' | 'segment' | 'start'>;
}
interface SearchOptions extends Scope {
  snippetTokens?: number;
  contextLimit?: number;
  includeMeta?: boolean;
  fallback?: 'or';
}

// Record coordinates break timestamp ties without assuming that two harnesses share IDs.
const fields =
  'r.source,r.session,r.segment,r.start,r.end,r.sha256,r.timestamp,r.kind,policy.role,policy.visibility,policy.is_meta';
const time = 'coalesce(julianday(r.timestamp),-1)';
const position = `(${time},r.segment,r.start)`;

function bounded(n: number, maximum: number) {
  if (!Number.isInteger(n) || n < 0 || n > maximum) throw new Error(`Expected integer from 0 to ${maximum}`);
  return n;
}

export function retrieval(db: DatabaseSync, visible: string, invoking: string | null) {
  const indexed = `FROM ${visible} r JOIN messages_fts ON messages_fts.rowid=r.id JOIN retrieval_policy policy ON policy.record_id=r.id`;
  const visibleMessage = "policy.visibility='visible'";
  const eligible = (includeMeta: boolean) => visibleMessage + (includeMeta ? '' : ' AND policy.is_meta=0');
  function window({
    around,
    includeMeta = false,
    relation = 'timeline',
    beforeCount = 3,
    afterCount = relation === 'parents' ? 0 : 3,
  }: WindowOptions) {
    bounded(beforeCount, 499);
    bounded(afterCount, 499 - beforeCount);
    const { source, session, segment, start, end, sha256 } = around;
    const anchor = select<Hit>(
      db,
      `SELECT ${fields},body AS text,${time} AS sortTime ${indexed}
      WHERE ${visibleMessage} AND source=? AND session=? AND segment=? AND start=? AND end=? AND sha256=?`
    ).get(source, session, segment, start, end, sha256);
    if (!anchor) return null;
    if (relation === 'parents') {
      if (afterCount) throw new Error('A parent path only expands backwards');
      if (source !== 'claude') throw new Error('Native parent UUID lookup requires a Claude transcript');
      const parentId = select<{ parent: string }>(
        db,
        `SELECT json_extract(CAST(raw AS TEXT),'$.parentUuid') AS parent
        FROM records WHERE source=? AND session=? AND segment=? AND start=?`
      );
      const lookup = select<Hit>(
        db,
        `SELECT ${fields},messages_fts.body AS text
        FROM ${visible} r LEFT JOIN messages_fts ON messages_fts.rowid=r.id LEFT JOIN retrieval_policy policy ON policy.record_id=r.id
        WHERE r.source='claude' AND session=? AND json_extract(CAST(raw AS TEXT),'$.uuid')=? LIMIT 2`
      );
      const path: Hit[] = [anchor];
      const seen = new Set();
      let current: Hit | undefined = anchor;
      while (beforeCount && current) {
        const parent: string | undefined = parentId.get(
          source,
          session,
          current.segment,
          current.start
        )?.parent;
        if (!parent) break;
        if (seen.has(parent) || seen.size >= 10000) throw new Error('Invalid parent chain');
        seen.add(parent);
        const candidates = lookup.all(session, parent);
        if (candidates.length > 1) throw new Error('Ambiguous parent UUID');
        current = candidates[0];
        if (current?.segment === anchor.segment && current?.start === anchor.start)
          throw new Error('Parent cycle');
        if (current?.text != null && current.visibility === 'visible' && (includeMeta || !current.is_meta)) {
          if (path.length > beforeCount) return { anchor, messages: path.reverse(), hasMore: true };
          path.push(current);
        }
      }
      return { anchor, messages: path.reverse(), hasMore: false };
    }
    if (relation !== 'timeline') throw new Error('Unknown message relation');
    const sortTime = anchor.sortTime;
    function side(before: boolean, n: number) {
      if (!n) return [];
      const order = before ? 'DESC' : 'ASC';
      return db
        .prepare(
          `SELECT ${fields},body AS text ${indexed} WHERE ${eligible(includeMeta)} AND source=? AND session=?
        AND ${position} ${before ? '<' : '>'} (?,?,?)
        ORDER BY ${time} ${order},r.segment ${order},r.start ${order} LIMIT ?`
        )
        .all(source, session, sortTime, segment, start, n + 1);
    }
    const left = side(true, beforeCount);
    const right = side(false, afterCount);
    return {
      anchor,
      messages: [...left.slice(0, beforeCount).reverse(), anchor, ...right.slice(0, afterCount)],
      hasMore: left.length > beforeCount || right.length > afterCount,
    };
  }

  function messages(options: WindowOptions | PageOptions) {
    if ('around' in options) {
      if ('sessionId' in options) throw new Error('Choose one message locator');
      return window(options);
    }
    const {
      source,
      sessionId,
      after = null,
      before = null,
      limit = 20,
      cursor = null,
      includeMeta = false,
    } = options;
    if (!source || !sessionId) throw new Error('Session pages require source and sessionId');
    bounded(limit, 500);
    if (
      cursor &&
      (cursor.source !== source ||
        cursor.session !== sessionId ||
        !Number.isFinite(cursor.sortTime) ||
        typeof cursor.segment !== 'string' ||
        !Number.isSafeInteger(cursor.start))
    )
      throw new Error('Invalid session page cursor');
    const parameters: SQLInputValue[] = [source, sessionId, after, after, before, before];
    if (cursor) parameters.push(cursor.sortTime, cursor.segment, cursor.start);
    const rows = select<Hit>(
      db,
      `SELECT ${fields},body AS text,${time} AS sortTime ${indexed}
      WHERE ${eligible(includeMeta)} AND r.source=? AND r.session=? AND (? IS NULL OR julianday(timestamp)>julianday(?))
      AND (? IS NULL OR julianday(timestamp)<julianday(?)) ${cursor ? 'AND ' + position + '>(?,?,?)' : ''}
      ORDER BY ${time},r.segment,r.start LIMIT ?`
    ).all(...parameters, limit + 1);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      hasMore && last
        ? { source, session: sessionId, sortTime: last.sortTime, segment: last.segment, start: last.start }
        : null;
    return { anchor: null, messages: page, hasMore, nextCursor };
  }

  function search(query: string, options: SearchOptions = {}) {
    const {
      source = null,
      sessionId = null,
      after = null,
      before = null,
      limit = 20,
      snippetTokens,
      includeMeta = false,
      project = null,
      projectPath = null,
      contextLimit = 6,
      fallback,
    } = options;
    for (const key of Object.keys(options)) {
      if (
        ![
          'source',
          'sessionId',
          'after',
          'before',
          'limit',
          'snippetTokens',
          'includeMeta',
          'project',
          'projectPath',
          'contextLimit',
          'fallback',
        ].includes(key)
      )
        throw new Error(`Unsupported search option: ${key}`);
    }
    bounded(limit, 500);
    bounded(contextLimit, 6);
    if (fallback !== undefined && fallback !== 'or') throw new Error('Expected fallback: or');
    if (snippetTokens === 0) throw new Error('snippetTokens must be positive');
    const body =
      snippetTokens === undefined ? 'body' : `snippet(messages_fts,0,'[',']','…',${bounded(snippetTokens, 64)})`;
    const scoped = project !== null || projectPath !== null;
    const scopeClause = scoped
      ? `AND (r.source,r.session) IN (SELECT source,id FROM catalog
      WHERE (? IS NULL OR project LIKE ?) AND (? IS NULL OR project_path=?))`
      : '';
    const statement = select<Hit>(
      db,
      `${scoped ? sessionCatalog(visible) : ''}
      SELECT ${fields},${body} AS text,rank ${snippetTokens === undefined ? '' : ',length(body) AS textLength'}
      ${indexed} WHERE ${eligible(includeMeta)} AND messages_fts MATCH ?
      AND (? IS NULL OR r.source=?) AND (? IS NULL OR r.session=?)
      AND (? IS NULL OR julianday(timestamp)>=julianday(?)) AND (? IS NULL OR julianday(timestamp)<julianday(?))
      ${scopeClause} ORDER BY rank,r.source,r.session,r.segment,r.start LIMIT ?`
    );
    const params = [source, source, sessionId, sessionId, after, after, before, before];
    if (scoped) params.push(project, project, projectPath, projectPath);
    const matches = (expression: string) => statement.all(expression, ...params, limit);
    const safeMatch = (operator: string) => {
      const tokens = (query.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 12);
      return tokens.length ? matches(tokens.map((word) => '"' + word + '"').join(operator)) : [];
    };
    let hits: Hit[];
    try {
      hits = matches(query);
    } catch (error) {
      if (!/fts5:|unterminated string|no such column:/i.test(String(error))) throw error;
      hits = safeMatch(' AND ');
    }
    if (!hits.length && fallback === 'or') hits = safeMatch(' OR ');
    const neighbors =
      contextLimit && hits.length
        ? select<Hit>(
            db,
            `SELECT * FROM (
      SELECT ${fields},body AS text ${indexed} WHERE r.source=? AND r.session=?
      AND (r.segment,r.start)!=(?,?) AND ${eligible(includeMeta)}
      ORDER BY abs(julianday(r.timestamp)-julianday(?)),r.id LIMIT ?
    ) ORDER BY julianday(timestamp),segment,start`
          )
        : null;
    for (const hit of hits) {
      if (hit.source === 'penguin' && hit.session === invoking) hit.is_invoking = true;
      if (snippetTokens !== undefined) hit.isSnippet = true;
      hit.context = neighbors
        ? neighbors.all(hit.source, hit.session, hit.segment, hit.start, hit.timestamp, contextLimit)
        : [];
    }
    return hits;
  }
  return { search, messages };
}
