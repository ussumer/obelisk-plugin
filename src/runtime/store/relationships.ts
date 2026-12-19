import type { DatabaseSync } from 'node:sqlite';
import type { ParsedTranscript } from '../adapters/transcript.js';
import { installWorkflowAgents } from './claude-workflows.js';

export function subagentWriter(db: DatabaseSync) {
  const insert = db.prepare('INSERT INTO subagent_observations VALUES(?,?,?,?)');
  return (record: number | bigint, session: string, parsed: ParsedTranscript) => {
    for (const event of parsed.records) {
      if (event.kind === 'subagent') {
        const parent = event.parentId ?? session;
        const child = event.agentId ?? session;
        if (parent && child && parent !== child)
          insert.run(record, parent, child, event.callId ?? null);
      }
    }
  };
}

// Native observations remain citable even before a child transcript arrives.
// Codex may report the same edge at both ends; prefer the spawn's call ID.
export function installRelationships(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS subagent_observations (
      record_id INTEGER NOT NULL REFERENCES raw_records(id), session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL, parent_tool_use_id TEXT,
      PRIMARY KEY(record_id,session_id,agent_id)
    );
    CREATE VIEW IF NOT EXISTS subagents AS
      WITH observations AS (
        SELECT r.source,r.project_path,r.stable_ref,r.timestamp,r.ingest_seq,
               a.session_id,a.agent_id,a.parent_tool_use_id
        FROM subagent_observations a JOIN logical_records r ON r.id=a.record_id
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
  `);
  installWorkflowAgents(db);
}
