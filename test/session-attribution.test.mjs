import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../trace.mjs', import.meta.url));
const run = (...args) => execFileSync(process.execPath, [cli, ...args]);
const line = (id, text, cwd) => JSON.stringify({
  type: 'user', sessionId: id, message: { role: 'user', content: text }, cwd,
}) + '\r\n';

test('late session attribution publishes once after a successful retry and stays source-scoped', t => {
  const root = mkdtempSync(join(tmpdir(), 'late-attribution-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const dbFile = join(root, 'history.db');
  const add = source => JSON.parse(run('import', dbFile, '--source', source, join(root, source))).added;
  for (const source of ['claude', 'codex']) mkdirSync(join(root, source));
  const first = line('same', '旧证据'), second = line('same', 'another');
  const file = join(root, 'claude', 'same.jsonl');
  writeFileSync(file, first + second);
  writeFileSync(join(root, 'claude', 'other.jsonl'), line('other', 'separate'));
  writeFileSync(join(root, 'codex', 'same.jsonl'), '{"type":"session_meta","payload":{"id":"same"}}\n');
  assert.equal(add('claude'), 3);
  assert.equal(add('codex'), 1);

  const db = new DatabaseSync(dbFile);
  t.after(() => db.close());
  const prefix = db.prepare("SELECT stable_ref FROM records WHERE source='claude' AND session='same' ORDER BY start").all();
  const paths = () => db.prepare('SELECT project_path FROM records WHERE source=? AND session=? ORDER BY start');
  const events = () => db.prepare('SELECT seq,kind,stable_ref FROM ingest_changes ORDER BY seq').all();
  const before = events();
  const suffix = line('same', 'owner', root);
  appendFileSync(file, suffix + 'invalid\n');
  assert.equal(add('claude'), 0);
  assert.deepEqual(events(), before);
  assert.deepEqual(paths().all('claude','same').map(r=>r.project_path), [null,null]);
  writeFileSync(file, first + second + suffix);
  assert.equal(add('claude'), 1);
  const after = events();
  const published = after.slice(before.length);
  assert.deepEqual(published.map(e=>e.kind), ['session-attributed','record']);
  assert.equal(published[0].stable_ref, null);
  assert.deepEqual(run('resolve', dbFile, published[1].stable_ref), Buffer.from(suffix));
  assert.deepEqual(paths().all('claude','same').map(r=>r.project_path), [root,root,root]);
  for (const [source, id] of [['claude','other'], ['codex','same']])
    assert.equal(paths().get(source,id).project_path, null);
  assert.deepEqual(run('resolve', dbFile, prefix[0].stable_ref), Buffer.from(first));
  assert.deepEqual(run('resolve', dbFile, prefix[1].stable_ref), Buffer.from(second));
  assert.equal(add('claude'), 0);
  assert.deepEqual(events(), after);
});

test('migrate attributes legacy rows with pending references in original record order', t => {
  const root = mkdtempSync(join(tmpdir(), 'legacy-attribution-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const traces = join(root, 'traces');
  mkdirSync(traces);
  const raw = [line('s','before'), line('s','owner',root), line('s','after')];
  writeFileSync(join(traces, 's.jsonl'), raw.join(''));
  const current = join(root, 'current.db'), legacy = join(root, 'legacy.db');
  run('import', current, '--source', 'claude', traces);
  const db = new DatabaseSync(legacy);
  t.after(() => db.close());
  db.prepare('ATTACH DATABASE ? AS original').run(current);
  db.exec('CREATE TABLE records AS SELECT id,source,session,segment,start,end,sha256,timestamp,envelope,kind,call_id,raw FROM original.records');
  db.exec('CREATE VIRTUAL TABLE messages USING fts5(body); INSERT INTO messages(rowid,body) SELECT rowid,body FROM original.messages');
  const records = schema => db.prepare('SELECT stable_ref,project_path,ingest_seq FROM '+schema+'.records ORDER BY id').all();
  const changes = schema => db.prepare('SELECT * FROM '+schema+'.ingest_changes ORDER BY seq').all();
  for (let pass = 0; pass < 2; pass++) {
    run('migrate', legacy);
    assert.deepEqual(records('main'), records('original'));
    assert.deepEqual(changes('main'), changes('original'));
    assert.deepEqual(changes('main').map(e=>e.kind), ['record','session-attributed','record','record']);
    assert.ok(db.prepare("SELECT 1 FROM main.sqlite_master WHERE name='records_pending_attribution'").get());
  }
  for (const [i,row] of records('main').entries()) {
    assert.equal(row.project_path, root);
    assert.deepEqual(run('resolve', legacy, row.stable_ref), Buffer.from(raw[i]));
  }
});
