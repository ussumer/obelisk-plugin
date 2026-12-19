import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { stableReference } from '../skills/history-research/scripts/store/foundation.js';
import { prepareHistory } from '../skills/history-research/scripts/store/schema.js';

const session = 'parent/agent-x';
const segment = 'parent/subagents/agent-x.jsonl';
const searchText = '检查\nthen compare\nRead\n{"file_path":"needle"}\nRead\n{"file_path":"other"}';

// Freeze the relevant v1 layout here so a change to the current importer
// cannot silently pre-populate the columns or observations under test.
function versionOne(db, extra = {}) {
  db.exec(`
    PRAGMA user_version=1;
    CREATE TABLE sessions(source TEXT,id TEXT,project_path TEXT,git_branch TEXT,
      started_at TEXT,ended_at TEXT,PRIMARY KEY(source,id));
    CREATE TABLE ingest_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,
      stable_ref TEXT,source TEXT NOT NULL,session TEXT NOT NULL,project_path TEXT);
    CREATE TABLE raw_records(id INTEGER PRIMARY KEY,source TEXT,session TEXT,segment TEXT,
      start INTEGER,end INTEGER,sha256 TEXT,raw BLOB,stable_ref TEXT UNIQUE,UNIQUE(source,session,segment,start));
    CREATE TABLE record_meta(record_id INTEGER PRIMARY KEY REFERENCES raw_records(id),
      ingest_seq INTEGER UNIQUE REFERENCES ingest_changes(seq),project_path TEXT,timestamp TEXT,
      envelope TEXT,kind TEXT,native_role TEXT,role TEXT,form TEXT,event_group TEXT,text_key TEXT,
      prompt_key TEXT,hidden INTEGER,meta INTEGER);
    CREATE TABLE tool_events(id INTEGER PRIMARY KEY,record_id INTEGER REFERENCES raw_records(id),
      ordinal INTEGER,kind TEXT,call_id TEXT NOT NULL,name TEXT,file_path TEXT,failed INTEGER,
      payload TEXT,link_kind TEXT,UNIQUE(record_id,ordinal));
    CREATE VIRTUAL TABLE messages_fts USING fts5(body);
    CREATE VIEW records AS SELECT r.*,m.timestamp,m.envelope,m.kind,m.ingest_seq,
      m.native_role AS role,m.role AS speaker,m.project_path
      FROM raw_records r JOIN record_meta m ON m.record_id=r.id;
    CREATE VIEW visible_records AS SELECT * FROM records;
    CREATE VIEW logical_records AS SELECT * FROM visible_records;
    CREATE VIEW retrieval_policy AS SELECT record_id,native_role AS role,'visible' AS visibility,
      meta AS is_meta FROM record_meta WHERE form IS NOT NULL;
    CREATE VIEW all_messages AS SELECT rowid AS record_id,body AS text FROM messages_fts;
    CREATE VIEW messages AS SELECT * FROM all_messages;
    CREATE VIEW tool_calls AS SELECT id,ordinal,call_id FROM tool_events WHERE kind='call';
    CREATE VIEW subagents AS SELECT substr(session,1,instr(session,'/agent-')-1) AS session_id,
      session AS agent_id,stable_ref FROM logical_records WHERE source='claude' AND start=0;
    CREATE TABLE workflow_versions(segment TEXT,sha256 TEXT,session TEXT,run_id TEXT,
      raw BLOB,PRIMARY KEY(segment,sha256));
    CREATE TABLE workflow_heads(segment TEXT PRIMARY KEY,sha256 TEXT);
    CREATE TABLE workflow_refs(stable_ref TEXT PRIMARY KEY,segment TEXT,sha256 TEXT);
  `);
  const row = {
    type: 'assistant', sessionId: 'parent', cwd: '/work/sub', uuid: 'm2', parentUuid: 'm1',
    message: { role: 'assistant', content: [
      { type: 'text', text: '检查' },
      { type: 'tool_use', id: 'same', name: 'Read', input: { file_path: 'needle' } },
      { type: 'text', text: 'then compare' },
      { type: 'tool_use', id: 'same', name: 'Read', input: { file_path: 'other' } },
    ] }, ...extra,
  };
  const raw = Buffer.from(JSON.stringify(row) + '\r\n');
  const sha = createHash('sha256').update(raw).digest('hex');
  const ref = 'obelisk://record/' + createHash('sha256')
    .update(JSON.stringify(['claude', session, segment, 0, sha])).digest('base64url');
  db.prepare("INSERT INTO sessions VALUES('claude',?,'/work',NULL,NULL,NULL)").run(session);
  db.prepare("INSERT INTO ingest_changes VALUES(31,'record',?,'claude',?,'/work')").run(ref, session);
  db.prepare("INSERT INTO raw_records VALUES(17,'claude',?,?,0,?,?,?,?)")
    .run(session, segment, raw.length, sha, raw, ref);
  db.exec(`INSERT INTO record_meta VALUES(17,31,'/work',NULL,'assistant','assistant',
    'assistant','assistant','record',NULL,NULL,NULL,0,0)`);
  db.prepare('INSERT INTO messages_fts(rowid,body) VALUES(17,?)').run(searchText);
  const tool = db.prepare("INSERT INTO tool_events VALUES(?,17,?,'call','same','Read',?,0,?,NULL)");
  tool.run(41, 0, 'needle', '{"file_path":"needle"}');
  tool.run(56, 1, 'other', '{"file_path":"other"}');
}

function published(db) {
  return {
    raw: db.prepare('SELECT * FROM raw_records ORDER BY id').all(),
    changes: db.prepare('SELECT * FROM ingest_changes ORDER BY seq').all(),
    tools: db.prepare(`SELECT id,record_id,ordinal,kind,call_id,name,file_path,failed,payload,link_kind
      FROM tool_events ORDER BY id`).all(),
    fts: db.prepare('SELECT rowid,body FROM messages_fts ORDER BY rowid').all(),
    // Re-inserting even identical text creates new FTS5 index segments.
    index: db.prepare('SELECT * FROM messages_fts_data ORDER BY id').all(),
  };
}

function migrate(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    prepareHistory(db);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

test('v1 migration backfills native transcript fields without replaying the archive', () => {
  using db = new DatabaseSync(':memory:');
  versionOne(db);
  const before = published(db);
  migrate(db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
  assert.deepEqual(published(db), before);
  const message = db.prepare('SELECT * FROM messages WHERE record_id=17').get();
  assert.equal(message.text, '检查\nthen compare');
  assert.equal(message.search_text, searchText);
  assert.equal(message.native_id, 'm2');
  assert.equal(message.parent_id, 'm1');
  assert.equal(message.cwd, '/work/sub');
  assert.equal(message.project_path, '/work');
  assert.deepEqual(db.prepare('SELECT path FROM tool_calls ORDER BY ordinal').all().map((r) => JSON.parse(r.path)),
    [['message', 'content', 1], ['message', 'content', 3]]);
  const edge = db.prepare('SELECT * FROM subagents').get();
  assert.equal(edge.session_id, 'parent');
  assert.equal(edge.agent_id, session);
  assert.equal(edge.stable_ref, before.raw[0].stable_ref);
  assert.equal(db.prepare('SELECT count(*) AS n FROM subagent_observations').get().n, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  migrate(db);
  assert.deepEqual(published(db), before);
});

test('v1 nested tool results recover their text and exit status without renumbering events', () => {
  using db = new DatabaseSync(':memory:');
  const text = 'Exit code: 1';
  versionOne(db, { type: 'user', message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'same', content: [{ content: [{ text }] }] },
  ] } });
  db.exec(`DELETE FROM tool_events WHERE id=56;
    UPDATE tool_events SET kind='result',name=NULL,file_path=NULL,payload='',failed=0 WHERE id=41;
    UPDATE record_meta SET envelope='user',kind='user',native_role='user',role='tool'`);
  db.prepare('UPDATE messages_fts SET body=? WHERE rowid=17').run(text);
  migrate(db);
  const result = db.prepare('SELECT id,content,is_error,path FROM tool_results').get();
  assert.equal(result.id, 41);
  assert.equal(result.content, text);
  assert.equal(result.is_error, 1);
  assert.deepEqual(JSON.parse(result.path), ['message', 'content', 0]);
  assert.equal(db.prepare('SELECT native_id FROM messages').get().native_id, 'm2');
});

test('v1 structured metadata cannot replace the message or break upgrade', () => {
  using db = new DatabaseSync(':memory:');
  versionOne(db, { uuid: { value: 'native' }, parentUuid: [], summary: { text: 'metadata' } });
  migrate(db);
  const message = db.prepare('SELECT text,native_id,parent_id FROM messages').get();
  assert.equal(message.text, '检查\nthen compare');
  assert.equal(message.native_id, null);
  assert.equal(message.parent_id, null);
});

test('v1 migration will not project a workflow whose archived bytes changed', () => {
  using db = new DatabaseSync(':memory:');
  versionOne(db);
  db.prepare('INSERT INTO workflow_versions(segment,sha256,session,run_id,raw) VALUES(?,?,?,?,?)')
    .run('owner/workflows/run.json', 'wrong', 'owner', 'r', Buffer.from('{"runId":"r"}'));
  assert.throws(() => migrate(db), /Invalid archived workflow bytes/);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='workflow_meta'").get(), undefined);
});

test('a failed transcript backfill rolls back schema, views and data, then permits retry', () => {
  using db = new DatabaseSync(':memory:');
  versionOne(db);
  // Fail on the second call, after the message and first tool have been enriched.
  db.exec(`CREATE TRIGGER stop_backfill BEFORE UPDATE ON tool_events WHEN OLD.ordinal=1 BEGIN
    SELECT raise(ABORT,'injected migration failure'); END`);
  const schema = () => db.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all();
  const original = schema();
  const before = published(db);
  assert.throws(() => migrate(db), /injected migration failure/);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.deepEqual(schema(), original);
  assert.deepEqual(published(db), before);
  assert.equal(db.prepare('SELECT text FROM messages').get().text, searchText);
  db.exec('DROP TRIGGER stop_backfill');
  migrate(db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
  assert.deepEqual(published(db), before);
});

test('v2 separates Codex mirrors without rewriting evidence, FTS or published tool IDs', () => {
  using db = new DatabaseSync(':memory:');
  versionOne(db);
  db.exec(`PRAGMA user_version=2;
    ALTER TABLE tool_events ADD COLUMN path TEXT;
    ALTER TABLE record_meta ADD COLUMN cwd TEXT;
    ALTER TABLE record_meta ADD COLUMN native_id TEXT;
    ALTER TABLE record_meta ADD COLUMN parent_id TEXT;
    ALTER TABLE record_meta ADD COLUMN content_kind TEXT;
    ALTER TABLE record_meta ADD COLUMN text_override TEXT;
    UPDATE record_meta SET text_override='spoken',content_kind='message' WHERE record_id=17;
    UPDATE record_meta SET native_id='m2' WHERE record_id=17;`);
  const raw = Buffer.from('{}');
  const sha256 = createHash('sha256').update(raw).digest('hex');
  for (const [id, start] of [[18, 0], [19, 2]]) {
    const ref = stableReference({ source: 'codex', session: 's', segment: 'log', start, sha256 });
    db.prepare("INSERT INTO raw_records VALUES(?,'codex','s','log',?,?,?,?,?)")
      .run(id, start, start + raw.length, sha256, raw, ref);
    db.prepare("INSERT INTO ingest_changes VALUES(?,'record',?,'codex','s',NULL)").run(id + 14, ref);
  }
  db.exec(`INSERT INTO record_meta(record_id,ingest_seq,native_role,role,form,text_key,hidden,meta)
      VALUES(18,32,'user','user','response','same',0,0),(19,33,'user','user','event','same',0,0);
    INSERT INTO messages_fts(rowid,body) VALUES(18,'question'),(19,'question')`);
  const before = published(db);
  migrate(db);
  migrate(db);
  assert.deepEqual(published(db), before);
  assert.equal(db.prepare('SELECT count(*) n FROM codex_mirrors').get().n, 2);
  assert.deepEqual(db.prepare('SELECT text FROM messages ORDER BY record_id').all().map(r => r.text),
    ['spoken', 'question']);
  assert.equal(db.prepare('SELECT visibility FROM all_messages WHERE record_id=18').get().visibility, 'duplicate');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('v4 upgrade keeps published IDs, rebuilds the catalog and rejects corrupted input atomically', () => {
  using db = new DatabaseSync(':memory:');
  versionOne(db, { message: { role: 'assistant', content: 'spoken', model: 'm', usage: { output_tokens: 9 } } });
  db.exec(`PRAGMA user_version=4;
    ALTER TABLE tool_events ADD COLUMN path TEXT;
    CREATE TABLE workflow_agent_states(segment,sha256,agent_id,label,state);
    CREATE TABLE transcript_messages(record_id INTEGER PRIMARY KEY,hidden,meta,cwd,native_id,parent_id,content_kind,text_override);
    INSERT INTO transcript_messages VALUES(17,0,0,'/work/sub','m2','m1','message','spoken');
    CREATE TABLE codex_mirrors(record_id,session,role,form,text_key,prompt_key);`);
  const before = published(db);
  db.exec("UPDATE raw_records SET raw=x'00'");
  assert.throws(() => migrate(db), /Invalid archived bytes/);
  assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name='sessions'").get().type, 'table');
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
  db.prepare('UPDATE raw_records SET raw=?').run(before.raw[0].raw);
  migrate(db);
  migrate(db);
  assert.deepEqual(published(db), before);
  const row = db.prepare(`SELECT m.uuid,m.model,m.output_tokens,s.message_count,c.message_uuid
    FROM messages m JOIN sessions s ON s.source=m.source AND s.id=m.session_id
    JOIN tool_calls c USING(record_id)`).get();
  assert.ok(row.uuid);
  assert.deepEqual([row.model, row.output_tokens, row.message_count, row.message_uuid], ['m', 9, 1, row.uuid]);
});
