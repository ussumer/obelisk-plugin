import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { adapters } from '../skills/history-research/scripts/adapters/index.js';
import { primitives } from '../skills/history-research/scripts/primitives.js';
import { importDirectory } from '../src/trace.mjs';

const runner = fileURLToPath(new URL('../skills/history-research/scripts/query.mjs', import.meta.url));

test('default queries discover three external harnesses and native traces within their own workspace', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'obelisk-spaces-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, OBELISK_DATA_HOME: join(home, 'index') };
  const a = join(home, 'work-a'),
    b = join(home, 'work-b');
  for (const workspace of [a, b]) mkdirSync(workspace);
  const add = (source, path, rows) => {
    const root = join(home, source);
    env['OBELISK_' + source.toUpperCase() + '_ROOT'] = root;
    const file = join(root, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, rows.map((row) => JSON.stringify(row) + '\n').join(''));
  };
  for (const [id, space] of [
    ['a', a],
    ['b', b],
    ['unknown', undefined],
  ]) {
    add('penguin', id + '.jsonl', [{ type: 'session_meta', payload: { session_id: id, workspace: space } }]);
    add('claude', id + '.jsonl', [
      { type: 'queue-operation' },
      { type: 'user', cwd: space, sessionId: id, message: { role: 'user', content: id } },
    ]);
    add('codex', id + '.jsonl', [{ type: 'session_meta', payload: { id, cwd: space } }]);
    add('dsh', id + '/session.jsonl', [{ type: 'session', id, cwd: space }]);
  }
  // A tool can change cwd within an already attributed transcript.
  const child = join(a, 'src');
  mkdirSync(child);
  appendFileSync(
    join(home, 'claude', 'a.jsonl'),
    JSON.stringify({
      type: 'user',
      sessionId: 'a',
      cwd: child,
      message: { role: 'user', content: 'childcwd' },
    }) + '\n',
  );
  const script = join(home, 'query.mjs');
  writeFileSync(
    script,
    "export default ({sql})=>sql('select source,id,project_path from sessions order by source')",
  );
  const query = (cwd) => JSON.parse(execFileSync(process.execPath, [runner, script], { cwd, env }));
  for (const [id, cwd] of [
    ['a', a],
    ['b', b],
  ]) {
    const rows = query(cwd);
    assert.deepEqual(
      rows.map((r) => r.source),
      ['claude', 'codex', 'dsh', 'penguin'],
    );
    assert.ok(rows.every((r) => r.id === id && r.project_path === cwd));
  }
  appendFileSync(
    join(home, 'codex', 'a.jsonl'),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'sqlite' } }) + '\n',
  );
  writeFileSync(script, "export default ({fts})=>fts('sqlite').map(row=>row.stable_ref)");
  writeFileSync(script, "export default ({fts})=>fts('childcwd').map(row=>row.project_path)");
  assert.deepEqual(query(a), [a]);
  assert.deepEqual(query(b), []);
  writeFileSync(script, "export default ({fts})=>fts('sqlite').map(row=>row.stable_ref)");
  const hits = query(a);
  assert.equal(hits.length, 1);
  assert.deepEqual(query(a), hits);
  assert.deepEqual(query(b), []);
});

test('a registered SQLite adapter archives immutable native BLOBs and an independent writer resumes its watermark', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'obelisk-native-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'native.db');
  const native = new DatabaseSync(file);
  const archive = new DatabaseSync(join(root, 'raw.db'));
  const graph = new DatabaseSync(join(root, 'graph.db'));
  t.after(() => {
    native.close();
    archive.close();
    graph.close();
  });
  native.exec('CREATE TABLE input(key INTEGER PRIMARY KEY, raw BLOB NOT NULL)');
  const bytes = Buffer.from('{"type":"note","content":"first"}\r\n');
  native.prepare('INSERT INTO input(raw) VALUES(?)').run(bytes);
  const adapter = {
    id: 'sqlite-fixture',
    defaultRoot: () => root,
    discover: () => [file],
    *nativeRecords(path) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        for (const { key, raw } of db.prepare('SELECT * FROM input').iterate()) {
          yield {
            session: 's',
            segment: String(key),
            start: 0,
            raw: Buffer.from(raw),
            row: JSON.parse(Buffer.from(raw)),
          };
        }
      } finally {
        db.close();
      }
    },
    normalize: (row) => ({
      kind: row.type,
      body: row.content,
      links: [],
      projectPath: root,
      gitBranch: null,
      speaker: 'user',
      role: 'user',
    }),
  };
  adapters.push(adapter);
  t.after(() => adapters.splice(adapters.indexOf(adapter), 1));
  const importRows = () => importDirectory(archive, root, adapter.id);
  const reader = new DatabaseSync(join(root, 'raw.db'), { readOnly: true });
  t.after(() => reader.close());
  const feed = primitives(reader);
  graph.exec(
    'CREATE TABLE proposals(ref TEXT PRIMARY KEY); CREATE TABLE progress(last INTEGER); INSERT INTO progress VALUES(0)',
  );
  function consume() {
    const cursor = graph.prepare('SELECT last FROM progress').get().last;
    const rows = feed.sql('SELECT seq,stable_ref FROM ingest_changes WHERE seq>? ORDER BY seq', cursor);
    graph.exec('BEGIN');
    try {
      for (const row of rows) {
        assert.ok(feed.resolve(row.stable_ref).length);
        graph.prepare('INSERT INTO proposals VALUES(?)').run(row.stable_ref);
        graph.prepare('UPDATE progress SET last=?').run(row.seq);
      }
      graph.exec('COMMIT');
    } catch (err) {
      graph.exec('ROLLBACK');
      throw err;
    }
    return rows;
  }
  assert.equal(importRows(), 1);
  assert.deepEqual(feed.resolve(consume()[0].stable_ref), bytes);
  assert.equal(importRows(), 0);
  assert.deepEqual(consume(), []);
  native.prepare('INSERT INTO input(raw) VALUES(?)').run(bytes);
  assert.equal(importRows(), 1);
  assert.equal(consume().length, 1);
  assert.equal(graph.prepare('SELECT count(*) n FROM proposals').get().n, 2);
});
