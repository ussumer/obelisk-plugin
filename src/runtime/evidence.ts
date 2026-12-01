import {
  type Locator,
  type Source,
  type Citation,
  type MessageRef,
  type RecordRef,
  type SessionRef,
  type ChainRef,
  select,
} from './types.js';
import type { DatabaseSync } from 'node:sqlite';
import { logicalView } from './dsh-seeds.js';
import { recordedSummaries } from './summaries.js';
import { agentTree } from './subagents.js';
import { toolHistory } from './tool-history.js';
import { sessionDiscovery } from './sessions.js';
import { retrieval } from './retrieval.js';
import { nativeWorkflows, runBytes } from './workflows.js';
import { createHash } from 'node:crypto';

const fields = 'source,session,segment,start,end,sha256';

export function message(row: Locator): MessageRef {
  const { source, session, segment, start, end, sha256 } = row;
  if (
    ![source, session, segment, sha256].every((v) => typeof v === 'string' && v) ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    end <= start ||
    start < 0
  ) {
    throw new Error('Incomplete evidence locator; select source,session,segment,start,end,sha256');
  }
  return { type: 'message', source, session, segment, start, end, sha256 };
}

export function resolve(db: DatabaseSync, row: Locator) {
  const { source, session, segment, start, end, sha256 } = message(row);
  const record = select<{ raw: Uint8Array }>(
    db,
    'SELECT raw FROM records WHERE source=? AND session=? AND segment=? AND start=? AND end=? AND sha256=?'
  ).get(source, session, segment, start, end, sha256);
  if (!record || createHash('sha256').update(record.raw).digest('hex') !== sha256)
    throw new Error('Invalid trace citation');
  return Buffer.from(record.raw);
}

export function evidence(db: DatabaseSync, caller?: string) {
  const has = (name: string) => !!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name);
  const physical = has('visible_records') ? 'visible_records' : 'records';
  const visible = logicalView(db);
  const invoking =
    caller && db.prepare(`SELECT 1 FROM ${visible} WHERE source='penguin' AND session=? LIMIT 1`).get(caller)
      ? caller
      : null;
  function session(source: Source, sessionId: string): SessionRef {
    // The append-only importer guarantees every segment prefix remains immutable.
    const ends = select<Locator>(
      db,
      `WITH tails AS (
      SELECT segment,max(start) AS start FROM ${physical} WHERE source=? AND session=? GROUP BY segment
    ) SELECT ${fields} FROM records JOIN tails USING(segment,start)
      WHERE source=? AND session=? ORDER BY segment`
    )
      .all(source, sessionId, source, sessionId)
      .map(message);
    if (!ends.length) throw new Error('Unknown session');
    return { type: 'session', source, session: sessionId, ends };
  }

  function workflow(source: Source, sessionId: string, ...callIds: string[]): ChainRef {
    if (!callIds.length) throw new Error('Specify tool call IDs for this workflow');
    const rows = new Map<string, MessageRef>();
    const ids = [...new Set(callIds)];
    for (const id of ids) {
      const args = [source, sessionId, id];
      const hits =
        source === 'penguin'
          ? select<Locator>(
              db,
              `SELECT ${fields} FROM records
        WHERE source=? AND session=? AND call_id=?`
            ).all(...args)
          : select<Locator>(
              db,
              `SELECT ${fields} FROM ${visible} r JOIN record_calls c ON c.record_id=r.id
          WHERE r.source=? AND r.session=? AND c.call_id=?`
            ).all(...args);
      if (!hits.length) throw new Error(`Unknown workflow call: ${id}`);
      for (const hit of hits) rows.set(JSON.stringify([hit.segment, hit.start]), message(hit));
    }
    const members = [...rows.values()].sort(
      (a, b) => a.segment.localeCompare(b.segment) || a.start - b.start
    );
    return { type: 'workflow', source, session: sessionId, callIds: ids, members };
  }

  function* rawRecords(ref: Citation) {
    if (ref.type === 'workflow-run') {
      yield runBytes(db, ref);
      return;
    }
    if (ref.type === 'message' || ref.type === undefined) {
      yield resolve(db, ref);
      return;
    }
    const sessionRef = ref.type === 'session';
    if (!sessionRef && ref.type !== 'workflow') throw new Error('Unknown evidence type');
    const members = sessionRef ? ref.ends : ref.members;
    if (!Array.isArray(members) || !members.length) throw new Error('Empty evidence');
    for (const member of members) {
      if (member.source !== ref.source || member.session !== ref.session)
        throw new Error('Mixed session evidence');
      const bytes = resolve(db, member);
      if (!sessionRef) {
        yield bytes;
        continue;
      }
      for (const row of select<Locator>(
        db,
        `SELECT ${fields} FROM records WHERE source=? AND session=? AND segment=? AND end<=?
        ORDER BY start`
      ).iterate(member.source, member.session, member.segment, member.end))
        yield resolve(db, row);
    }
  }
  // Character windows operate on one visible JSONL record. Keep the byte
  // iterator for previously issued citations, including archived segments.
  function raw(ref: Citation): ReturnType<typeof rawRecords>;
  function raw(
    ref: RecordRef,
    options: { offset?: number; limit?: number }
  ): {
    text: string;
    totalLength: number;
    offset: number;
    limit: number;
    hasMore: boolean;
    visibility: string;
  } | null;
  function raw(ref: Citation, options?: { offset?: number; limit?: number }) {
    if (options === undefined) return rawRecords(ref);
    if (ref.type !== 'message' && ref.type !== undefined)
      throw new Error('Windowed raw requires a message citation');
    const { offset = 0, limit = 10000 } = options;
    if (![offset, limit].every((n) => Number.isSafeInteger(n) && n >= 0))
      throw new Error('Expected nonnegative integer offset and limit');
    const { source, session, segment, start, end, sha256 } = message(ref);
    const row = select<{ raw: Uint8Array }>(
      db,
      `SELECT r.raw FROM ${visible} r LEFT JOIN retrieval_policy p ON p.record_id=r.id
      WHERE r.source=? AND r.session=? AND r.segment=? AND r.start=? AND r.end=? AND r.sha256=?
      AND coalesce(p.visibility,'visible')='visible'`
    ).get(source, session, segment, start, end, sha256);
    if (!row) return null;
    if (createHash('sha256').update(row.raw).digest('hex') !== sha256)
      throw new Error('Invalid trace citation');
    const line = Buffer.from(row.raw)
      .toString('utf8')
      .replace(/\r?\n$/, '');
    return {
      text: line.slice(offset, offset + limit),
      totalLength: line.length,
      offset,
      limit,
      hasMore: limit < line.length - offset,
      visibility: 'visible',
    };
  }
  return {
    message,
    session,
    toolChain: workflow,
    workflow,
    raw,
    summaries: recordedSummaries(db, visible, message),
    ...agentTree(db, visible, message),
    ...toolHistory(db, visible, message),
    ...nativeWorkflows(db, message, visible),
    ...retrieval(db, visible, invoking),
    ...sessionDiscovery(db, visible, invoking),
  };
}
