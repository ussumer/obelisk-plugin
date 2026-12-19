import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { importDirectory } from '../src/trace.mjs';
import { installTools, migrateTools } from '../skills/history-research/scripts/tool-events.js';
import { primitives } from '../skills/history-research/scripts/primitives.js';
import { claude } from '../skills/history-research/scripts/adapters/claude.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tool-schema-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  function ingest(source, file, rows) {
    const dir = join(root, source);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), rows.map((r) => JSON.stringify(r) + '\n').join(''));
    assert.equal(importDirectory(db, dir, source), rows.length);
  }
  return { db, ingest };
}

test('one provider parse routes mixed blocks to prose, FTS and citable tool observations', (t) => {
  const { db, ingest } = fixture(t);
  const parse = t.mock.method(claude, 'parse');
  const use = (id) => ({ type: 'tool_use', id, name: 'Read', input: { file_path: 'onlyInArgs' } });
  const row = (uuid, content) => ({
    type: 'assistant', sessionId: 's', uuid, cwd: '/workspace',
    message: { role: 'assistant', content },
  });
  const rows = [
    row('m1', [use('first')]),
    { ...row('m2', [{ type: 'text', text: 'inspect' }, use(undefined), use('second')]), parentUuid: 'm1' },
    { type: 'user', sessionId: 's', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'second', content: [{ content: [{ text: 'nested output' }] }] },
    ] } },
  ];
  ingest('claude', 'tools.jsonl', rows);
  assert.equal(parse.mock.callCount(), rows.length);
  const api = primitives(db);
  const messages = api.sql('SELECT * FROM messages ORDER BY ingest_seq');
  assert.deepEqual(messages.map((m) => m.text), [null, 'inspect', 'nested output']);
  assert.deepEqual(messages.map((m) => m.content_kind), ['tool_call', 'message', 'tool_result']);
  assert.equal(messages[0].native_id, 'm1');
  assert.equal(messages[1].native_id, 'm2');
  assert.equal(messages[1].parent_id, 'm1');
  assert.match(messages[1].search_text, /onlyInArgs/);
  assert.equal(api.fts('onlyInArgs').length, 2);
  const event = api.sql("SELECT * FROM tool_calls WHERE call_id='second'")[0];
  assert.equal(event.stable_ref, messages[1].stable_ref);
  assert.equal(event.ordinal, 1); // An unidentified call still occupied slot zero.
  const original = JSON.parse(api.resolve(event.stable_ref));
  assert.deepEqual(JSON.parse(event.path).reduce((value, key) => value[key], original), use('second'));
  assert.equal(api.sql('SELECT content FROM tool_results')[0].content, messages[2].text);
});

test('the public tool views preserve each block and match results to a scoped preceding call', (t) => {
  const { db, ingest } = fixture(t);
  const use = (id, name) => ({ type: 'tool_use', id, name, input: { file_path: 'a.txt' } });
  const result = (id, content) => ({ type: 'tool_result', tool_use_id: id, content, is_error: true });
  const message = (role, content, isMeta = false) => ({
    type: role,
    sessionId: 'shared',
    isMeta,
    message: { role, content },
  });
  ingest('claude', 'first.jsonl', [
    message('assistant', [use('b', 'Read'), use('a', 'Write')]),
    message('user', [result('a', 'denied'), result('b', 'missing')]),
    message('assistant', [use('a', 'Edit')]),
    message('user', [result('a', 'retry failed')]),
    message('user', [result('b', 'hidden')], true),
    message('user', [result('b', '')], true),
  ]);
  ingest('claude', 'other.jsonl', [message('user', [result('a', 'orphan')])]);
  ingest('codex', 'trace.jsonl', [
    { type: 'session_meta', payload: { id: 'shared' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'a', output: 'Exit code 1' } },
  ]);
  const pairs = db
    .prepare(
      `
    SELECT c.name, c.input_json, c.file_path, c.ordinal, r.content, r.stable_ref
    FROM tool_results r LEFT JOIN tool_calls c ON c.id=r.tool_call_id
    WHERE r.is_error=1 ORDER BY r.record_id,r.ordinal`,
    )
    .all();
  assert.deepEqual(
    pairs.map((r) => [r.name, r.ordinal, r.content]),
    [
      ['Write', 1, 'denied'],
      ['Read', 0, 'missing'],
      ['Edit', 0, 'retry failed'],
      [null, null, 'orphan'],
      [null, null, 'Exit code 1'],
    ],
  );
  assert.equal(pairs[0].stable_ref, pairs[1].stable_ref);
  assert.equal(JSON.parse(pairs[0].input_json).file_path, 'a.txt');
  assert.equal(pairs[1].file_path, 'a.txt');
  assert.equal(db.prepare('SELECT count(*) n FROM tool_calls').get().n, 3);
});

test('an approval is distinct from a result and same-record dispatch preserves order', (t) => {
  const { db, ingest } = fixture(t);
  const header = (id) => ({ type: 'session_meta', payload: { session_id: id } });
  const event = (type, data) => ({
    type: 'event_msg',
    timestamp: '2026-01-01T00:00:00Z',
    payload: { type, tool_call_id: 'a', ...data },
  });
  ingest('penguin', '1.jsonl', [
    header('one'),
    event('tool_call', { name: 'bash' }),
    event('approval_decision', { decision: 'allow' }),
  ]);
  ingest('penguin', '2.jsonl', [header('one'), event('tool_call_output', { output: 'ok' })]);
  ingest('penguin', '3.jsonl', [header('two'), event('tool_call_output', { output: 'other session' })]);
  ingest('dsh', 'session.v4.jsonl', [
    { type: 'session', version: 4, id: 'one' },
    { type: 'tool/code-dispatch', data: { subCallId: 'a', name: 'run', content: [{ text: 'dispatch' }] } },
  ]);
  const approval = db.prepare('SELECT decision,tool_call_id FROM tool_approvals').get();
  assert.equal(approval.decision, 'allow');
  const pairs = db
    .prepare(
      `
    SELECT r.content,r.tool_call_id,c.name,c.ordinal AS started,r.ordinal AS finished
    FROM tool_results r LEFT JOIN tool_calls c ON c.id=r.tool_call_id ORDER BY r.record_id`,
    )
    .all();
  assert.equal(approval.tool_call_id, pairs[0].tool_call_id);
  assert.deepEqual(
    pairs.map((r) => [r.name, r.content]),
    [
      ['bash', 'ok'],
      [null, 'other session'],
      ['run', 'dispatch'],
    ],
  );
  assert.deepEqual([pairs[2].started, pairs[2].finished], [0, 1]);
});

test('tool migration preserves link-only records and native blobs without a JSON decoder', () => {
  using db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE raw_records(id INTEGER PRIMARY KEY);
    INSERT INTO raw_records VALUES(1);
    CREATE TABLE legacy_records(id,source,raw);
    INSERT INTO legacy_records VALUES(1,'native',x'FF');
    CREATE TABLE legacy_record_calls(record_id,call_id,kind);
    INSERT INTO legacy_record_calls VALUES(1,'t','tool_call'),(1,'t','approval_decision');
    CREATE TABLE legacy_tool_facts(record_id,ordinal,kind,call_id,name,file_path,failed);
    INSERT INTO legacy_tool_facts VALUES(1,3,'call','t','read','a.txt',0);`);
  installTools(db);
  migrateTools(db);
  assert.equal(db.prepare('SELECT ordinal FROM tool_facts').get().ordinal, 3);
  assert.deepEqual(
    db
      .prepare('SELECT kind FROM record_calls ORDER BY kind')
      .all()
      .map((r) => r.kind),
    ['approval_decision', 'tool_call'],
  );
});
