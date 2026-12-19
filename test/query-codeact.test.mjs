import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { importDirectory } from '../src/trace.mjs';
import { createQueryApi } from '../skills/history-research/scripts/query-api.js';

const cli = join(import.meta.dirname, '../trace.mjs');
const runner = join(import.meta.dirname, '../skills/history-research/scripts/query.mjs');

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'codeact-'));
  const path = join(home, 'history.sqlite');
  const db = new DatabaseSync(path);
  t.after(() => {
    if (db.isOpen) db.close();
    rmSync(home, { recursive: true, force: true });
  });
  function load(source, id, rows) {
    const dir = join(home, source);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id + '.jsonl'), rows.map(row => JSON.stringify(row) + '\n').join(''));
    importDirectory(db, dir, source);
  }
  return { home, db, load, path };
}

function claude(text, day, isMeta = false) {
  return { type: 'user', sessionId: 'shared', timestamp: '2026-04-0' + day + 'T12:00:00Z',
    cwd: '/study', uuid: String(day), isMeta, message: { role: 'user', content: text } };
}

test('search filters before ranking and reuses the same scope on syntax recovery and OR fallback', t => {
  const { db, load } = fixture(t);
  load('claude', 'shared', [
    claude('start', 1), claude('alpha-beta', 2), claude('metadata alpha', 3, true),
    claude('nearby', 4), claude('alpha beta other words', 5),
  ]);
  load('penguin', 'shared', [
    { type: 'session_meta', payload: { session_id: 'shared', workspace: '/study' } },
    { type: 'model_msg', payload: { type: 'text', text: 'alpha beta alpha beta' } },
  ]);
  const { search, raw, messages } = createQueryApi(db, 'shared');
  const opts = { sessionId: 'shared', source: 'claude', cwd: '/stu%', project: '-stud%', projectPath: '/study',
    after: '2026-04-02T12:00:00Z', before: '2026-04-06', limit: 1, contextLimit: 1 };
  const [hit] = search('alpha-beta', opts);
  assert.equal(hit.message.text, 'alpha beta other words');
  assert.equal(hit.session.id, 'shared');
  assert.equal(hit.session.is_invoking, undefined);
  assert.equal(hit.context[0].text, 'nearby');
  assert.equal(hit.context.length, 1);
  assert.equal(typeof hit.rank, 'number');
  assert.equal(JSON.parse(raw(hit.message.uuid).text).uuid, '5');
  assert.equal(messages(hit.message.stable_ref).anchor.uuid, hit.message.uuid);
  assert.equal(search('alpha missing', opts).length, 0);
  const [retry] = search('alpha missing', { ...opts, fallback: 'or' });
  assert.deepEqual(retry.message, hit.message);
  assert.deepEqual(retry.context, hit.context);
  assert.equal(search('metadata', opts).length, 0);
  assert.equal(search('metadata', { ...opts, includeMeta: true })[0].message.is_meta, 1);
  const [snippet] = search('other', { snippetTokens: 1, contextLimit: 0 });
  assert.equal(snippet.message.isSnippet, true);
  assert.equal(snippet.message.textLength, hit.message.text.length);
  assert.match(snippet.message.text, /other/);
  assert.deepEqual(snippet.context, []);
  assert.equal(search('alpha', { source: 'penguin' })[0].session.is_invoking, true);
  assert.deepEqual(search('---'), []);
  assert.deepEqual(search('*'), []);
  for (const bad of [{ contextLimit: 7 }, { snippetTokens: 0 }, { limit: -1 }])
    assert.throws(() => search('alpha', bad), RangeError);
});

test('CodeAct accepts a function body, awaits its result and writes only JSON to stdout', t => {
  const { home, db, path, load } = fixture(t);
  load('claude', 'shared', [claude('alpha', 1)]);
  db.close();
  const script = join(home, 'review.js');
  const run = (...args) => JSON.parse(execFileSync(process.execPath, args, { cwd: home, encoding: 'utf8' }));
  writeFileSync(script, `console.log('diagnostic');
    await new Promise(r => setTimeout(r, 1));
    const [hit] = search(args[0]);
    const blocked = query => { try { sql(query); return false } catch { return true } };
    return [hit.message.text, overview().totals.sessions, messages(hit.message.uuid).anchor.text,
      sql("SELECT ? AS n", 3)[0].n, sql("SELECT name FROM pragma_table_info('messages') WHERE name='uuid'")[0].name,
      blocked("DELETE FROM raw_records"),
      blocked("ATTACH ':memory:' AS other"), blocked("SELECT 1; SELECT 2")];`);
  const expected = ['alpha', 1, 'alpha', 3, 'uuid', true, true, true];
  assert.deepEqual(run(cli, '--query', path, script, '--', 'alpha'), expected);
  assert.deepEqual(run(runner, path, script, '--', 'alpha'), expected);
  writeFileSync(script, 'return [graph,graphStatus.reason,search("alpha").length]');
  assert.deepEqual(run(runner, '--graph', path, script), [null, 'missing_graph', 1]);
});

test('invocation identity follows the current script, never the newest unrelated session', t => {
  const { db, load } = fixture(t);
  const now = Date.now();
  const add = (id, text, ago) => load('claude', id, [
    { ...claude(text, 1), timestamp: new Date(now - ago).toISOString(), sessionId: id },
  ]);
  const query = 'unique-invocation.js';
  add('caller', 'node trace.mjs --query ' + query, 5000);
  add('other', 'A plain mention of ' + query, 0);
  const current = () => createQueryApi(db, '', query);
  assert.equal(current().overview().current.session_id, 'caller');
  assert.equal(current().sessions({ sessionId: 'caller' })[0].is_invoking, true);
  add('collision', 'node trace.mjs --query ' + query, 2000);
  assert.equal(current().overview().current.session_id, null);

  const body = 'const hits = search("alpha");\nreturn hits.slice(0, 2);';
  add('quoted', body, 3000);
  const fallback = () => createQueryApi(db, '', 'unrecorded-path.js', body).overview().current.session_id;
  assert.equal(fallback(), null);
  add('first', 'node trace.mjs --query $file\n' + JSON.stringify(body), 60000);
  assert.equal(fallback(), 'first');
  add('second', 'node trace.mjs --query $file\n' + body, 1000);
  assert.equal(fallback(), null);
});
