import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { parseWorkflow, type Workflow } from '../adapters/parse-workflow.js';

// Called only when creating or upgrading a history database.
export function installWorkflows(db: DatabaseSync) {
  const field = (key: string, type: 'text' | 'integer') =>
    `CASE WHEN json_type(CAST(v.raw AS TEXT),'$.${key}')='${type}'
      ${type === 'integer' ? `AND CAST(v.raw AS TEXT)->>'$.${key}' BETWEEN 0 AND 9007199254740991` : ''}
      THEN CAST(v.raw AS TEXT)->>'$.${key}' END`;
  db.exec(`
    DROP VIEW IF EXISTS workflow_agents;
    DROP VIEW IF EXISTS workflows;
    DROP VIEW IF EXISTS workflow_runs;
    DROP TABLE IF EXISTS workflow_agent_observations;

    CREATE TABLE IF NOT EXISTS workflow_versions (
      segment TEXT NOT NULL, sha256 TEXT NOT NULL, session TEXT NOT NULL, run_id TEXT NOT NULL,
      raw BLOB NOT NULL, PRIMARY KEY(segment,sha256)
    );
    CREATE TABLE IF NOT EXISTS workflow_heads (segment TEXT PRIMARY KEY, sha256 TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workflow_meta (
      segment TEXT NOT NULL, sha256 TEXT NOT NULL, name TEXT, timestamp TEXT, status TEXT,
      PRIMARY KEY(segment,sha256), FOREIGN KEY(segment,sha256) REFERENCES workflow_versions(segment,sha256)
    );
    CREATE TABLE workflow_agent_states (
      segment TEXT NOT NULL, sha256 TEXT NOT NULL, agent_id TEXT NOT NULL, label TEXT, state TEXT,
      phase TEXT, model TEXT, duration_ms INTEGER, tokens INTEGER, tool_calls INTEGER,
      PRIMARY KEY(segment,sha256,agent_id), FOREIGN KEY(segment,sha256) REFERENCES workflow_versions(segment,sha256)
    );
    CREATE TABLE IF NOT EXISTS workflow_refs (
      stable_ref TEXT PRIMARY KEY, segment TEXT NOT NULL, sha256 TEXT NOT NULL
    );
    CREATE VIEW workflow_runs AS
      SELECT 'claude' AS source,session,run_id,v.segment,v.sha256,name,timestamp,status
      FROM workflow_versions v JOIN workflow_heads USING(segment,sha256)
      JOIN workflow_meta USING(segment,sha256);

    -- A result can arrive after the snapshot. Match a complete Run ID line
    -- in the adjacent owner transcript, and require an unambiguous call.
    CREATE VIEW workflows AS
      SELECT w.source,w.session AS session_id,p.project_path,w.run_id,w.name AS workflow_name,
             w.status,w.timestamp,w.segment,w.sha256,f.stable_ref,
             (SELECT CASE WHEN count(DISTINCT c.id)=1 THEN min(c.call_id) END
              FROM raw_records owner CROSS JOIN tool_results r ON r.record_id=owner.id
              JOIN tool_events c ON c.id=r.tool_call_id
              WHERE owner.source=p.source AND owner.session=p.session AND owner.segment=p.segment
                AND c.name='Workflow' AND instr(char(10)||replace(r.content,char(13),'')||char(10),
                  char(10)||'Run ID: '||w.run_id||char(10))>0) AS parent_tool_use_id,
             ${field('taskId', 'text')} AS task_id,
             (SELECT count(*) FROM workflow_agent_states a
              WHERE a.segment=w.segment AND a.sha256=w.sha256) AS agent_count,
             ${field('durationMs', 'integer')} AS duration_ms,
             ${field('totalTokens', 'integer')} AS total_tokens
      FROM workflow_runs w JOIN workflow_refs f USING(segment,sha256)
      JOIN workflow_versions v USING(segment,sha256)
      LEFT JOIN logical_records p ON p.source=w.source AND p.session=w.session AND p.start=0
        AND p.segment=substr(w.segment,1,instr('/'||w.segment,'/'||w.session||'/workflows/')-1)||w.session||'.jsonl';

    CREATE VIEW workflow_agents AS
      SELECT w.source,w.session_id,w.project_path,w.run_id,a.agent_id,
        w.session_id||'/agent-'||a.agent_id AS agent_session_id,a.label,a.state,w.stable_ref,
        a.phase,a.model,a.duration_ms,a.tokens,a.tool_calls
      FROM workflows w JOIN workflow_agent_states a USING(segment,sha256);
  `);

  // A superseded version may become the head again without another parse.
  const write = workflowWriter(db);
  for (const row of db.prepare('SELECT segment,sha256,run_id,raw FROM workflow_versions').iterate()) {
    const raw = Buffer.from(row.raw as Uint8Array);
    if (createHash('sha256').update(raw).digest('hex') !== row.sha256)
      throw new Error(`Invalid archived workflow bytes: ${row.segment}`);
    const run = parseWorkflow(JSON.parse(raw.toString('utf8')));
    if (!run || run.runId !== row.run_id) throw new Error(`Invalid archived workflow: ${row.segment}`);
    write(String(row.segment), String(row.sha256), run);
  }
}

function workflowWriter(db: DatabaseSync) {
  const ref = db.prepare('INSERT OR IGNORE INTO workflow_refs VALUES(?,?,?)');
  const meta = db.prepare('INSERT OR IGNORE INTO workflow_meta VALUES(?,?,?,?,?)');
  const agent = db.prepare('INSERT INTO workflow_agent_states VALUES(?,?,?,?,?,?,?,?,?,?)');
  return (segment: string, digest: string, run: Workflow) => {
    ref.run(workflowRef(segment, digest), segment, digest);
    meta.run(segment, digest, run.name, run.timestamp, run.status);
    for (const [id, item] of run.agents)
      agent.run(segment, digest, id, item.label, item.state, item.phase, item.model,
        item.durationMs, item.tokens, item.toolCalls);
  };
}

export function prepareWorkflows(db: DatabaseSync) {
  const known = db.prepare('SELECT 1 FROM workflow_versions WHERE segment=? AND sha256=?');
  const add = db.prepare('INSERT INTO workflow_versions VALUES(?,?,?,?,?)');
  const write = workflowWriter(db);
  const publish = db.prepare(
    'INSERT INTO workflow_heads VALUES(?,?) ON CONFLICT(segment) DO UPDATE SET sha256=excluded.sha256 WHERE sha256!=excluded.sha256',
  );
  return (file: string, segment: string) => {
    const bytes = readFileSync(file);
    const session = basename(dirname(dirname(resolve(file))));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const existing = known.get(segment, digest);
    if (!existing) {
      const run = parseWorkflow(JSON.parse(bytes.toString('utf8')));
      if (!run) return 0;
      add.run(segment, digest, session, run.runId, bytes);
      write(segment, digest, run);
    }
    if (publish.run(segment, digest).changes) {
      db.prepare(
        `INSERT INTO ingest_changes(kind,stable_ref,source,session,project_path)
        VALUES('workflow-head',?,'claude',?,(SELECT project_path FROM sessions WHERE source='claude' AND id=?))`,
      ).run(workflowRef(segment, digest), session, session);
    }
    return existing ? 0 : 1;
  };
}

function workflowRef(segment: string, digest: string) {
  return (
    'obelisk://workflow/' +
    createHash('sha256')
      .update(JSON.stringify(['claude', segment, digest]))
      .digest('base64url')
  );
}
