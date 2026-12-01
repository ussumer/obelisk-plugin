import { type Locator, type Scope, type Cite, select } from '../../../src/runtime/types.js';
import type { DatabaseSync } from 'node:sqlite';
import { sessionCatalog } from './sessions.js';

interface EdgeRow extends Locator {
  parent_id: string;
  child_id: string;
  parent_call: string | null;
  indexed: number;
  messageCount: number;
  started_at: string | null;
  ended_at: string | null;
}

export function agentTree(db: DatabaseSync, visible: string, message: Cite) {
  function subagents(options: Scope | string = {}) {
    if (typeof options === 'string') options = { sessionId: options };
    const {
      source = null,
      sessionId = null,
      project = null,
      projectPath = null,
      after = null,
      before = null,
      limit = 100,
    } = options;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Expected nonnegative limit');
    // Each edge must name a parent and a child. Keep the observation even
    // when the other transcript has not yet arrived in this project index.
    const rows = select<EdgeRow>(
      db,
      `${sessionCatalog(visible)}, observations AS (
      SELECT r.*,CASE
        WHEN source='dsh' THEN json_extract(CAST(raw AS TEXT),'$.parentSession')
        WHEN source='codex' AND envelope='session_meta' THEN coalesce(
          json_extract(CAST(raw AS TEXT),'$.payload.source.subagent.thread_spawn.parent_thread_id'),
          json_extract(CAST(raw AS TEXT),'$.payload.source.subagent.parent_thread_id'))
        WHEN source='claude' THEN substr(session,1,instr(session,'/agent-')-1)
        ELSE session END AS parent_id,
        CASE WHEN source='penguin' THEN json_extract(CAST(raw AS TEXT),'$.payload.session_id')
          WHEN source='codex' AND envelope='event_msg' THEN json_extract(CAST(raw AS TEXT),'$.payload.new_thread_id')
          ELSE session END AS child_id,
        CASE WHEN source='codex' AND envelope='event_msg' THEN json_extract(CAST(raw AS TEXT),'$.payload.call_id') END AS parent_call
      FROM ${visible} r WHERE
        (source='penguin' AND envelope='event_msg' AND kind='subagent') OR
        (source='codex' AND (envelope='session_meta' OR kind='collab_agent_spawn_end')) OR
        (source='dsh' AND envelope='session') OR
        (source='claude' AND start=0 AND instr(session,'/agent-')>0)
    ), edges AS (
      SELECT *,row_number() OVER(PARTITION BY source,parent_id,child_id ORDER BY parent_call IS NULL,segment,start) AS n
      FROM observations WHERE typeof(parent_id)='text' AND length(parent_id)>0 AND typeof(child_id)='text'
        AND length(child_id)>0 AND parent_id<>child_id
    ) SELECT e.source,e.session,e.segment,e.start,e.end,e.sha256,e.parent_id,e.child_id,e.parent_call,
      c.id IS NOT NULL AS indexed,coalesce(c.message_count,0) AS messageCount,
      coalesce(c.started_at,e.timestamp) AS started_at,coalesce(c.ended_at,e.timestamp) AS ended_at
      FROM edges e LEFT JOIN catalog c ON c.source=e.source AND c.id=e.child_id
      LEFT JOIN catalog parent ON parent.source=e.source AND parent.id=e.parent_id
      WHERE e.n=1 AND (? IS NULL OR e.source=?) AND (? IS NULL OR e.parent_id=?)
        AND (? IS NULL OR parent.project LIKE ?) AND (? IS NULL OR parent.project_path=?)
        AND (? IS NULL OR julianday(coalesce(c.ended_at,e.timestamp))>julianday(?))
        AND (? IS NULL OR julianday(coalesce(c.started_at,e.timestamp))<julianday(?))
      ORDER BY julianday(coalesce(c.ended_at,e.timestamp)) DESC,e.source,e.parent_id,e.child_id LIMIT ?`
    ).all(
      source,
      source,
      sessionId,
      sessionId,
      project,
      project,
      projectPath,
      projectPath,
      after,
      after,
      before,
      before,
      limit
    );
    return rows.map((row) => ({
      source: row.source,
      session_id: row.parent_id,
      agent_id: row.child_id,
      parent_tool_use_id: row.parent_call,
      indexed: !!row.indexed,
      messageCount: row.messageCount,
      started_at: row.started_at,
      ended_at: row.ended_at,
      citation: message(row),
    }));
  }
  return { subagents };
}
