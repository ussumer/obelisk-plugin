import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importDirectory } from '../src/trace.mjs';
import { primitives as evidence } from '../skills/history-research/scripts/primitives.js';

test('stable refs distinguish repeated bytes, survive rebuild and preserve hidden evidence', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'foundation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hidden = {
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ text: '<environment_context>foo</environment_context>' }],
    },
  };
  const rows = [
    { type: 'session_meta', payload: { id: 's', cwd: '/one' } },
    hidden,
    hidden,
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output: 'decision' } },
  ];
  writeFileSync(join(dir, 'sample.jsonl'), rows.map((r) => JSON.stringify(r) + '\n').join(''));
  let previous;
  for (let i = 0; i < 2; i++) {
    const db = new DatabaseSync(':memory:');
    try {
      importDirectory(db, dir, 'codex');
      const api = evidence(db);
      assert.deepEqual(api.fts('environment_context'), []);
      const forensic = { includeHidden: true, includeMeta: true };
      const hits = api.fts('environment_context', forensic);
      assert.equal(hits.length, 2);
      assert.notEqual(hits[0].stable_ref, hits[1].stable_ref);
      assert.deepEqual(JSON.parse(api.resolve(hits[0].stable_ref)), hidden);
      assert.equal(hits[1].project_path, '/one');
      assert.equal(hits[0].speaker, 'unknown');
      assert.equal(api.fts('decision')[0].speaker, 'tool');
      const refs = db.prepare('SELECT stable_ref FROM records ORDER BY ingest_seq').all();
      if (previous) assert.deepEqual(refs, previous);
      previous = refs;
      importDirectory(db, dir, 'codex');
      assert.equal(db.prepare('SELECT count(*) n FROM ingest_changes').get().n, 4);
      assert.deepEqual(api.sessionWindow(hits[1].stable_ref, 1, 1), []);
      assert.equal(api.sessionWindow(hits[1].stable_ref, 1, 1, forensic).length, 3);
    } finally {
      db.close();
    }
  }
});

test('append reads last 4 KiB and suffix; malformed Penguin sibling without workspace rolls back its changes and cursor', async (t) => {
  const { appendFileSync, statSync } = await import('node:fs');
  const { readDelta } = await import('../skills/history-research/scripts/store/delta.js');
  const dir = mkdtempSync(join(tmpdir(), 'file-scope-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const header = (id) => JSON.stringify({ type: 'session_meta', payload: { session_id: id } }) + '\n';
  const message = (text) =>
    JSON.stringify({ type: 'model_msg', payload: { type: 'text', role: 'user', text } }) + '\n';
  const a = join(dir, 'a.jsonl'),
    b = join(dir, 'b.jsonl');
  writeFileSync(a, header('a') + message('x'.repeat(100000)));
  writeFileSync(b, header('b'));
  importDirectory(db, dir);
  const cursor = () => db.prepare("select * from file_offsets where segment='a.jsonl'").get();
  assert.equal(readDelta(a, cursor()), null);
  appendFileSync(a, message('valid'));
  appendFileSync(b, message('rollback') + 'bad\n');
  const delta = readDelta(a, cursor());
  assert.equal(delta.bytes.length, 4096 + Buffer.byteLength(message('valid')));
  const warn = [];
  assert.equal(
    importDirectory(db, dir, 'penguin', { warn: (m) => warn.push(m) }),
    1,
  );
  assert.equal(warn.length, 1);
  assert.equal(cursor().byte_end, statSync(a).size);
  assert.equal(db.prepare("select count(*) n from messages_fts where messages_fts match 'rollback'").get().n, 0);
  assert.equal(db.prepare('select segment from import_issues').get().segment, 'b.jsonl');
  writeFileSync(b, header('b') + message('repaired'));
  assert.equal(importDirectory(db, dir), 1);
  assert.equal(db.prepare('select count(*) n from import_issues').get().n, 0);
  assert.equal(db.prepare('select count(*) n from ingest_changes').get().n, 5);
});

test('a mixed manual archive reports colliding native session IDs across workspaces', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'obelisk-conflict-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const space of ['one', 'two']) {
    writeFileSync(
      join(root, space + '.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'same', cwd: '/' + space } }) + '\n',
    );
  }
  const warnings = [];
  assert.equal(
    importDirectory(db, root, 'codex', { warn: (msg) => warnings.push(msg) }),
    1,
  );
  assert.match(warnings[0], /Conflicting workspace/);
  assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 1);
});
