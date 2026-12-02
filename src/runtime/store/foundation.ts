import { installPrefix } from './prefix.js';
import { posix, win32 } from 'node:path';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withinWorkspace } from './scope.js';
import { adapterFor } from '../adapters/index.js';
import type { Projection } from '../adapters/contract.js';
import { select } from '../types.js';

type Key = {
  id: number | bigint;
  source: string;
  session: string;
  segment: string;
  start: number;
  sha256: string;
};

export function normalizedProject(nativePath: string | null) {
  return nativePath && (/^[A-Za-z]:[\\/]/.test(nativePath) || nativePath.startsWith('\\\\'))
    ? win32.normalize(nativePath)
    : nativePath
      ? posix.normalize(nativePath)
      : null;
}

export function foundation(db: DatabaseSync) {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(records)')
      .all()
      .map((r) => r.name),
  );
  for (const [name, sqlType] of Object.entries({
    stable_ref: 'TEXT',
    ingest_seq: 'INTEGER',
    role: 'TEXT',
    speaker: 'TEXT',
    project_path: 'TEXT',
  })) {
    if (!columns.has(name)) db.exec(`ALTER TABLE records ADD COLUMN ${name} ${sqlType}`);
  }
  if (!columns.has('stable_ref')) {
    db.exec(`CREATE TABLE IF NOT EXISTS record_calls(record_id INTEGER NOT NULL,call_id TEXT NOT NULL,kind TEXT NOT NULL,PRIMARY KEY(record_id,call_id,kind));
      INSERT OR IGNORE INTO record_calls SELECT id,call_id,kind FROM records WHERE call_id IS NOT NULL AND kind IS NOT NULL`);
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS evidence_refs ON records(stable_ref);
    CREATE UNIQUE INDEX IF NOT EXISTS records_by_seq ON records(ingest_seq);
    CREATE INDEX IF NOT EXISTS records_by_space ON records(project_path,speaker,ingest_seq);
    CREATE INDEX IF NOT EXISTS records_pending_attribution ON records(source,session)
      WHERE project_path IS NULL AND stable_ref IS NOT NULL;
    CREATE TABLE IF NOT EXISTS ingest_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,stable_ref TEXT,
      source TEXT NOT NULL,session TEXT NOT NULL,project_path TEXT);
    CREATE TABLE IF NOT EXISTS sessions(source TEXT NOT NULL,id TEXT NOT NULL,project_path TEXT,git_branch TEXT,
      started_at TEXT,ended_at TEXT, PRIMARY KEY(source,id));
    CREATE INDEX IF NOT EXISTS sessions_by_space ON sessions(project_path,started_at);`);
  installPrefix(db);
  const session = db.prepare(`INSERT INTO sessions VALUES(?,?,?,?,?,?) ON CONFLICT(source,id) DO UPDATE SET
    project_path=coalesce(sessions.project_path,excluded.project_path),git_branch=coalesce(excluded.git_branch,sessions.git_branch),
    started_at=coalesce(min(sessions.started_at,excluded.started_at),sessions.started_at,excluded.started_at),
    ended_at=coalesce(max(sessions.ended_at,excluded.ended_at),sessions.ended_at,excluded.ended_at) RETURNING project_path`);
  const change = db.prepare(
    'INSERT INTO ingest_changes(kind,stable_ref,source,session,project_path) VALUES(?,?,?,?,?)',
  );
  const update = db.prepare(
    'UPDATE records SET stable_ref=?,ingest_seq=?,role=?,speaker=?,project_path=?,timestamp=? WHERE id=?',
  );
  const orphaned = db.prepare(
    'SELECT 1 FROM records WHERE source=? AND session=? AND project_path IS NULL AND stable_ref IS NOT NULL LIMIT 1',
  );
  const assign = db.prepare(
    'UPDATE records SET project_path=? WHERE source=? AND session=? AND project_path IS NULL',
  );
  function add(key: Key, p: Projection) {
    const { source, session: id, segment, start, sha256 } = key;
    const digest = createHash('sha256')
      .update(JSON.stringify([source, id, segment, start, sha256]))
      .digest('base64url');
    const ref = 'obelisk://record/' + digest;
    const ms = Date.parse(p.timestamp ?? '');
    const time = Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    const project = normalizedProject(p.projectPath);
    const path = session.get(source, id, project, p.gitBranch, time, time)!.project_path;
    if (project && orphaned.get(source, id)) {
      assign.run(path, source, id);
      change.run('session-attributed', null, source, id, path);
    }
    const space =
      project && typeof path === 'string' && withinWorkspace(project, path) ? path : (project ?? path);
    const seq = change.run('record', ref, source, id, space).lastInsertRowid;
    update.run(ref, seq, p.role, p.speaker, space, time, key.id);
  }
  // Backfill only rows created before the schema upgrade, in their original ingest order.
  for (const row of select<Key & { raw: Uint8Array }>(
    db,
    'SELECT * FROM records WHERE stable_ref IS NULL ORDER BY id',
  ).iterate()) {
    add(row, adapterFor(row.source).normalize(JSON.parse(Buffer.from(row.raw).toString())));
  }
  return add;
}
