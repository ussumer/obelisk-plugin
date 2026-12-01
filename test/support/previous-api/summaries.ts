import type { SQLInputValue } from 'node:sqlite';
import { type Locator, type Source, type Scope, type NativeRecord, type Cite, select } from '../../../src/runtime/types.js';
import type { DatabaseSync } from 'node:sqlite';
import { sessionCatalog } from './sessions.js';

interface SummaryRow extends Locator {
  raw: Uint8Array;
  timestamp: string | null;
  project: string | null;
  project_path: string | null;
}

function textBlocks(content: unknown) {
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
    : null;
}

function recordedSummary(source: Source, row: NativeRecord) {
  switch (source) {
    case 'claude':
      if (row.type === 'system' && row.subtype === 'away_summary')
        return ['away_summary', textBlocks(row.content)];
      if (row.type === 'summary') return ['summary', row.summary];
      if (row.type === 'user' && row.isCompactSummary === true)
        return ['compaction', textBlocks(row.message?.content)];
      break;
    case 'codex':
      if (row.type === 'compacted') return ['compacted', row.payload?.message];
      break;
    case 'dsh': {
      const origin = row.data?.source?.kind;
      if (
        row.type === 'user/message' &&
        ['compact-checkpoint', 'obelisk-context-handoff'].includes(origin ?? '')
      ) {
        return [origin, textBlocks(row.data?.content)];
      }
      break;
    }
    case 'penguin': {
      const p = row.payload;
      if (
        row.type === 'model_msg' &&
        p?.role === 'user' &&
        p.type === 'text' &&
        typeof p.text === 'string' &&
        /^(?:\[context_summary\]|<context_summary>)/.test(p.text)
      ) {
        return ['context_summary', p.text];
      }
    }
  }
  return [];
}

export function recordedSummaries(db: DatabaseSync, visible: string, message: Cite) {
  return function summaries(options: (Scope & { sessions?: string[] }) | string | number = {}) {
    if (typeof options === 'number') options = { limit: options };
    if (typeof options === 'string') options = { sessionId: options };
    const { limit = 100 } = options;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Expected nonnegative limit');
    if (!limit) return [];
    const columns: Record<string, string> = {
      sessionId: 'r.session=?',
      source: 'r.source=?',
      project: 's.project LIKE ?',
      projectPath: 's.project_path=?',
      branch: 's.git_branch=?',
      after: 'julianday(r.timestamp)>julianday(?)',
      before: 'julianday(r.timestamp)<julianday(?)',
    };
    const clauses = ["coalesce(p.visibility,'visible')='visible'"];
    const args: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(options)) {
      if (key === 'limit') continue;
      if (key === 'sessions') {
        if (!Array.isArray(value) || !value.every((id) => typeof id === 'string'))
          throw new Error('Expected session ID list');
        clauses.push('r.session IN (SELECT value FROM json_each(?))');
        args.push(JSON.stringify(value));
      } else {
        if (!Object.hasOwn(columns, key)) throw new Error(`Unknown summaries filter: ${key}`);
        clauses.push(columns[key]);
        if (typeof value === 'string') args.push(value);
      }
    }
    const results = [];
    const rows = select<SummaryRow>(
      db,
      `${sessionCatalog(visible)} SELECT r.*,s.project,s.project_path
      FROM ${visible} r JOIN catalog s ON s.source=r.source AND s.id=r.session
      LEFT JOIN retrieval_policy p ON p.record_id=r.id
      WHERE ${clauses.join(' AND ')} AND (
        (r.source='claude' AND (r.envelope IN ('summary','system') OR (r.envelope='user' AND json_extract(CAST(raw AS TEXT),'$.isCompactSummary')=1)))
        OR (r.source='codex' AND r.envelope='compacted')
        OR (r.source='penguin' AND r.envelope='model_msg' AND r.kind='text')
        OR (r.source='dsh' AND r.envelope='user/message'))
      ORDER BY julianday(r.timestamp) DESC,r.source,r.session,r.segment,r.start`
    ).iterate(...args);
    for (const row of rows) {
      const [kind, content] = recordedSummary(row.source, JSON.parse(Buffer.from(row.raw).toString()));
      if (typeof content !== 'string' || !content.trim()) continue;
      results.push({
        source: kind,
        provider: row.source,
        session_id: row.session,
        timestamp: row.timestamp,
        project: row.project,
        project_path: row.project_path,
        content,
        citation: message(row),
      });
      if (results.length === limit) break;
    }
    return results;
  };
}
