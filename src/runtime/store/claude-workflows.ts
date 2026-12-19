import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { parseWorkflow } from '../adapters/parse-workflow.js';
import type { WorkflowRecord } from '../adapters/transcript.js';

export function installWorkflows(db: DatabaseSync) {
  const backfill = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table'
    AND name IN ('workflow_meta','workflow_agent_observations')`).get()!.n !== 2;
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_versions (
      segment TEXT NOT NULL, sha256 TEXT NOT NULL, session TEXT NOT NULL, run_id TEXT NOT NULL,
      raw BLOB NOT NULL, PRIMARY KEY(segment,sha256)
    );
    CREATE TABLE IF NOT EXISTS workflow_heads (segment TEXT PRIMARY KEY, sha256 TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workflow_meta (
      segment TEXT NOT NULL, sha256 TEXT NOT NULL, name TEXT, timestamp TEXT, status TEXT,
      PRIMARY KEY(segment,sha256), FOREIGN KEY(segment,sha256) REFERENCES workflow_versions(segment,sha256)
    );
    CREATE TABLE IF NOT EXISTS workflow_agent_observations (
      segment TEXT NOT NULL, sha256 TEXT NOT NULL, step INTEGER NOT NULL,
      agent_id TEXT NOT NULL, label TEXT, state TEXT,
      PRIMARY KEY(segment,sha256,step), FOREIGN KEY(segment,sha256) REFERENCES workflow_versions(segment,sha256)
    );
    CREATE VIEW IF NOT EXISTS workflow_runs AS
      SELECT 'claude' AS source,session,run_id,v.segment,v.sha256,name,timestamp,status
      FROM workflow_versions v JOIN workflow_heads USING(segment,sha256)
      JOIN workflow_meta USING(segment,sha256);
  `);
  indexWorkflowRefs(db);
  if (backfill) {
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
}

export function installWorkflowAgents(db: DatabaseSync) {
  db.exec(`
    CREATE VIEW IF NOT EXISTS workflow_agents AS
      WITH agents AS (
        SELECT w.*,a.agent_id,a.label,a.state,
          row_number() OVER (PARTITION BY w.stable_ref,a.agent_id ORDER BY a.step DESC) AS position
        FROM workflows w JOIN workflow_agent_observations a USING(segment,sha256)
      )
      SELECT source,session_id,project_path,run_id,agent_id,session_id||'/agent-'||agent_id AS agent_session_id,
        label,state,stable_ref
      FROM agents WHERE position=1;
  `);
}

function workflowWriter(db: DatabaseSync) {
  const meta = db.prepare('INSERT OR IGNORE INTO workflow_meta VALUES(?,?,?,?,?)');
  const agent = db.prepare('INSERT OR IGNORE INTO workflow_agent_observations VALUES(?,?,?,?,?,?)');
  return (segment: string, digest: string, run: WorkflowRecord) => {
    meta.run(segment, digest, run.name, run.timestamp, run.status);
    for (const item of run.agents)
      agent.run(segment, digest, item.step, item.agentId, item.label, item.state);
  };
}

export function prepareWorkflows(db: DatabaseSync) {
  const known = db.prepare('SELECT 1 FROM workflow_versions WHERE segment=? AND sha256=?');
  const add = db.prepare('INSERT INTO workflow_versions VALUES(?,?,?,?,?)');
  const write = workflowWriter(db);
  const insertRef = db.prepare('INSERT INTO workflow_refs VALUES(?,?,?)');
  const publish = db.prepare(
    'INSERT INTO workflow_heads VALUES(?,?) ON CONFLICT(segment) DO UPDATE SET sha256=excluded.sha256 WHERE sha256!=excluded.sha256',
  );
  return (file: string, segment: string) => {
    const bytes = readFileSync(file);
    const session = basename(dirname(dirname(resolve(file))));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const existing = known.get(segment, digest);
    const ref = workflowRef(segment, digest);
    if (!existing) {
      const run = parseWorkflow(JSON.parse(bytes.toString('utf8')));
      if (!run) return 0;
      add.run(segment, digest, session, run.runId, bytes);
      write(segment, digest, run);
      insertRef.run(ref, segment, digest);
    }
    if (publish.run(segment, digest).changes) {
      db.prepare(
        `INSERT INTO ingest_changes(kind,stable_ref,source,session,project_path)
        VALUES('workflow-head',?,'claude',?,(SELECT project_path FROM sessions WHERE source='claude' AND id=?))`,
      ).run(ref, session, session);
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
function indexWorkflowRefs(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='workflow_refs'").get()) return;
  db.exec(
    'CREATE TABLE workflow_refs(stable_ref TEXT PRIMARY KEY,segment TEXT NOT NULL,sha256 TEXT NOT NULL)',
  );
  const insert = db.prepare('INSERT INTO workflow_refs VALUES(?,?,?)');
  for (const row of db.prepare('SELECT segment,sha256 FROM workflow_versions').iterate())
    insert.run(workflowRef(String(row.segment), String(row.sha256)), row.segment, row.sha256);
}
