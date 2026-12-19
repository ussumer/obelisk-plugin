import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { setupDshViews } from '../dsh-seeds.js';
import { installTools, migrateTools, toolWriter } from '../tool-events.js';
import { adapters } from '../adapters/index.js';
import { retrievalPolicy } from '../semantics.js';
import { type NativeRecord, select } from '../types.js';
import { installPrefix } from './prefix.js';
import { recordWriter, stableReference, transcriptFields, transcriptWriter } from './foundation.js';
import { installWorkflows } from './claude-workflows.js';
import { installRelationships, subagentWriter } from './relationships.js';

// Versions describe the writable history file, independently of graph.sqlite.
// Version 0 is the pre-versioning records + messages(FTS5) layout.
export const historyVersion = 3;

const metadata = `
  CREATE TABLE record_meta (
    record_id INTEGER PRIMARY KEY REFERENCES raw_records(id),
    ingest_seq INTEGER NOT NULL UNIQUE REFERENCES ingest_changes(seq),
    project_path TEXT, timestamp TEXT, envelope TEXT, kind TEXT, native_role TEXT, role TEXT NOT NULL);
  CREATE TABLE transcript_messages (
    record_id INTEGER PRIMARY KEY REFERENCES raw_records(id),
    hidden INTEGER NOT NULL, meta INTEGER NOT NULL,
    cwd TEXT, native_id TEXT, parent_id TEXT, content_kind TEXT, text_override TEXT);
  CREATE INDEX records_pending_attribution ON record_meta(record_id) WHERE project_path IS NULL;
  CREATE INDEX records_by_space ON record_meta(project_path,role,ingest_seq);
  CREATE INDEX messages_by_time ON record_meta(role,timestamp DESC,ingest_seq DESC);
  CREATE TABLE codex_mirrors (
    record_id INTEGER PRIMARY KEY REFERENCES transcript_messages(record_id),
    session TEXT NOT NULL, role TEXT NOT NULL, form TEXT NOT NULL CHECK(form IN ('event','response')),
    text_key TEXT NOT NULL, prompt_key TEXT);
  CREATE INDEX event_keys ON codex_mirrors(session,role,text_key) WHERE form='event';
`;

const schema = `
  CREATE TABLE IF NOT EXISTS file_offsets (
    root TEXT,source TEXT,segment TEXT,session TEXT,byte_end INTEGER,tail_hash TEXT,file_size INTEGER,modified TEXT,identity TEXT,
    PRIMARY KEY(root,source,segment));
  CREATE TABLE IF NOT EXISTS import_issues (
    root TEXT, source TEXT, segment TEXT, message TEXT NOT NULL, PRIMARY KEY(root,source,segment));
  CREATE TABLE IF NOT EXISTS tracked_roots (source TEXT, root TEXT, PRIMARY KEY(source,root));
  CREATE TABLE IF NOT EXISTS ingest_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,stable_ref TEXT,
    source TEXT NOT NULL,session TEXT NOT NULL,project_path TEXT);
  CREATE TABLE IF NOT EXISTS sessions (
    source TEXT NOT NULL,id TEXT NOT NULL,project_path TEXT,git_branch TEXT,
    started_at TEXT,ended_at TEXT, PRIMARY KEY(source,id));
  CREATE INDEX IF NOT EXISTS sessions_by_space ON sessions(project_path,started_at);

  CREATE TABLE raw_records (
    id INTEGER PRIMARY KEY, source TEXT NOT NULL, session TEXT NOT NULL,
    segment TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
    sha256 TEXT NOT NULL, raw BLOB NOT NULL, stable_ref TEXT NOT NULL UNIQUE,
    UNIQUE(source,session,segment,start));
${metadata}
  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(body);

  -- Compatibility for archived scripts. Native role is deliberately distinct
  -- from the normalized role exposed in messages.
  CREATE VIEW records AS
    SELECT r.id,r.source,r.session,r.segment,r.start,r.end,r.sha256,
      m.timestamp,m.envelope,m.kind,r.raw,r.stable_ref,m.ingest_seq,
      m.native_role AS role,m.role AS speaker,m.project_path
    FROM raw_records r JOIN record_meta m ON m.record_id=r.id;
  ${retrievalPolicy('main')}
`;

const messageViews = `
  CREATE VIEW all_messages AS
    SELECT r.id AS record_id, r.stable_ref, r.source, r.session AS session_id, r.project_path,
      r.timestamp, r.ingest_seq, r.speaker AS role, r.role AS native_role, r.kind AS type,
      CASE WHEN m.content_kind='tool_call' THEN NULL ELSE coalesce(m.text_override,f.body) END AS text,
      p.visibility, p.is_meta, f.body AS search_text, m.cwd, m.native_id, m.parent_id, m.content_kind
    FROM logical_records r JOIN retrieval_policy p ON p.record_id=r.id
    JOIN transcript_messages m ON m.record_id=r.id JOIN messages_fts f ON f.rowid=r.id;
  CREATE VIEW messages AS
    SELECT record_id,stable_ref,source,session_id,project_path,timestamp,ingest_seq,role,native_role,type,text,
      search_text,cwd,native_id,parent_id,content_kind
    FROM all_messages WHERE visibility='visible' AND is_meta=0;
`;

function has(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// An old read-only session may have installed temporary compatibility objects
// on this connection. Never let those shadow the newly migrated relations.
function stageLegacy(db: DatabaseSync) {
  db.exec(`DROP VIEW IF EXISTS temp.logical_records;
    DROP VIEW IF EXISTS temp.dsh_seed_bounds;
    DROP VIEW IF EXISTS temp.retrieval_policy;
    DROP TABLE IF EXISTS temp.message_semantics;
    DROP TABLE IF EXISTS temp.tool_facts;
    DROP VIEW IF EXISTS logical_records;
    DROP VIEW IF EXISTS dsh_seed_bounds;
    DROP VIEW IF EXISTS visible_records;
    DROP VIEW IF EXISTS retrieval_policy;
    DROP INDEX IF EXISTS records_by_space;
    DROP INDEX IF EXISTS records_pending_attribution;
    DROP INDEX IF EXISTS event_keys;
    ALTER TABLE records RENAME TO legacy_records;
    ALTER TABLE messages RENAME TO messages_fts;`);
  for (const table of ['record_calls', 'tool_facts']) {
    if (has(db, table)) db.exec(`ALTER TABLE ${table} RENAME TO legacy_${table}`);
  }
}

type LegacyRow = {
  id: number;
  source: string;
  session: string;
  segment: string;
  start: number;
  end: number;
  sha256: string;
  raw: Uint8Array;
  envelope: string | null;
  stable_ref?: string;
};

// Existing watermarks and IDs are part of the Graph View protocol. Do not
// replay the change log or assign a new ref to a previously published row.
function copyLegacy(db: DatabaseSync) {
  const write = recordWriter(db);
  const addTools = toolWriter(db);
  const addAgents = subagentWriter(db);
  const insert = db.prepare('INSERT INTO raw_records VALUES(?,?,?,?,?,?,?,?,?)');
  const published = db
    .prepare("SELECT 1 FROM pragma_table_info('legacy_records') WHERE name='stable_ref'")
    .get();
  const meta =
    published &&
    db.prepare(`INSERT INTO record_meta
    SELECT id,ingest_seq,project_path,timestamp,envelope,kind,role,speaker
    FROM legacy_records WHERE id=?`);
  const transcript = transcriptWriter(db);
  const opaque = db.prepare(`INSERT INTO transcript_messages(record_id,hidden,meta)
    SELECT rowid,0,0 FROM messages_fts WHERE rowid=?`);
  for (const r of select<LegacyRow>(db, 'SELECT * FROM legacy_records ORDER BY id').iterate()) {
    if (r.end !== r.start + r.raw.length || createHash('sha256').update(r.raw).digest('hex') !== r.sha256)
      throw Error('Invalid archived bytes at record ' + r.id);
    // Decode built-in JSONL only once for both metadata and tool blocks.
    // Native adapters can store arbitrary bytes, so retain their published facts.
    const adapter = adapters.find((a) => a.id === r.source);
    const row: NativeRecord | undefined =
      adapter && !adapter.nativeRecords ? JSON.parse(Buffer.from(r.raw).toString()) : undefined;
    const parsed = row && adapter?.parse(row, r);
    if (!meta || !r.stable_ref) {
      if (!parsed) throw Error('Cannot reconstruct legacy metadata for ' + r.source);
      write(r, r.raw, r.envelope, parsed);
    } else {
      if (stableReference(r) !== r.stable_ref) throw Error('Invalid stable reference at record ' + r.id);
      insert.run(r.id, r.source, r.session, r.segment, r.start, r.end, r.sha256, r.raw, r.stable_ref);
      meta.run(r.id);
      if (parsed) transcript(r.id, r.source, r.session, parsed);
      else opaque.run(r.id);
    }
    if (parsed) {
      addTools(r.id, parsed);
      addAgents(r.id, r.session, parsed);
    }
  }
  if (has(db, 'message_semantics'))
    db.exec(`UPDATE transcript_messages AS m SET hidden=s.hidden, meta=s.meta
      FROM message_semantics AS s WHERE s.record_id=m.record_id`);
  migrateTools(db);
  db.exec('DROP TABLE IF EXISTS message_semantics; DROP TABLE legacy_records');
}

// v1 already has immutable bytes, an event log and tool IDs. Enrich its
// derived rows in place so references and even repeated native call IDs survive.
function upgradeTranscripts(db: DatabaseSync) {
  db.exec(`DROP VIEW IF EXISTS messages;
    DROP VIEW IF EXISTS all_messages;
    DROP VIEW IF EXISTS subagents;
    DROP VIEW IF EXISTS tool_approvals;
    DROP VIEW IF EXISTS tool_results;
    DROP VIEW IF EXISTS tool_calls;
    ALTER TABLE record_meta ADD COLUMN cwd TEXT;
    ALTER TABLE record_meta ADD COLUMN native_id TEXT;
    ALTER TABLE record_meta ADD COLUMN parent_id TEXT;
    ALTER TABLE record_meta ADD COLUMN content_kind TEXT;
    ALTER TABLE record_meta ADD COLUMN text_override TEXT;
    ALTER TABLE tool_events ADD COLUMN path TEXT;`);
  installDerivedViews(db);
  const update = db.prepare(
    'UPDATE record_meta SET cwd=?,native_id=?,parent_id=?,content_kind=?,text_override=? WHERE record_id=?',
  );
  const upgradeTools = toolWriter(db, 'upgrade');
  const agents = subagentWriter(db);
  for (const r of select<LegacyRow>(db, 'SELECT * FROM raw_records ORDER BY id').iterate()) {
    const adapter = adapters.find((a) => a.id === r.source);
    if (!adapter || adapter.nativeRecords) continue;
    if (r.end !== r.start + r.raw.length || createHash('sha256').update(r.raw).digest('hex') !== r.sha256)
      throw Error('Invalid archived bytes at record ' + r.id);
    if (stableReference(r) !== r.stable_ref) throw Error('Invalid stable reference at record ' + r.id);
    const parsed = adapter.parse(JSON.parse(Buffer.from(r.raw).toString()), r);
    update.run(...transcriptFields(parsed), r.id);
    upgradeTools(r.id, parsed);
    agents(r.id, r.session, parsed);
  }
}

function installDerivedViews(db: DatabaseSync) {
  db.exec(`DROP VIEW IF EXISTS workflow_agents;
    DROP VIEW IF EXISTS workflows;
    DROP VIEW IF EXISTS workflow_runs;`);
  installWorkflows(db);
  installTools(db);
  installRelationships(db);
}

// v1 is first enriched using its archived bytes. For v2, split the stored
// projection directly without reparsing transcripts or changing FTS rowids.
function splitMetadata(db: DatabaseSync) {
  db.exec(`DROP VIEW IF EXISTS messages;
    DROP VIEW IF EXISTS all_messages;
    DROP VIEW IF EXISTS retrieval_policy;
    CREATE TEMP TABLE prior_meta AS SELECT * FROM record_meta;
    DROP TABLE record_meta;
    ${metadata}
    INSERT INTO record_meta
      SELECT record_id,ingest_seq,project_path,timestamp,envelope,kind,native_role,role FROM prior_meta;
    INSERT INTO transcript_messages
      SELECT record_id,hidden,meta,cwd,native_id,parent_id,content_kind,text_override
      FROM prior_meta WHERE form IS NOT NULL;
    INSERT INTO codex_mirrors
      SELECT m.record_id,r.session,m.native_role,m.form,m.text_key,m.prompt_key
      FROM prior_meta m JOIN raw_records r ON r.id=m.record_id
      WHERE r.source='codex' AND m.form IN ('event','response') AND m.native_role IS NOT NULL;
    DROP TABLE temp.prior_meta;
    ${retrievalPolicy('main')}
    ${messageViews}`);
}

export function prepareHistory(db: DatabaseSync) {
  if (!db.isTransaction) throw Error('History schema changes require a transaction');
  const current = Number(db.prepare('PRAGMA user_version').get()!.user_version);
  if (current >= 1 && current <= historyVersion && has(db, 'raw_records')) {
    if (current < historyVersion) {
      if (current === 1) upgradeTranscripts(db);
      splitMetadata(db);
      db.exec('PRAGMA user_version=' + historyVersion);
    }
    installPrefix(db);
    return;
  }
  if (current !== 0) throw Error('Unsupported history schema version ' + current);
  const legacy = has(db, 'records');
  if (legacy) {
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_master WHERE name='messages' AND lower(sql) LIKE '%using fts5%'")
        .get()
    )
      throw Error('Unrecognized history archive: expected a messages FTS5 index');
    stageLegacy(db);
  } else if (
    db
      .prepare(
        `SELECT 1 FROM sqlite_master WHERE type='table'
    AND name NOT IN ('archive_space','workspace_scans') AND name NOT LIKE 'sqlite_%' LIMIT 1`,
      )
      .get()
  ) {
    throw Error('Refusing to initialize an unrelated SQLite database');
  }
  db.exec(schema);
  installPrefix(db);
  setupDshViews(db);
  installDerivedViews(db);
  db.exec(messageViews);
  if (legacy) copyLegacy(db);
  db.exec('PRAGMA user_version=' + historyVersion);
}
