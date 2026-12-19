import { graphNodeRows } from './graph-fts.js';
import { hanFragments } from '../han.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { QueryBinding } from './query-binding.js';
import { hash } from './extractor.js';
import { has } from './binding.js';

import {
  bucketFormat,
  claimWindow,
  evidenceCalendar,
  predicate,
  supportedIn,
  window,
  type Bucket,
  type Range,
  type Window,
} from './temporal.js';
type Options = Range & { limit?: number; cursor?: string; cursors?: Record<string, string> };
type Overview = Options & { bucket?: Bucket; readRefs?: string[] };
type Row = Record<string, unknown>;
type LinkOptions = Options & {
  direction?: 'in' | 'out' | 'both';
  type?: string;
  hops?: number;
  target?: string;
};
function bounded(n: number, min: number, max: number) {
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw Error('Expected an integer in ' + min + '..' + max);
  return n;
}
const topicId = (name: string) => 'topic:' + name;
function clip(text: string): string;
function clip(text: unknown): unknown;
function clip(text: unknown) {
  if (typeof text !== 'string' || text.length <= 160) return text;
  // UTF-16 offsets refer to the decoded field. Leave a crossing code point
  // wholly in the suffix so the preview remains a literal prefix.
  const point = text.codePointAt(159)!;
  return text.slice(0, point > 0xffff ? 159 : 160);
}
function evidenceSpan(start: number, text: string) {
  const excerpt = clip(text);
  const end = start + excerpt.length;
  return { end, excerpt, ...(excerpt.length < text.length ? { fullEnd: start + text.length } : {}) };
}
export function graphQueries(db: DatabaseSync, b: QueryBinding, opened: ReadonlySet<string> = new Set()) {
  const revision = hash(
    JSON.stringify([
      b.workspace,
      b.generation,
      b.prefix,
      b.extracted,
      b.head,
      b.recipe,
      b.review,
      b.phase,
      b.phaseDigest,
      b.validator,
      b.crystals,
    ]),
  );
  // Reuse the finite set of internal statement shapes within this read snapshot.
  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  function prepare(sql: string) {
    const cached = statements.get(sql);
    if (cached) return cached;
    const query = db.prepare(sql);
    statements.set(sql, query);
    return query;
  }
  const many = (sql: string, ...args: SQLInputValue[]) => prepare(sql).all(...args);
  const one = (sql: string, ...args: SQLInputValue[]) => prepare(sql).get(...args);
  function pagination(scope: unknown, o: Options, section?: string) {
    const limit = bounded(o.limit ?? 10, 1, 100),
      cursor = section ? o.cursors?.[section] : o.cursor;
    const key = hash(JSON.stringify([revision, scope, section])).slice(0, 24);
    let offset = 0;
    if (cursor !== undefined) {
      const [k, n, extra] = String(cursor).split('.');
      if (extra !== undefined || k !== key || !/^\d+$/.test(n) || !Number.isSafeInteger(Number(n)))
        throw Error('Invalid cursor for this query or snapshot');
      offset = Number(n);
    }
    return {
      limit,
      offset,
      finish<T>(rows: T[]) {
        const truncated = rows.length > limit;
        return {
          items: rows.slice(0, limit),
          truncated,
          nextCursor: truncated ? key + '.' + (offset + limit) : null,
        };
      },
    };
  }
  function queryPage(
    sql: string,
    args: SQLInputValue[],
    scope: unknown,
    o: Options,
    section: string,
    map: (r: Row) => Row = (r) => r,
  ) {
    const p = pagination(scope, o, section);
    const page = p.finish(many(sql + ' LIMIT ? OFFSET ?', ...args, p.limit + 1, p.offset));
    return { ...page, items: page.items.map(map) };
  }
  // A fourth distinct reference marks overflow. Only drillDown needs the full spans.
  const witnesses = db.prepare(`
    SELECT DISTINCT s.stable_ref FROM support s JOIN evidence e USING(stable_ref)
    WHERE s.owner=? ORDER BY s.stable_ref LIMIT 4`);
  function annotated(edge: Row) {
    const refs = witnesses.all(String(edge.id)).map((s) => s.stable_ref);
    return {
      ...edge,
      reason: clip(edge.reason),
      witnesses: refs.slice(0, 3),
      ...(refs.length > 3 ? { moreWitnesses: true } : {}),
    };
  }
  const gapIndex = !b.requiresRevalidation && has(db, 'extraction_gap');
  const pub = {
    workspace: b.workspace,
    phase: b.phase,
    processed: b.processed,
    extracted: b.extracted,
    head: b.head,
    lagging: b.lagging,
    crystalsCurrent: b.crystals && !b.lagging,
    ...(b.requiresRevalidation ? { requiresRevalidation: true } : {}),
    ...(b.lagging ? { verify: 'Use fts, sessionWindow and resolve against the pinned history head.' } : {}),
  };
  function openDispute(range: Window) {
    if (b.requiresRevalidation) return { sql: "r.type IN ('challenges','contradicts')", args: [] };
    const proof = supportedIn('newer.id,newer.from_id,newer.to_id', range);
    return {
      sql: `r.type IN ('challenges','contradicts') AND NOT EXISTS(
        SELECT 1 FROM evolution newer WHERE newer.type='replaces'
        AND newer.from_id IN(r.from_id,r.to_id) AND ${proof.sql})`,
      args: proof.args,
    };
  }
  function claimState(id: string, stance: unknown, range: Window) {
    const proof = supportedIn('r.id,r.from_id,r.to_id', range);
    const replacement = one(
      `SELECT r.to_id FROM evolution r WHERE r.from_id=? AND r.type='replaces' AND ${proof.sql} LIMIT 1`,
      id,
      ...proof.args,
    );
    if (replacement) return b.requiresRevalidation ? 'unverified' : 'superseded';
    if (stance === 'withdrawn') return 'withdrawn';
    const dispute = openDispute(range);
    if (
      one(
        `SELECT 1 FROM graph_relation r WHERE (r.from_id=? OR r.to_id=?) AND ${proof.sql}
       AND ${dispute.sql} LIMIT 1`,
        id,
        id,
        ...proof.args,
        ...dispute.args,
      )
    )
      return 'disputed';
    return 'active';
  }
  function searchGraph(query: string, o: Options & { kind?: 'claim' | 'entity' | 'crystal' } = {}) {
    if (typeof query !== 'string') throw Error('Expected a search string');
    if (o.cursor !== undefined || o.cursors !== undefined)
      throw Error('searchGraph does not support cursor pagination');
    if (o.kind !== undefined && !['claim', 'entity', 'crystal'].includes(o.kind))
      throw Error('Invalid graph node kind');
    const limit = bounded(o.limit ?? 5, 1, 20),
      range = window(o);
    const result = { ...pub, range, items: [] as Row[], truncated: false };
    const term = query.trim();
    if (!term) return result;
    const filters: string[] = [],
      args: SQLInputValue[] = [];
    const crystals = b.crystals && !b.lagging;
    if (!crystals) filters.push("kind != 'crystal'");
    if (o.kind) {
      filters.push('kind=?');
      args.push(o.kind);
    }
    const w = predicate('n.event_time', range),
      proof = supportedIn('n.id', range),
      mention = predicate('e.event_time', range);
    if (w.args.length) {
      filters.push(
        "((kind!='entity' AND " +
          w.sql +
          " AND (kind!='claim' OR " +
          proof.sql +
          ")) OR (kind='entity' AND EXISTS(SELECT 1 FROM mention m JOIN evidence e USING(stable_ref) WHERE m.entity=n.id AND " +
          mention.sql +
          ')))',
      );
      args.push(...w.args, ...proof.args, ...mention.args);
    }
    const indexed = has(db, 'graph_fts');
    const source = indexed
      ? ''
      : 'WITH nodes(id,kind,topic,subject,statement,name,conclusion,event_time) AS (' +
        graphNodeRows(crystals) +
        ') ';
    // Global BM25 document frequencies include out-of-window records. In a
    // bounded view use only local term matches and the last *visible* mention.
    const scoped = w.args.length > 0;
    const time = scoped
      ? `CASE WHEN n.kind='entity' THEN (SELECT max(e.event_time) FROM mention m JOIN evidence e
          USING(stable_ref) WHERE m.entity=n.id AND ${mention.sql}) ELSE n.event_time END`
      : 'n.event_time';
    const tokens = [...new Set(term.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
    const meaningful = tokens.filter(
      (t) =>
        !/^(a|an|the|what|which|who|where|when|how|is|was|are|were|does|did|do|to|of|for|in|on|at|and|or|whose|has|have|had|be|been|with|by|from|that|this|current|currently|according|facts|fact|listed|list|person|name)$/i.test(
          t,
        ),
    );
    const terms = meaningful.length ? meaningful : tokens;
    const localScore = `(SELECT -coalesce(sum(4*(instr(lower(n.topic),value)>0)+3*(instr(lower(n.subject),value)>0)
          +1.5*(instr(lower(n.statement),value)>0)+2.5*(instr(lower(n.conclusion),value)>0)),0)
          FROM json_each(?))`;
    const fullTextScore = 'bm25(graph_fts,0,0,4,3,1.5,3,2.5,0)';
    const boost = crystals
      ? "CASE WHEN n.kind='crystal' AND EXISTS(SELECT 1 FROM crystal_version v WHERE v.id=n.id AND v.status='confirmed') THEN 1.1 ELSE 1 END"
      : '1';
    const run = (match: string, values: string[], keywords: string[] | null = scoped ? terms : null) =>
      many(
        source +
          'SELECT n.*, ' +
          time +
          ' AS visible_time, ' +
          (keywords ? localScore : fullTextScore) +
          ' * ' +
          boost +
          ' AS rank FROM ' +
          (indexed ? 'graph_fts' : 'nodes') +
          ' n WHERE ' +
          [match, ...filters].join(' AND ') +
          ' ORDER BY rank ASC,visible_time DESC,n.id ASC LIMIT ?',
        ...(scoped ? mention.args : []),
        ...(keywords ? [JSON.stringify(keywords.slice(0, 32))] : []),
        ...values,
        ...args,
        limit + 1,
      );
    let rows: Row[] = [];
    if (indexed) {
      try {
        rows = run('graph_fts MATCH ?', [term]);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !/fts5:|unterminated string|no such column|malformed MATCH|unknown special query/i.test(
            error.message,
          )
        )
          throw error;
      }
      if (!rows.length && terms.length) {
        const quoted = terms.map((t) => '"' + t + '"');
        rows = run('graph_fts MATCH ?', [quoted.join(' AND ')]);
        if (!rows.length && quoted.length > 1) rows = run('graph_fts MATCH ?', [quoted.join(' OR ')]);
      }
    }
    // A literal Han fragment may lie inside a single unicode61 token.
    // Reuse the same type, time and evidence filters on this slower path.
    if (terms.length && (!indexed || (!rows.length && /\p{Script=Han}/u.test(term)))) {
      const field = "concat_ws(' ',n.topic,n.subject,n.statement,n.name,n.conclusion)";
      const needles = terms.slice(0, 32);
      const values = needles.map((t) => '%' + t + '%');
      const match = (op: string) =>
        run('(' + needles.map(() => field + ' LIKE ?').join(op) + ')', values, needles);
      rows = match(' AND ');
      if (!rows.length && needles.length > 1) rows = match(' OR ');
      if (!rows.length && /\p{Script=Han}/u.test(term)) {
        const words = hanFragments(needles);
        // A lone generic word in a longer question is a weak clue. Require
        // two distinct fragments on the same node before following links.
        if (words.length >= 2) {
          rows = run(
            `(SELECT count(*) FROM json_each(?) WHERE instr(lower(${field}),value)>0) >= 2`,
            [JSON.stringify(words)],
            words,
          );
        }
      }
    }
    result.truncated = rows.length > limit;
    result.items = rows.slice(0, limit).map((r) => ({
      id: r.id,
      kind: r.kind,
      topic: r.kind === 'entity' ? null : r.topic,
      topicId: r.topic ? topicId(String(r.topic)) : null,
      subject: r.subject,
      excerpt: clip(r.kind === 'claim' ? r.statement : r.kind === 'entity' ? r.name : r.conclusion),
      event_time: r.visible_time,
      rank: r.rank,
      ...(r.kind === 'claim' ? claimDetails(String(r.id), range) : {}),
      ...(r.kind === 'crystal'
        ? one('SELECT status,groups_count FROM crystal_version WHERE id=?', r.id as string)
        : {}),
    }));
    return result;
  }
  function claimDetails(id: string, range: Window) {
    const details = one('SELECT authority,stance,condition FROM claim_version WHERE id=?', id);
    return { ...details, state: claimState(id, details?.stance, range) };
  }
  function graphOverview(o: Overview = {}) {
    if (o.cursor !== undefined) throw Error('Use cursors for individual overview sections');
    const refs = o.readRefs ?? [...opened];
    if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== 'string'))
      throw Error('Expected readRefs to contain native reference strings');
    const read = JSON.stringify([...new Set(refs)].sort());
    const bucket = o.bucket ?? 'month',
      format = bucketFormat(bucket);
    o = { ...o, limit: bounded(o.limit ?? 6, 1, 20) };
    const range = window(o),
      w = predicate('event_time', range),
      claim = claimWindow('c', range),
      scope = ['overview', range, bucket];
    const workspace = b.workspace ?? String(one('SELECT workspace FROM graph_state')!.workspace);
    const { buckets, counts } = evidenceCalendar(db, workspace, range, format);
    const timeline = new Map(
      buckets.map((r) => [
        String(r.bucket),
        {
          bucket: r.bucket,
          evidence: Number(r.count),
          claims: 0,
          crystals: 0,
        },
      ]),
    );
    for (const row of many(
      `SELECT strftime(?,c.event_time) bucket,count(*) n
      FROM claim_version c WHERE c.event_time IS NOT NULL AND ${claim.sql} GROUP BY 1`,
      format,
      ...claim.args,
    )) {
      const entry = timeline.get(String(row.bucket));
      if (entry) entry.claims = Number(row.n);
    }
    if (b.crystals && !b.lagging) {
      for (const row of many(
        `SELECT strftime(?,event_time) bucket,count(*) n
        FROM crystal_basis b JOIN crystal_version v ON v.id=b.current_id
        WHERE status IN ('confirmed','unreviewed') AND event_time IS NOT NULL AND ${w.sql} GROUP BY 1`,
        format,
        ...w.args,
      )) {
        const entry = timeline.get(String(row.bucket));
        if (entry) entry.crystals = Number(row.n);
      }
    }
    const times = pagination(scope, o, 'timeline');
    const topics = queryPage(
      `WITH seen(ref) AS (SELECT value FROM json_each(?))
       SELECT c.topic,count(DISTINCT c.id) AS count,min(c.event_time) AS first,max(c.event_time) AS last,
         count(DISTINCT json_array(e.source,e.session)) AS sessions,
         count(DISTINCT s.stable_ref) AS evidence,
         count(DISTINCT s.stable_ref) FILTER (WHERE s.stable_ref IN seen) AS readEvidence,
         count(DISTINCT json_array(e.source,e.session)) FILTER (WHERE s.stable_ref IN seen) AS readSessions
       FROM claim_version c JOIN support s ON s.owner=c.id JOIN evidence e USING(stable_ref)
       WHERE c.topic!='' AND e.workspace=? AND ${claim.sql}
       GROUP BY c.topic ORDER BY count DESC,c.topic`,
      [read, workspace, ...claim.args],
      scope,
      o,
      'topics',
      (r) => ({ id: topicId(String(r.topic)), ...r }),
    );
    const crystalPage = (status: 'confirmed' | 'unreviewed') =>
      b.crystals && !b.lagging
        ? queryPage(
            'SELECT id,topic,subject,conclusion AS excerpt,event_time FROM crystal_version JOIN crystal_basis USING(cluster) WHERE id=current_id AND status=? AND ' +
              w.sql +
              ' ORDER BY id',
            [status, ...w.args],
            scope,
            o,
            status,
            (r) => ({ ...r, excerpt: clip(r.excerpt) }),
          )
        : pagination(scope, o, status).finish([]);
    const dispute = openDispute(range);
    const disputes = edgePage(dispute.sql, dispute.args, range, scope, o, 'disputes');
    return {
      ...pub,
      range,
      bucket,
      timeline: times.finish(
        [...timeline.values()].reverse().slice(times.offset, times.offset + times.limit + 1),
      ),
      datedEvidence: buckets.reduce((sum, row) => sum + Number(row.count), 0),
      unknownTime: counts.reduce((sum, row) => sum + Number(row.unknown_time), 0),
      topics,
      confirmed: crystalPage('confirmed'),
      unreviewed: crystalPage('unreviewed'),
      staleCount: has(db, 'crystal_version')
        ? Number(
            one("SELECT count(*) AS n FROM crystal_version WHERE status='stale' AND " + w.sql, ...w.args)!.n,
          )
        : 0,
      excludedUnknownTime: w.args.length
        ? {
            evidence: Number(one('SELECT count(*) AS n FROM evidence WHERE event_time IS NULL')!.n),
            claims: Number(one('SELECT count(*) AS n FROM claim_version WHERE event_time IS NULL')!.n),
          }
        : { evidence: 0, claims: 0 },
      disputes,
      extractionGapCount: !w.args.length
        ? Number(one('SELECT json_array_length(gaps) n FROM extraction_state')?.n ?? 0)
        : gapIndex
          ? Number(
              one(
                'SELECT count(*) n FROM extraction_gap JOIN evidence USING(stable_ref) WHERE ' + w.sql,
                ...w.args,
              )?.n ?? 0,
            )
          : null,
      scannedEmpty: b.coverage.filter((c) => c.status === 'scanned-empty').map((c) => c.source),
      coverageGaps: b.coverage
        .filter((c) => !['scanned', 'scanned-empty'].includes(c.status))
        .map((c) => ({ source: c.source, status: c.status, diagnostic: clip(c.diagnostic) })),
    };
  }
  function edgePage(
    filter: string,
    params: SQLInputValue[],
    range: ReturnType<typeof window>,
    scope: unknown,
    o: Options,
    section: string,
  ) {
    const proof = supportedIn('r.id,r.from_id,r.to_id', range);
    return queryPage(
      'SELECT r.* FROM graph_relation r WHERE (' + filter + ') AND ' + proof.sql + ' ORDER BY r.id',
      [...params, ...proof.args],
      scope,
      o,
      section,
      annotated,
    );
  }
  function claimHistory(id: string, o: Options & { sessions?: boolean } = {}) {
    const range = window(o),
      w = claimWindow('c', range),
      scope = ['history', id, range];
    const topic = id.startsWith('topic:')
      ? id.slice(6)
      : (one('SELECT topic FROM claim_version c WHERE id=? AND ' + w.sql, id, ...w.args)?.topic ??
        one('SELECT topic FROM claim_version c WHERE topic=? AND ' + w.sql + ' LIMIT 1', id, ...w.args)
          ?.topic);
    const filter = topic ? 'c.topic=?' : 'c.id=?',
      value = String(topic || id);
    const selected = ' FROM claim_version c WHERE ' + filter + ' AND ' + w.sql;
    const located = !b.requiresRevalidation && has(db, 'claim_locator');
    const ordered = located
      ? ' FROM claim_version c LEFT JOIN claim_locator l ON l.owner=c.id LEFT JOIN evidence e ON e.stable_ref=l.stable_ref WHERE ' +
        filter +
        ' AND ' +
        w.sql +
        ' ORDER BY c.event_time,e.source,e.session,e.segment,e.native_start,l.stable_ref,l.ordinal,c.id'
      : selected + ' ORDER BY c.event_time,c.id';
    const versions = queryPage(
      'SELECT c.id,subject,statement AS excerpt,authority,stance,condition,c.event_time' + ordered,
      [value, ...w.args],
      scope,
      o,
      'versions',
      (r) => ({ ...r, excerpt: clip(r.excerpt), state: claimState(String(r.id), r.stance, range) }),
    );
    const ids = 'SELECT c.id' + selected;
    const relations = edgePage(
      "r.family IN ('EVOLVES','memory_link') AND (r.from_id IN (" + ids + ') OR r.to_id IN (' + ids + '))',
      [value, ...w.args, value, ...w.args],
      range,
      scope,
      o,
      'relations',
    );
    const sessions = o.sessions
      ? queryPage(
          `SELECT e.source,e.session,count(DISTINCT s.stable_ref) AS evidence,min(e.event_time) AS first,
        max(e.event_time) AS last,min(s.stable_ref) AS witness
       FROM support s JOIN evidence e USING(stable_ref) WHERE s.owner IN (${ids})
       GROUP BY e.source,e.session ORDER BY last DESC,e.source,e.session`,
          [value, ...w.args],
          scope,
          o,
          'sessions',
        )
      : undefined;
    return { topic: topic ?? null, range, versions, relations, ...(sessions ? { sessions } : {}) };
  }
  function linkedMemories(id: string, o: LinkOptions = {}) {
    const direction = o.direction ?? 'out',
      hops = bounded(o.hops ?? 1, 1, 6),
      range = window(o),
      w = predicate('e.event_time', range);
    if (!['in', 'out', 'both'].includes(direction)) throw Error('Expected in, out or both');
    const scope = ['links', id, direction, hops, o.type ?? null, o.target ?? null, range],
      page = pagination(scope, o);
    const where =
      direction === 'in' ? 'r.to_id=?' : direction === 'out' ? 'r.from_id=?' : '(r.from_id=? OR r.to_id=?)';
    const time = ' AND ' + supportedIn('r.id,r.from_id,r.to_id', range).sql;
    const filter =
      "FROM graph_relation r WHERE r.family IN ('memory_link','RELATES_TO') AND " +
      where +
      (o.type ? ' AND r.type=?' : '') +
      time;
    const stmt = db.prepare('SELECT r.* ' + filter + ' ORDER BY r.id LIMIT ?');
    const probe = db.prepare(
      'SELECT 1 ' + filter + ' AND r.id NOT IN (SELECT value FROM json_each(?)) LIMIT 1',
    );
    const eligible = claimWindow('c', range);
    const node = one(
      'SELECT id FROM claim_version c WHERE id=? AND ' +
        eligible.sql +
        ' UNION ALL SELECT id FROM entity WHERE id=?',
      id,
      ...eligible.args,
      id,
    );
    const inRange =
      !w.args.length ||
      one(
        'SELECT 1 FROM evidence e WHERE ' +
          w.sql +
          ' AND stable_ref IN (SELECT stable_ref FROM support WHERE owner=? UNION ALL SELECT stable_ref FROM mention WHERE entity=?) LIMIT 1',
        ...w.args,
        id,
        id,
      );
    const queue = [{ id, path: [] as Row[] }],
      seen = new Set([id]),
      edgeIds = new Set<string>(),
      found: Row[] = [];
    if (!node || !inRange) queue.length = 0;
    let path: Row[] | null = queue.length && o.target === id ? [] : null,
      hopBoundary = false,
      workBoundary = false;
    for (let i = 0; i < queue.length && !workBoundary && path === null; i++) {
      const at = queue[i];
      const args = [at.id, ...(direction === 'both' ? [at.id] : []), ...(o.type ? [o.type] : []), ...w.args];
      if (at.path.length === hops) {
        hopBoundary ||= !!probe.get(...args, JSON.stringify([...edgeIds]));
        continue;
      }
      const rows = stmt.all(...args, 257);
      for (const edge of rows) {
        const next = String(edge.from_id === at.id ? edge.to_id : edge.from_id);
        if (edgeIds.has(String(edge.id))) continue;
        if (edgeIds.size >= 256) {
          workBoundary = true;
          break;
        }
        edgeIds.add(String(edge.id));
        const step = { ...edge, via: at.id, next, depth: at.path.length + 1 };
        found.push(step);
        if (seen.has(next)) continue;
        seen.add(next);
        const trail = [...at.path, step];
        if (next === o.target) {
          path = trail;
          break;
        }
        queue.push({ id: next, path: trail });
      }
      if (rows.length === 257) workBoundary = true;
    }
    const selected = o.target ? (path ?? []) : found;
    const edges = page.finish(selected.slice(page.offset, page.offset + page.limit + 1));
    return {
      range,
      direction,
      hops,
      target: o.target ?? null,
      reachable: o.target ? (path !== null ? true : workBoundary ? null : false) : null,
      bridges: path
        ? path.slice(0, -1).map((e) => {
            const id = String(e.next);
            const entity = one('SELECT name FROM entity WHERE id=?', id);
            return {
              id,
              kind: entity ? 'entity' : 'claim',
              label: entity?.name ?? one('SELECT subject FROM claim_version WHERE id=?', id)?.subject,
            };
          })
        : [],
      edges: { ...edges, items: edges.items.map(annotated) },
      truncated: edges.truncated || workBoundary || hopBoundary,
      boundaries: { work: workBoundary, hops: hopBoundary },
    };
  }
  function drillDown(id: string, o: Options = {}) {
    const range = window(o),
      scope = ['drill', id, range],
      p = pagination(scope, o);
    const proof = supportedIn('r.id,r.from_id,r.to_id', range);
    const w = predicate('event_time', range);
    if (w.args.length) {
      // A known id is not permission to reveal a later version by asking
      // only for its old citations. Check the entire object before paging.
      const claim = claimWindow('c', range);
      if (
        !one(
          `SELECT 1 FROM claim_version c WHERE c.id=? AND ${claim.sql}
          UNION ALL SELECT 1 FROM graph_relation r WHERE r.id=? AND ${proof.sql}
          UNION ALL SELECT 1 FROM mention JOIN evidence USING(stable_ref) WHERE entity=? AND ${w.sql}`,
          id,
          ...claim.args,
          id,
          ...proof.args,
          id,
          ...w.args,
        ) &&
        !(
          has(db, 'crystal_version') &&
          one('SELECT 1 FROM crystal_version WHERE id=? AND ' + w.sql, id, ...w.args)
        )
      )
        return {
          range,
          evidence: p.finish([]),
          missing: ['No published evidence in the requested scope.'],
          missingTruncated: false,
        };
    }
    const members = has(db, 'crystal_member')
      ? many('SELECT contribution FROM crystal_member WHERE version=? ORDER BY claim_id', id)
      : [];
    const missing = new Set<string>();
    const items = members.length
      ? crystalEvidence(members, range, missing).slice(p.offset, p.offset + p.limit + 1)
      : liveEvidence(id, range, p, missing);
    if (!items.length && !p.offset) missing.add('No published evidence in the requested scope.');
    return {
      range,
      evidence: p.finish(items),
      missing: [...missing].slice(0, p.limit),
      missingTruncated: missing.size > p.limit,
    };
  }
  function liveEvidence(id: string, range: Window, p: { limit: number; offset: number }, missing: Set<string>) {
    const proof = supportedIn('r.id,r.from_id,r.to_id', range);
    const w = predicate('e.event_time', range);
    const items: Row[] = [];
    // Keep the order used by existing cursors. A page can straddle direct
    // evidence, entity mentions and witnesses attached to related claims.
    const spans = `WITH spans(priority,owner,stable_ref,path,start,excerpt,role) AS (
      SELECT 0,owner,stable_ref,path,start,excerpt,'support' FROM support WHERE owner=?
      UNION ALL
      SELECT 1,entity,stable_ref,path,start,literal,'mention' FROM mention WHERE entity=?
      UNION ALL
      SELECT CASE WHEN r.type IN ('confirms','supports') THEN 3 ELSE 2 END,r.id,
        s.stable_ref,s.path,s.start,s.excerpt,
        CASE WHEN r.type IN ('confirms','supports') THEN 'corroboration' ELSE 'refutation' END
      FROM graph_relation r JOIN support s ON s.owner=r.id
      WHERE (r.from_id=? OR r.to_id=?) AND
        (r.type IN ('contradicts','challenges','confirms') OR (r.type='supports' AND r.to_id=?))
        AND ${proof.sql}
    )`;
    const args = [id, id, id, id, id, ...proof.args, ...w.args];
    const order = 's.priority,s.owner,s.stable_ref,s.path,s.start';
    const from = 'FROM spans s JOIN evidence e USING(stable_ref)';
    for (const row of many(
      `${spans} SELECT s.stable_ref,e.ref_type,e.speaker,e.source,e.session,e.event_time,
          s.path,s.start,s.excerpt,s.role ${from} WHERE ${w.sql} ORDER BY ${order} LIMIT ? OFFSET ?`,
      ...args, p.limit + 1, p.offset,
    )) {
      items.push({
        ...row,
        path: JSON.parse(String(row.path)),
        ...evidenceSpan(Number(row.start), String(row.excerpt)),
      });
    }
    // Gaps describe the entire object, even when its evidence spans many pages.
    if (gapIndex && one('SELECT 1 FROM extraction_gap LIMIT 1')) {
      const issues = prepare(`${spans} SELECT g.message ${from} JOIN extraction_gap g
        ON g.stable_ref=s.stable_ref AND g.path=s.path AND g.start<=s.start AND g.end>s.start
        WHERE ${w.sql} ORDER BY ${order},g.start,g.message`);
      for (const row of issues.iterate(...args)) {
        missing.add(String(row.message));
        if (missing.size > p.limit) break;
      }
    }
    return items;
  }
  // Crystal contributions are archived snapshots and can outlive their live sources.
  function crystalEvidence(members: Row[], range: Window, missing: Set<string>) {
    const items: Row[] = [];
    const add = (row: Row, role: string) => {
      const time = row.event_time as string | null;
      if ((range.after && (!time || time < range.after)) || (range.before && (!time || time >= range.before)))
        return;
      items.push({ ...row, role });
    };
    for (const r of members) {
      const m = JSON.parse(String(r.contribution));
      for (const s of m.citations) {
        const visible = !!one('SELECT 1 FROM evidence WHERE stable_ref=?', s.stable_ref);
        add(
          {
            stable_ref: s.stable_ref,
            ref_type: s.ref_type,
            speaker: s.speaker,
            source: s.source,
            session: s.session,
            event_time: s.event_time,
            path: JSON.parse(s.path),
            start: s.start,
            ...evidenceSpan(Number(s.start), String(s.excerpt)),
            visible,
          },
          m.objection ? 'refutation' : 'support',
        );
        if (!visible) missing.add('No longer visible: ' + s.stable_ref);
      }
      if (m.origin && !m.citations.some((c: { stable_ref: string }) => c.stable_ref === m.origin.proof)) {
        const proof = one(
          'SELECT stable_ref,ref_type,speaker,source,session,event_time FROM evidence WHERE stable_ref=?',
          m.origin.proof,
        );
        if (proof) add({ ...proof, path: [], start: null, excerpt: null }, 'provenance');
        else missing.add('Missing current provenance: ' + m.origin.proof);
      }
    }
    // Attribute only validator gaps that actually name one of these native
    // evidence units. A rejected model proposal is not a published refutation.
    if (items.length && gapIndex) {
      const issues = db.prepare(`SELECT message FROM extraction_gap
        WHERE stable_ref=? AND path=? AND start<=? AND end>? ORDER BY start,message`);
      for (const s of items) {
        if (s.start === null) continue;
        const start = Number(s.start);
        for (const r of issues.iterate(String(s.stable_ref), JSON.stringify(s.path), start, start))
          missing.add(String(r.message));
      }
    }
    return items;
  }
  return {
    searchGraph,
    graphOverview,
    claimHistory,
    linkedMemories,
    drillDown,
    graphSql: (statement: string, ...params: SQLInputValue[]) => db.prepare(statement).all(...params),
  };
}
