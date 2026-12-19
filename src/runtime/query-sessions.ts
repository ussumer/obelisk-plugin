import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { limit, scope, type QueryScope } from './query-filters.js';

type Options = QueryScope & { sessions?: string[]; includeInactive?: boolean };
type Overview = { project?: string; limit?: number; projectLimit?: number; memoryLimit?: number };
const columns = {
  source: 's.source', sessionId: 's.id', project: 's.project', projectPath: 's.project_path',
  branch: 's.git_branch', timestamp: 's.started_at',
};
const latest = 'coalesce(ended_at, started_at)';

function options(input: Options | number | string): Options {
  if (typeof input === 'number') return { limit: input };
  if (typeof input === 'string') return { sessionId: input };
  return input;
}

function currentProject(db: DatabaseSync, cwd: string, project?: string) {
  const find = (condition: string) => db.prepare(`SELECT project, project_path FROM sessions
    WHERE ${condition} ORDER BY ${latest} DESC LIMIT 1`);
  if (project) {
    const match = find('project LIKE ?').get(project);
    return {
      project: match?.project ?? project, project_path: match?.project_path ?? null, source: 'opts',
      confidence: !match ? 'unknown' : /[%_]/.test(project) ? 'inferred' : 'exact',
    };
  }
  const byPath = find('project_path = ?');
  for (let path = cwd; ; path = dirname(path)) {
    const match = byPath.get(path);
    if (match) return { project: match.project, project_path: match.project_path, source: 'cwd_project_path', confidence: 'exact' };
    if (dirname(path) === path) break;
  }
  const match = db.prepare(`SELECT s.project, s.project_path FROM messages m
    JOIN sessions s ON s.source=m.source AND s.id=m.session_id
    WHERE m.cwd=? AND s.project IS NOT NULL ORDER BY m.timestamp DESC LIMIT 1`).get(cwd);
  if (!match) return null;
  return { project: match.project, project_path: match.project_path, source: 'cwd_messages', confidence: 'inferred' };
}

export function sessionQueries(db: DatabaseSync, current: string | null, callerSource = 'penguin') {
  function sessions(input: Options | number | string = {}) {
    const { sessionId, sessions: ids, ...filters } = options(input);
    const max = limit(filters.limit, 50);
    const { where, params } = scope(filters, columns);
    let condition = where;
    if (sessionId || ids) {
      const refs = [...new Set([...(ids ?? []), ...(sessionId ? [sessionId] : [])])];
      // Exact IDs take precedence even outside the requested scope. Rank fragments within it.
      condition = `(s.source,s.id) IN (
        WITH refs AS MATERIALIZED (SELECT value AS ref, EXISTS(SELECT 1 FROM sessions WHERE id=value) AS exact
          FROM json_each(?) WHERE value<>''),
        hits AS (SELECT s.source,s.id,exact,
            row_number() OVER (PARTITION BY ref ORDER BY s.ended_at DESC,s.source,s.id) AS n
          FROM refs JOIN sessions s ON CASE WHEN exact THEN s.id=ref ELSE instr(s.id,ref)>0 END
          WHERE ${where})
        SELECT source,id FROM hits WHERE exact OR n<=10)`;
      params.unshift(JSON.stringify(refs));
    }
    return db.prepare(`SELECT s.* FROM sessions s WHERE ${condition}
      ORDER BY s.ended_at DESC,s.source,s.id LIMIT ?`).all(...params, max)
      .map(row => row.source === callerSource && row.id === current ? { ...row, is_invoking: true } : row);
  }

  function summaries(input: Options | number | string = {}) {
    const { sessions: ids, ...opts } = options(input);
    const { where, params } = scope(opts, { ...columns, timestamp: 'a.timestamp' });
    if (ids) params.push(JSON.stringify(ids));
    return db.prepare(`SELECT a.*,s.title AS session_title,s.project,
        CASE a.source WHEN 'penguin' THEN 'context_summary' WHEN 'codex' THEN 'compacted'
          WHEN 'dsh' THEN CAST(r.raw AS TEXT)->>'$.data.source.kind'
          WHEN 'claude' THEN CASE r.envelope WHEN 'system' THEN 'away_summary'
            WHEN 'user' THEN 'compaction' ELSE 'summary' END END AS kind
      FROM summaries a JOIN sessions s ON s.source=a.source AND s.id=a.session_id
      JOIN records r ON r.id=a.record_id
      WHERE ${where} ${ids ? 'AND s.id IN (SELECT value FROM json_each(?))' : ''}
        AND a.visibility IN ('visible'${opts.includeInactive === true ? ",'inactive'" : ''})
      ORDER BY a.timestamp DESC,a.record_id DESC LIMIT ?`).all(...params, limit(opts.limit, 100))
      .map(({ source, kind, ...row }) => ({ ...row, provider: source, source: kind }));
  }

  function overview(input: Overview | number | string = {}) {
    const opts = typeof input === 'string' ? { project: input } : typeof input === 'number' ? { limit: input } : input;
    const max = limit(opts.limit, 8);
    const projectLimit = limit(opts.projectLimit, 20);
    limit(opts.memoryLimit, 100);
    const cwd = process.cwd();
    const project = currentProject(db, cwd, opts.project);
    const branches = db.prepare(`SELECT git_branch FROM sessions WHERE project=? AND git_branch<>''
      GROUP BY git_branch ORDER BY max(${latest}) DESC LIMIT 5`);
    // SQLite takes project_path from the row contributing the sole max() aggregate.
    const projects = db.prepare(`SELECT project,project_path,count(*) AS session_count,max(${latest}) AS last_session_at
      FROM sessions WHERE project IS NOT NULL GROUP BY project ORDER BY last_session_at DESC LIMIT ?`)
      .all(projectLimit).map(row => ({
        ...row, memory_count: 0, last_memory_at: null,
        recent_branches: branches.all(row.project).map(b => b.git_branch),
      }));
    const counts = db.prepare('SELECT count(*) AS sessions,count(DISTINCT project) AS projects FROM sessions').get();
    const sources = db.prepare(`SELECT source,count(*) AS session_count,max(${latest}) AS last_session_at
      FROM sessions GROUP BY source ORDER BY last_session_at DESC`).all();
    return {
      current: { cwd, project, session_id: current },
      current_project: project && {
        project: project.project, project_path: project.project_path,
        session_total: db.prepare('SELECT count(*) AS n FROM sessions WHERE project=?').get(project.project)!.n,
        sessions: db.prepare(`SELECT id,title,project,project_path,started_at,ended_at,git_branch,message_count,source
          FROM sessions WHERE project=? ORDER BY ${latest} DESC LIMIT ?`).all(project.project, max),
        memory_total: 0, memories: [],
      },
      projects,
      totals: { ...counts, memories: 0, sources },
    };
  }

  return { sessions, recent: (n = 10) => sessions(n), summaries, overview };
}
