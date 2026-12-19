import type { DatabaseSync } from 'node:sqlite';
import { messageColumns } from './query-messages.js';
import { limit, scope, timeBound, type QueryScope } from './query-filters.js';

type Options = QueryScope & { includeInactive?: boolean };

const sessionJoin = 'LEFT JOIN sessions s ON s.source=e.source AND s.id=e.session_id AND s.project_path IS e.project_path';
const columns = {
  sessionId: 'e.session_id', source: 'e.source', timestamp: 'e.timestamp',
  project: 's.project', projectPath: 'e.project_path', branch: 's.git_branch',
};

function options(input: string | Options): Options {
  return typeof input === 'string' ? { sessionId: input } : input;
}

export function evidenceQueries(db: DatabaseSync) {
  function subagents(input: string | Options = {}) {
    const { after, before, ...opts } = options(input);
    const { where, params } = scope(opts, columns);
    if (after) params.push(timeBound(after));
    if (before) params.push(timeBound(before));
    return db.prepare(`
      SELECT e.*,count(m.record_id) AS messageCount,
        sum(coalesce(m.input_tokens,0)+coalesce(m.output_tokens,0))
          FILTER (WHERE m.input_tokens IS NOT NULL OR m.output_tokens IS NOT NULL) AS total_tokens
      FROM subagents e ${sessionJoin}
      LEFT JOIN messages m ON m.source=e.source AND m.session_id=e.agent_id
        AND m.project_path IS e.project_path
      WHERE ${where}
      GROUP BY e.source,e.session_id,e.agent_id
      HAVING 1 ${after ? 'AND max(m.timestamp)>?' : ''} ${before ? 'AND min(m.timestamp)<?' : ''}
      ORDER BY e.timestamp DESC,e.stable_ref LIMIT ?`
    ).all(...params, limit(opts.limit, 100));
  }

  const runs = `SELECT e.*,CAST(v.raw AS TEXT)->'$.result' AS result_json
    FROM workflows e JOIN workflow_versions v USING(segment,sha256)`;

  function workflows(input: string | Options = {}) {
    const opts = options(input);
    const { where, params } = scope(opts, columns);
    return db.prepare(`${runs} ${sessionJoin} WHERE ${where} ORDER BY e.timestamp DESC,e.stable_ref LIMIT ?`)
      .all(...params, limit(opts.limit, 100));
  }

  function workflowTree(runId: string) {
    const run = db.prepare(`${runs} WHERE e.run_id=? ORDER BY e.timestamp DESC,e.stable_ref LIMIT 1`).get(runId);
    if (!run) return null;
    const agents = db.prepare(`
      SELECT a.*,(SELECT count(*) FROM messages m
        WHERE m.source=a.source AND m.session_id=a.agent_session_id
          AND m.project_path IS a.project_path) AS messageCount
      FROM workflow_agents a WHERE a.stable_ref=? ORDER BY a.agent_id`).all(run.stable_ref);
    return { ...run, result: JSON.parse(String(run.result_json)), agents };
  }

  // The logical tool views already exclude hidden and duplicate records.
  // Neither is superseded evidence, even when includeInactive is requested.
  function fileHistory(filePath: string, opts: Options = {}) {
    const { where, params } = scope(opts, columns);
    return db.prepare(`
      SELECT e.id,e.message_uuid,e.name,e.input_json,e.stable_ref,e.timestamp,e.session_id,s.title,s.project
      FROM tool_calls e ${sessionJoin} WHERE e.file_path=? AND ${where}
      ORDER BY e.timestamp,e.record_id,e.ordinal LIMIT ?`
    ).all(filePath, ...params, limit(opts.limit, 200)).map(({ session_id, title, project, timestamp, ...toolCall }) => ({
      toolCall, session: { id: session_id, title, project }, timestamp, visibility: 'visible',
    }));
  }

  function failures(input: string | Options = {}) {
    const opts = options(input);
    const { where, params } = scope(opts, columns);
    const rows = db.prepare(`
      SELECT e.* FROM tool_results e ${sessionJoin} WHERE e.is_error=1 AND ${where}
      ORDER BY e.timestamp DESC,e.record_id DESC,e.ordinal DESC LIMIT ?`
    ).all(...params, limit(opts.limit, 50));
    const call = db.prepare('SELECT * FROM tool_calls WHERE id=?');
    const session = db.prepare('SELECT * FROM sessions WHERE source=? AND id=? AND project_path IS ?');
    const next = db.prepare(`
      SELECT ${messageColumns} FROM messages
      WHERE source=? AND session_id=? AND project_path IS ? AND timestamp>?
      ORDER BY timestamp,record_id LIMIT 3`);
    return rows.map(result => ({
      toolCall: call.get(result.tool_call_id) ?? null,
      result: { ...result, visibility: 'visible' },
      session: session.get(result.source, result.session_id, result.project_path),
      nextMessages: next.all(result.source, result.session_id, result.project_path, result.timestamp),
      visibility: 'visible',
    }));
  }

  return { subagents, workflows, workflowTree, fileHistory, failures };
}
