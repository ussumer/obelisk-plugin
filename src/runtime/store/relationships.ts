import type { DatabaseSync } from 'node:sqlite';

// Native observations remain citable even before a child transcript arrives.
// Codex may report the same edge at both ends; prefer the spawn's call ID.
export function installRelationships(db: DatabaseSync) {
  db.exec(`
    CREATE VIEW IF NOT EXISTS subagents AS
      WITH observations AS (
        SELECT source,project_path,stable_ref,timestamp,ingest_seq,
          CASE
            WHEN source='dsh' THEN json_extract(CAST(raw AS TEXT),'$.parentSession')
            WHEN source='codex' AND envelope='session_meta' THEN coalesce(
              json_extract(CAST(raw AS TEXT),'$.payload.source.subagent.thread_spawn.parent_thread_id'),
              json_extract(CAST(raw AS TEXT),'$.payload.source.subagent.parent_thread_id'))
            WHEN source='claude' THEN substr(session,1,instr(session,'/agent-')-1)
            ELSE session END AS session_id,
          CASE
            WHEN source='penguin' THEN json_extract(CAST(raw AS TEXT),'$.payload.session_id')
            WHEN source='codex' AND envelope='event_msg' THEN json_extract(CAST(raw AS TEXT),'$.payload.new_thread_id')
            ELSE session END AS agent_id,
          CASE WHEN source='codex' AND envelope='event_msg'
            THEN json_extract(CAST(raw AS TEXT),'$.payload.call_id') END AS parent_tool_use_id
        FROM logical_records WHERE
          (source='penguin' AND envelope='event_msg' AND kind='subagent') OR
          (source='codex' AND (envelope='session_meta' OR kind='collab_agent_spawn_end')) OR
          (source='dsh' AND envelope='session') OR
          (source='claude' AND start=0 AND instr(session,'/agent-')>0)
      ), edges AS (
        SELECT o.*,row_number() OVER (
          PARTITION BY o.source,o.session_id,o.agent_id ORDER BY parent_tool_use_id IS NULL,ingest_seq
        ) AS position
        FROM observations o LEFT JOIN sessions p ON p.source=o.source AND p.id=o.session_id
        WHERE typeof(session_id)='text' AND session_id<>'' AND typeof(agent_id)='text' AND agent_id<>''
          AND session_id<>agent_id AND (p.project_path IS NULL OR o.project_path IS NULL OR p.project_path=o.project_path)
      )
      SELECT e.source,e.session_id,e.agent_id,e.project_path,e.parent_tool_use_id,
             c.id IS NOT NULL AS indexed,e.timestamp,e.stable_ref
      FROM edges e LEFT JOIN sessions c ON c.source=e.source AND c.id=e.agent_id AND c.project_path IS e.project_path
      WHERE e.position=1;

    -- Attribute a sidecar only to its adjacent owner transcript, never to a
    -- different project's session that happens to share the same identifier.
    CREATE VIEW IF NOT EXISTS workflows AS
      SELECT w.source,w.session AS session_id,p.project_path,w.run_id,w.name AS workflow_name,
             w.status,w.timestamp,w.segment,w.sha256,f.stable_ref
      FROM workflow_runs w JOIN workflow_refs f USING(segment,sha256)
      LEFT JOIN logical_records p ON p.source=w.source AND p.session=w.session AND p.start=0
        AND p.segment=substr(w.segment,1,instr('/'||w.segment,'/'||w.session||'/workflows/')-1)||w.session||'.jsonl';

    CREATE VIEW IF NOT EXISTS workflow_agents AS
      WITH progress AS (
        SELECT w.*,j.value AS item,j.key AS step
        FROM workflows w JOIN workflow_versions v USING(segment,sha256)
        JOIN json_each(CAST(v.raw AS TEXT),'$.workflowProgress') j
        WHERE j.type='object' AND json_extract(j.value,'$.type')='workflow_agent'
          AND json_type(j.value,'$.agentId')='text' AND json_extract(j.value,'$.agentId')<>''
      ), agents AS (
        SELECT *,json_extract(item,'$.agentId') AS agent_id,
          row_number() OVER (PARTITION BY stable_ref,json_extract(item,'$.agentId') ORDER BY step DESC) AS position
        FROM progress
      )
      SELECT source,session_id,project_path,run_id,agent_id,session_id||'/agent-'||agent_id AS agent_session_id,
        json_extract(item,'$.label') AS label,json_extract(item,'$.state') AS state,stable_ref
      FROM agents WHERE position=1;
  `);
}
