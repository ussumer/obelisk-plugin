import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

export function prepareWorkflows(db: DatabaseSync) {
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
  const add = db.prepare('INSERT OR IGNORE INTO workflow_versions VALUES(?,?,?,?,?)');
  const publish = db.prepare(
    'INSERT INTO workflow_heads VALUES(?,?) ON CONFLICT(segment) DO UPDATE SET sha256=excluded.sha256 WHERE sha256!=excluded.sha256'
  );
  return (file: string, segment: string) => {
    const bytes = readFileSync(file);
    const run = JSON.parse(bytes.toString('utf8'));
    if (typeof run?.runId !== 'string' || !run.runId) return 0;
    const session = basename(dirname(dirname(resolve(file))));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const { changes } = add.run(segment, digest, session, run.runId, bytes);
    publish.run(segment, digest);
    return Number(changes);
  };
}
