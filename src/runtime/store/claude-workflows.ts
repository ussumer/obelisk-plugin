import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

export function installWorkflows(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workflow_versions (
      segment TEXT NOT NULL, sha256 TEXT NOT NULL, session TEXT NOT NULL, run_id TEXT NOT NULL,
      raw BLOB NOT NULL, PRIMARY KEY(segment,sha256)
    );
    CREATE TABLE IF NOT EXISTS workflow_heads (segment TEXT PRIMARY KEY, sha256 TEXT NOT NULL);
    CREATE VIEW IF NOT EXISTS workflow_runs AS
      SELECT 'claude' AS source,session,run_id,v.segment,v.sha256,
        json_extract(CAST(raw AS TEXT),'$.workflowName') AS name,
        json_extract(CAST(raw AS TEXT),'$.timestamp') AS timestamp,
        json_extract(CAST(raw AS TEXT),'$.status') AS status
      FROM workflow_versions v JOIN workflow_heads USING(segment,sha256);
  `);
  indexWorkflowRefs(db);
}

export function prepareWorkflows(db: DatabaseSync) {
  const add = db.prepare('INSERT OR IGNORE INTO workflow_versions VALUES(?,?,?,?,?)');
  const publish = db.prepare(
    'INSERT INTO workflow_heads VALUES(?,?) ON CONFLICT(segment) DO UPDATE SET sha256=excluded.sha256 WHERE sha256!=excluded.sha256',
  );
  return (file: string, segment: string) => {
    const bytes = readFileSync(file);
    const run = JSON.parse(bytes.toString('utf8'));
    if (typeof run?.runId !== 'string' || !run.runId) return 0;
    const session = basename(dirname(dirname(resolve(file))));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const { changes } = add.run(segment, digest, session, run.runId, bytes);
    db.prepare('INSERT OR IGNORE INTO workflow_refs VALUES(?,?,?)').run(
      workflowRef(segment, digest),
      segment,
      digest,
    );
    if (publish.run(segment, digest).changes) {
      const ref = workflowRef(segment, digest);
      db.prepare(
        `INSERT INTO ingest_changes(kind,stable_ref,source,session,project_path)
        VALUES('workflow-head',?,'claude',?,(SELECT project_path FROM sessions WHERE source='claude' AND id=?))`,
      ).run(ref, session, session);
    }
    return Number(changes);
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
