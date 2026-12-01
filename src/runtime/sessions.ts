import type { SQLInputValue } from 'node:sqlite';
import { type Source, type Scope, select } from './types.js';
import type { DatabaseSync } from 'node:sqlite';

interface SessionRow {
  source: Source;
  id: string;
  project_path: string | null;
  project: string | null;
  started_at: string | null;
  ended_at: string | null;
  git_branch: string | null;
  record_count: number;
  message_count: number;
  is_invoking?: boolean;
}
// Session coordinates are (source, id). Two providers may legitimately reuse an ID.
function limitValue(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Expected a nonnegative integer limit');
  return value;
}

export function sessionCatalog(visible: string) {
  return `WITH coordinates AS (
    SELECT r.source,r.session AS id,
      strftime('%Y-%m-%dT%H:%M:%fZ',min(julianday(r.timestamp))) AS started_at,
      strftime('%Y-%m-%dT%H:%M:%fZ',max(julianday(r.timestamp))) AS ended_at,
      count(*) AS record_count,count(CASE WHEN p.visibility='visible' THEN 1 END) AS message_count
    FROM ${visible} r LEFT JOIN retrieval_policy p ON p.record_id=r.id GROUP BY r.source,r.session
  ), native AS (
    SELECT c.*,
      (SELECT path FROM (SELECT CASE r.source
          WHEN 'claude' THEN json_extract(CAST(r.raw AS TEXT),'$.cwd')
          WHEN 'dsh' THEN CASE WHEN r.envelope='session' THEN json_extract(CAST(r.raw AS TEXT),'$.cwd') END
          WHEN 'codex' THEN CASE WHEN r.envelope='session_meta' THEN json_extract(CAST(r.raw AS TEXT),'$.payload.cwd') END
          WHEN 'penguin' THEN CASE WHEN r.envelope='session_meta' THEN json_extract(CAST(r.raw AS TEXT),'$.payload.workspace') END
        END AS path FROM ${visible} r WHERE r.source=c.source AND r.session=c.id
        ORDER BY r.segment,r.start) WHERE typeof(path)='text' AND path<>'' LIMIT 1) AS project_path,
      (SELECT branch FROM (SELECT CASE r.source
          WHEN 'claude' THEN json_extract(CAST(r.raw AS TEXT),'$.gitBranch')
          WHEN 'codex' THEN CASE WHEN r.envelope='session_meta' THEN json_extract(CAST(r.raw AS TEXT),'$.payload.git.branch') END
        END AS branch FROM ${visible} r WHERE r.source=c.source AND r.session=c.id
        ORDER BY r.segment DESC,r.start DESC) WHERE typeof(branch)='text' AND branch<>'' LIMIT 1) AS git_branch
    FROM coordinates c
  ), catalog AS (
    SELECT native.*,CASE WHEN project_path IS NOT NULL THEN
      '-' || replace(trim(replace(project_path,char(92),'/'),'/'),'/','-') END AS project FROM native
  )`;
}

export function sessionDiscovery(db: DatabaseSync, visible: string, invoking: string | null) {
  const catalog = sessionCatalog(visible);
  function mark(row: SessionRow) {
    if (row.source === 'penguin' && row.id === invoking) row.is_invoking = true;
    return row;
  }

  function sessions(options: (Scope & { sessions?: string[] }) | string | number = {}) {
    if (typeof options === 'number') options = { limit: options };
    if (typeof options === 'string') options = { sessionId: options };
    const { sessionId, sessions: ids = [], limit = 50 } = options;
    if (!Array.isArray(ids)) throw new Error('sessions must be a list of session IDs');
    const refs = [...new Set(sessionId === undefined ? ids : [sessionId, ...ids])];
    if (!refs.every((id) => typeof id === 'string' && id)) throw new Error('Expected nonempty session IDs');
    const conditions = [];
    const params: SQLInputValue[] = [];
    const filters: Record<string, string> = {
      source: 'source=?',
      project: 'project LIKE ?',
      projectPath: 'project_path=?',
      branch: 'git_branch=?',
      after: 'julianday(started_at)>julianday(?)',
      before: 'julianday(started_at)<julianday(?)',
    };
    for (const [key, value] of Object.entries(options)) {
      if (['sessionId', 'sessions', 'limit'].includes(key)) continue;
      if (!Object.hasOwn(filters, key)) throw new Error(`Unknown sessions filter: ${key}`);
      conditions.push(filters[key]);
      if (typeof value === 'string') params.push(value);
    }
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const order = 'ended_at DESC,source,id';
    const scoped = `${catalog}, scoped AS (SELECT * FROM catalog ${where})`;
    if (!refs.length)
      return select<SessionRow>(db, `${scoped} SELECT * FROM scoped ORDER BY ${order} LIMIT ?`)
        .all(...params, limitValue(limit))
        .map(mark);
    return select<SessionRow>(
      db,
      `${scoped}, refs AS (SELECT DISTINCT value AS ref FROM json_each(?)),
      matches AS (
        SELECT s.*,row_number() OVER(PARTITION BY ref ORDER BY ${order}) AS n FROM scoped s JOIN refs
        ON s.id=ref OR (instr(s.id,ref)>0 AND NOT EXISTS(SELECT 1 FROM coordinates c WHERE c.id=ref))
      )
      SELECT s.* FROM scoped s WHERE EXISTS (
        SELECT 1 FROM matches m WHERE m.n<=10 AND m.id=s.id AND m.source=s.source
      ) ORDER BY ${order} LIMIT ?`
    )
      .all(...params, JSON.stringify(refs), limitValue(limit))
      .map(mark);
  }

  function overview({ projectPath = process.cwd(), limit = 8, projectLimit = 20 } = {}) {
    limitValue(limit);
    limitValue(projectLimit);
    const groups = new Map();
    const sources = new Map();
    const recent = [];
    let sessionCount = 0;
    // Stream newest first. Only metadata and the requested current-project
    // page enter JS; raw transcripts stay in SQLite.
    for (const row of select<SessionRow>(
      db,
      `${catalog} SELECT * FROM catalog ORDER BY ended_at DESC,source,id`
    ).iterate()) {
      sessionCount++;
      const bySource = sources.get(row.source) ?? {
        source: row.source,
        session_count: 0,
        last_session_at: row.ended_at,
      };
      bySource.session_count++;
      sources.set(row.source, bySource);
      if (row.project_path === null) continue;
      const group = groups.get(row.project_path) ?? {
        project: row.project,
        project_path: row.project_path,
        session_count: 0,
        last_session_at: row.ended_at,
      };
      group.session_count++;
      groups.set(row.project_path, group);
      if (row.project_path === projectPath && recent.length < limit) recent.push(mark(row));
    }
    const selected = groups.get(projectPath);
    return {
      current: { cwd: process.cwd(), session_id: invoking },
      current_project: selected
        ? {
            project: selected.project,
            project_path: projectPath,
            session_total: selected.session_count,
            sessions: recent,
          }
        : null,
      projects: [...groups.values()].slice(0, projectLimit),
      totals: { sessions: sessionCount, projects: groups.size, sources: [...sources.values()] },
    };
  }

  return { sessions, overview };
}
