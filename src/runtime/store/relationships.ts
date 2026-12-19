import type { DatabaseSync } from 'node:sqlite';
import type { ParsedTranscript } from '../adapters/transcript.js';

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

// Only read the observation we cite. A Codex spawn describes the new agent,
// while a child's session metadata describes the agent itself.
function detail(codex: string, claude: string, penguin: string) {
  const field = (path: string) =>
    `CASE WHEN json_type(doc,'$.${path}')='text' THEN doc->>'$.${path}' END`;
  return `CASE e.source
    WHEN 'codex' THEN CASE WHEN e.session=e.session_id THEN ${field('payload.new_agent_' + codex)}
      ELSE coalesce(${field('payload.agent_' + codex)},${field('payload.source.subagent.thread_spawn.agent_' + codex)}) END
    WHEN 'claude' THEN ${field(claude)}
    WHEN 'penguin' THEN ${field('payload.' + penguin)}
  END`;
}

// Native observations remain citable even before a child transcript arrives.
// Codex may report the same edge at both ends; prefer the spawn's call ID.
export function installSubagents(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS subagent_observations (
      record_id INTEGER NOT NULL REFERENCES raw_records(id), session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL, parent_tool_use_id TEXT,
      PRIMARY KEY(record_id,session_id,agent_id)
    );
    DROP VIEW IF EXISTS subagents;
    CREATE VIEW subagents AS
      WITH observations AS (
        SELECT r.id,r.source,r.session,r.project_path,r.stable_ref,r.timestamp,r.ingest_seq,
               a.session_id,a.agent_id,a.parent_tool_use_id
        FROM subagent_observations a JOIN logical_records r ON r.id=a.record_id
      ), edges AS (
        SELECT o.*,row_number() OVER (
          PARTITION BY o.source,o.session_id,o.agent_id ORDER BY parent_tool_use_id IS NULL,ingest_seq
        ) AS position
        FROM observations o LEFT JOIN session_index p ON p.source=o.source AND p.id=o.session_id
        WHERE typeof(session_id)='text' AND session_id<>'' AND typeof(agent_id)='text' AND agent_id<>''
          AND session_id<>agent_id AND (p.project_path IS NULL OR o.project_path IS NULL OR p.project_path=o.project_path)
      ), selected AS (
        SELECT e.*,CAST(r.raw AS TEXT) AS doc
        FROM edges e JOIN raw_records r ON r.id=e.id WHERE e.position=1
      )
      SELECT e.source,e.session_id,e.agent_id,e.project_path,e.parent_tool_use_id,
             c.id IS NOT NULL AS indexed,e.timestamp,e.stable_ref,
             coalesce(CASE WHEN e.source='codex' AND e.session=e.session_id AND json_type(doc,'$.payload.prompt')='text'
               THEN nullif(trim(doc->>'$.payload.prompt'),'') END,
               ${detail('nickname', 'description', 'description')}) AS description,
             ${detail('role', 'agentType', 'agent_type')} AS agent_type
      FROM selected e LEFT JOIN session_index c ON c.source=e.source AND c.id=e.agent_id AND c.project_path IS e.project_path;
  `);
}
