import { graphNodeRows } from './graph-fts.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { QueryBinding } from './query-binding.js';
import { hash } from './extractor.js';
import { has } from './binding.js';

type Range = { after?: string; before?: string };
type Options = Range & { limit?: number; cursor?: string; cursors?: Record<string, string> };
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
function utc(value?: string) {
  if (value === undefined) return null;
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\d(?:T.*(?:Z|[+-]\d\d:\d\d))?$/i.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw Error('Expected date or timestamp with timezone');
  return new Date(value).toISOString();
}
function window(o: Range) {
  const after = utc(o.after),
    before = utc(o.before);
  if (after && before && after >= before) throw Error('Expected after < before');
  return { after, before };
}
function predicate(col: string, r: ReturnType<typeof window>) {
  return {
    sql: [...(r.after ? [col + '>=?'] : []), ...(r.before ? [col + '<?'] : [])].join(' AND ') || '1',
    args: [r.after, r.before].filter((x): x is string => x !== null),
  };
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
export function graphQueries(db: DatabaseSync, b: QueryBinding) {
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
    ]),
  );
  const many = (sql: string, ...args: SQLInputValue[]) => db.prepare(sql).all(...args);
  const one = (sql: string, ...args: SQLInputValue[]) => db.prepare(sql).get(...args);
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
    return p.finish(many(sql + ' LIMIT ? OFFSET ?', ...args, p.limit + 1, p.offset).map(map));
  }
  function citations(owner: string): Row[] {
    return many(
      'SELECT s.stable_ref,e.ref_type,e.speaker,e.source,e.session,e.event_time,s.path,s.start,s.excerpt AS excerpt FROM support s JOIN evidence e USING(stable_ref) WHERE owner=? ORDER BY stable_ref,path,start',
      owner,
    ).map((s) => ({
      ...s,
      path: JSON.parse(String(s.path)),
      ...evidenceSpan(Number(s.start), String(s.excerpt)),
    }));
  }
  function annotated(edge: Row) {
    const refs = [...new Set(citations(String(edge.id)).map((s) => s.stable_ref))];
    return {
      ...edge,
      reason: clip(edge.reason),
      witnesses: refs.slice(0, 3),
      ...(refs.length > 3 ? { moreWitnesses: true } : {}),
    };
  }
  const extractionGaps: string[] = JSON.parse(String(one('SELECT gaps FROM extraction_state')?.gaps ?? '[]'));
  const pub = {
    workspace: b.workspace,
    phase: b.phase,
    processed: b.processed,
    extracted: b.extracted,
    head: b.head,
    lagging: b.lagging,
    crystalsCurrent: b.crystals && !b.lagging,
    ...(b.lagging ? { verify: 'Use fts, sessionWindow and resolve against the pinned history head.' } : {}),
  };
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
      mention = predicate('e.event_time', range);
    if (w.args.length) {
      filters.push(
        "((kind!='entity' AND " +
          w.sql +
          ") OR (kind='entity' AND EXISTS(SELECT 1 FROM mention m JOIN evidence e USING(stable_ref) WHERE m.entity=n.id AND " +
          mention.sql +
          ')))',
      );
      args.push(...w.args, ...mention.args);
    }
    const indexed = has(db, 'graph_fts');
    const source = indexed
      ? ''
      : 'WITH nodes(id,kind,topic,subject,statement,name,conclusion,event_time) AS (' +
        graphNodeRows(crystals) +
        ') ';
    // FTS5 weights follow physical column order, including UNINDEXED columns.
    const score = indexed ? 'bm25(graph_fts,0,0,4,3,1.5,3,2.5,0)' : '0.0';
    const run = (match: string, values: string[]) =>
      many(
        source +
          'SELECT n.*, ' +
          score +
          ' AS rank FROM ' +
          (indexed ? 'graph_fts' : 'nodes') +
          ' n WHERE ' +
          [match, ...filters].join(' AND ') +
          ' ORDER BY rank ASC,n.event_time DESC,n.id ASC LIMIT ?',
        ...values,
        ...args,
        limit + 1,
      );
    const tokens = [...new Set(term.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
    const meaningful = tokens.filter(
      (t) =>
        !/^(a|an|the|what|which|who|where|when|how|is|was|are|were|does|did|do|to|of|for|in|on|at|and|or|whose|has|have|had|be|been|with|by|from|that|this|current|currently|according|facts|fact|listed|list|person|name)$/i.test(
          t,
        ),
    );
    const terms = meaningful.length ? meaningful : tokens;
    let rows: Row[] = [];
    if (indexed) {
      try {
        rows = run('graph_fts MATCH ?', [term]);
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !/fts5:|unterminated string|no such column|malformed MATCH|unknown special query/i.test(error.message)
        )
          throw error;
      }
      if (!rows.length && terms.length) {
        const quoted = terms.map((t) => '"' + t + '"');
        rows = run('graph_fts MATCH ?', [quoted.join(' AND ')]);
        if (!rows.length && quoted.length > 1) rows = run('graph_fts MATCH ?', [quoted.join(' OR ')]);
      }
    } else if (terms.length) {
      const field =
        "(coalesce(topic,'')||' '||coalesce(subject,'')||' '||coalesce(statement,'')||' '||coalesce(name,'')||' '||coalesce(conclusion,'')) LIKE ?";
      const values = terms.map((t) => '%' + t + '%');
      rows = run('(' + terms.map(() => field).join(' AND ') + ')', values);
      if (!rows.length && terms.length > 1)
        rows = run('(' + terms.map(() => field).join(' OR ') + ')', values);
    }
    result.truncated = rows.length > limit;
    result.items = rows.slice(0, limit).map((r) => ({
      id: r.id,
      kind: r.kind,
      topic: r.kind === 'entity' ? null : r.topic,
      topicId: r.topic ? topicId(String(r.topic)) : null,
      subject: r.subject,
      excerpt: clip(r.kind === 'claim' ? r.statement : r.kind === 'entity' ? r.name : r.conclusion),
      event_time: r.event_time,
      rank: r.rank,
      ...(r.kind === 'claim'
        ? one('SELECT authority,stance,condition FROM claim_version WHERE id=?', r.id as string)
        : {}),
      ...(r.kind === 'crystal' ? one('SELECT status FROM crystal_version WHERE id=?', r.id as string) : {}),
    }));
    return result;
  }
  function graphOverview(o: Options = {}) {
    if (o.cursor !== undefined || o.cursors !== undefined)
      throw Error(
        'graphOverview does not support cursor pagination; use searchGraph(query, { limit: 5 }) to locate specific nodes',
      );
    o = { ...o, limit: bounded(o.limit ?? 6, 1, 20) };
    const range = window(o),
      w = predicate('event_time', range),
      scope = ['overview', range];
    const topics = queryPage(
      "SELECT topic,count(*) AS count FROM claim_version WHERE topic!='' AND " +
        w.sql +
        ' GROUP BY topic ORDER BY count DESC, topic ASC',
      w.args,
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
    const disputes = edgePage(
      "r.type IN ('challenges','contradicts') AND NOT EXISTS(SELECT 1 FROM evolution newer WHERE newer.type='replaces' AND newer.from_id IN(r.from_id,r.to_id)" +
        (w.args.length
          ? ' AND NOT EXISTS(SELECT 1 FROM support s JOIN evidence e USING(stable_ref) WHERE s.owner IN(newer.id,newer.from_id,newer.to_id) AND (e.event_time IS NULL OR NOT (' +
            w.sql +
            ')))'
          : '') +
        ')',
      w.args,
      range,
      scope,
      o,
      'disputes',
    );
    return {
      ...pub,
      range,
      topics: { ...topics, nextCursor: null },
      confirmed: { ...crystalPage('confirmed'), nextCursor: null },
      unreviewed: { ...crystalPage('unreviewed'), nextCursor: null },
      staleCount: has(db, 'crystal_version')
        ? Number(one("SELECT count(*) AS n FROM crystal_version WHERE status='stale'")!.n)
        : 0,
      excludedUnknownTime: w.args.length
        ? {
            evidence: Number(one('SELECT count(*) AS n FROM evidence WHERE event_time IS NULL')!.n),
            claims: Number(one('SELECT count(*) AS n FROM claim_version WHERE event_time IS NULL')!.n),
          }
        : { evidence: 0, claims: 0 },
      disputes: { ...disputes, nextCursor: null },
      extractionGapCount: extractionGaps.length,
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
    const w = predicate('e.event_time', range);
    // Reject undated or out-of-window support for a bounded query.
    const restricted = w.args.length
      ? ' AND NOT EXISTS(SELECT 1 FROM support s JOIN evidence e USING(stable_ref) WHERE s.owner IN(r.id,r.from_id,r.to_id) AND (e.event_time IS NULL OR NOT (' +
        w.sql +
        ')))'
      : '';
    return queryPage(
      'SELECT r.* FROM graph_relation r WHERE (' + filter + ')' + restricted + ' ORDER BY r.id',
      [...params, ...w.args],
      scope,
      o,
      section,
      annotated,
    );
  }
  function claimHistory(id: string, o: Options = {}) {
    const topic = id.startsWith('topic:')
      ? id.slice(6)
      : (one('SELECT topic FROM claim_version WHERE id=?', id)?.topic ??
        one('SELECT topic FROM claim_version WHERE topic=? LIMIT 1', id)?.topic);
    const range = window(o),
      w = predicate('event_time', range),
      scope = ['history', id, range];
    const filter = topic ? 'topic=?' : 'id=?',
      value = String(topic || id);
    const versions = queryPage(
      'SELECT id,subject,statement AS excerpt,authority,stance,condition,event_time FROM claim_version WHERE ' +
        filter +
        ' AND ' +
        w.sql +
        ' ORDER BY event_time,id',
      [value, ...w.args],
      scope,
      o,
      'versions',
      (r) => ({ ...r, excerpt: clip(r.excerpt) }),
    );
    const ids = 'SELECT id FROM claim_version WHERE ' + filter + ' AND ' + w.sql;
    const relations = edgePage(
      "r.family IN ('EVOLVES','memory_link') AND (r.from_id IN (" + ids + ') OR r.to_id IN (' + ids + '))',
      [value, ...w.args, value, ...w.args],
      range,
      scope,
      o,
      'relations',
    );
    return { topic: topic ?? null, range, versions, relations };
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
    const time = w.args.length
      ? ' AND NOT EXISTS(SELECT 1 FROM (SELECT stable_ref FROM support WHERE owner IN (r.id,r.from_id,r.to_id)) x JOIN evidence e USING(stable_ref) WHERE e.event_time IS NULL OR NOT (' +
        w.sql +
        '))'
      : '';
    const filter =
      "FROM graph_relation r WHERE r.family IN ('memory_link','RELATES_TO') AND " +
      where +
      (o.type ? ' AND r.type=?' : '') +
      time;
    const stmt = db.prepare('SELECT r.* ' + filter + ' ORDER BY r.id LIMIT ?');
    const probe = db.prepare(
      'SELECT 1 ' + filter + ' AND r.id NOT IN (SELECT value FROM json_each(?)) LIMIT 1',
    );
    const node = one(
      'SELECT id FROM claim_version WHERE id=? UNION ALL SELECT id FROM entity WHERE id=?',
      id,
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
        const step = { ...annotated(edge), via: at.id, next, depth: at.path.length + 1 };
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
      edges,
      truncated: edges.truncated || workBoundary || hopBoundary,
      boundaries: { work: workBoundary, hops: hopBoundary },
    };
  }
  function drillDown(id: string, o: Options = {}) {
    const range = window(o),
      scope = ['drill', id, range],
      p = pagination(scope, o);
    const items: Row[] = [],
      missing: string[] = [];
    const add = (row: Row, role: string) => {
      const time = row.event_time as string | null;
      if ((range.after && (!time || time < range.after)) || (range.before && (!time || time >= range.before)))
        return;
      items.push({ ...row, role });
    };
    for (const s of citations(id)) add(s, 'support');
    for (const s of many(
      'SELECT m.stable_ref,m.path,m.start,m.literal AS excerpt,e.ref_type,e.speaker,e.source,e.session,e.event_time FROM mention m JOIN evidence e USING(stable_ref) WHERE entity=? ORDER BY stable_ref,path,start',
      id,
    ))
      add(
        {
          ...s,
          path: JSON.parse(String(s.path)),
          ...evidenceSpan(Number(s.start), String(s.excerpt)),
        },
        'mention',
      );
    for (const r of many(
      "SELECT id FROM graph_relation WHERE type IN ('contradicts','challenges') AND (from_id=? OR to_id=?) ORDER BY id",
      id,
      id,
    ))
      for (const s of citations(String(r.id))) add(s, 'refutation');
    for (const r of many(
      "SELECT id FROM graph_relation WHERE (type='supports' AND to_id=?) OR (type='confirms' AND (from_id=? OR to_id=?)) ORDER BY id",
      id,
      id,
      id,
    ))
      for (const s of citations(String(r.id))) add(s, 'corroboration');
    if (has(db, 'crystal_member')) {
      for (const r of many('SELECT contribution FROM crystal_member WHERE version=? ORDER BY claim_id', id)) {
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
          if (!visible) missing.push('No longer visible: ' + s.stable_ref);
        }
        if (m.origin && !m.citations.some((c: { stable_ref: string }) => c.stable_ref === m.origin.proof)) {
          const proof = one(
            'SELECT stable_ref,ref_type,speaker,source,session,event_time FROM evidence WHERE stable_ref=?',
            m.origin.proof,
          );
          if (proof) add({ ...proof, path: [], start: null, excerpt: null }, 'provenance');
          else missing.push('Missing current provenance: ' + m.origin.proof);
        }
      }
    }
    // Attribute only validator gaps that actually name one of these native
    // evidence units. A rejected model proposal is not a published refutation.
    if (items.length && extractionGaps.length && has(db, 'extraction_attempt')) {
      const locations = new Set(items.map((s) => JSON.stringify([s.stable_ref, s.path, s.start])));
      const packets = new Map<string, { e: string; ref: string; path: unknown; start: number }[]>();
      for (const gap of extractionGaps) {
        const match = /^([a-f0-9]{64}): (.+\b(e\d+))$/.exec(gap);
        if (!match) continue;
        if (!packets.has(match[1])) {
          const input = one(
            'SELECT input FROM extraction_attempt WHERE key=? AND error IS NULL ORDER BY id DESC LIMIT 1',
            match[1],
          )?.input;
          packets.set(match[1], input ? JSON.parse(String(input)).evidence : []);
        }
        if (
          packets
            .get(match[1])!
            .some((u) => u.e === match[3] && locations.has(JSON.stringify([u.ref, u.path, u.start])))
        )
          missing.push(match[2]);
      }
    }
    if (!items.length) missing.push('No published evidence in the requested scope.');
    return {
      range,
      evidence: p.finish(items.slice(p.offset, p.offset + p.limit + 1)),
      missing: [...new Set(missing)].slice(0, p.limit),
      missingTruncated: new Set(missing).size > p.limit,
    };
  }
  return {
    searchGraph,
    graphOverview,
    claimHistory,
    linkedMemories,
    drillDown,
    graphSql: (statement: string, ...params: SQLInputValue[]) => many(statement, ...params),
  };
}
