import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../trace.mjs', import.meta.url));
const skill = fileURLToPath(new URL('../skills/history-research/scripts/query.mjs', import.meta.url));
const fixture = new URL('../references/reading/penguin-harness/packages/core/test/fixtures/trace-bytes.jsonl', import.meta.url);

test('Penguin tool names find the actual call in fresh and migrated FTS indexes', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'penguin-tool-name-'));
  const frozen = join(home, 'frozen');
  mkdirSync(frozen);
  t.after(() => {
    chmodSync(frozen, 0o755);
    rmSync(home, { recursive: true, force: true });
  });
  const input = join(home, 'input');
  mkdirSync(input);
  const file = join(input, 'trace.jsonl');
  copyFileSync(fixture, file);
  const lines = readFileSync(file, 'utf8').match(/[^\n]*\n/g);
  const callLine = lines.find(s => JSON.parse(s).payload.type === 'tool_call');
  const call = JSON.parse(callLine);
  const session = JSON.parse(lines[0]).payload.session_id;
  const database = join(home, 'history.db');
  const script = join(home, 'query.mjs');
  writeFileSync(script, [
    'export default ({fts,sql,toolChain}) => ({',
    `names:fts('"exec_command"').map(h=>h.stable_ref),`,
    'args:fts("ls").map(h=>h.stable_ref), only:fts("nameonly").map(h=>h.stable_ref),',
    'chain:toolChain("penguin",' + JSON.stringify(session) + ',"call_1").map(h=>h.kind),',
    'seq:sql("SELECT max(seq) AS n FROM ingest_changes")[0].n,',
    'offset:sql("SELECT byte_end FROM file_offsets")[0].byte_end})',
  ].join('\n'));
  const run = (command, db, ...args) => execFileSync(process.execPath, [cli, command, db, ...args]);
  const search = (db, term) => JSON.parse(run('search', db, term));
  const query = db => JSON.parse(execFileSync(process.execPath, [skill, db, script]));

  assert.equal(JSON.parse(run('import', database, input)).added, 26);
  const [hit] = search(database, 'exec_command');
  assert.equal(search(database, 'exec_command').length, 1);
  assert.equal(hit.kind, 'tool_call');
  const cited = run('resolve', database, JSON.stringify(hit));
  assert.equal(JSON.parse(cited).payload.tool_call_id, 'call_1');
  assert.deepEqual(cited, Buffer.from(callLine));
  const fresh = query(database);
  assert.equal(fresh.names.length, 1);
  assert.deepEqual(fresh.names, fresh.args);
  assert.deepEqual(run('resolve', database, fresh.names[0]), Buffer.from(callLine));
  assert.deepEqual(fresh.chain, ['tool_call', 'approval_decision', 'tool_call_output']);

  const noArgs = { ...call, payload: { type: 'tool_call', name: 'nameonly', tool_call_id: 'call_2' } };
  appendFileSync(file, JSON.stringify(noArgs) + '\n');
  assert.equal(JSON.parse(run('import', database, input)).added, 1);
  const expected = query(database);
  assert.equal(expected.only.length, 1);

  // Recreate the two legacy derived states while retaining real archive bytes and cursors.
  const db = new DatabaseSync(database);
  try {
    const getId = ref => db.prepare('SELECT id FROM records WHERE stable_ref=?').get(ref).id;
    db.prepare('UPDATE messages SET body=? WHERE rowid=?').run(call.payload.arguments, getId(expected.args[0]));
    const previouslyEmpty = getId(expected.only[0]);
    db.prepare('DELETE FROM messages WHERE rowid=?').run(previouslyEmpty);
    db.prepare('DELETE FROM message_semantics WHERE record_id=?').run(previouslyEmpty);
  } finally {
    db.close();
  }
  assert.equal(JSON.parse(run('import', database, input)).added, 0);
  rmSync(file);
  const before = query(database);
  assert.deepEqual(before, { ...expected, names: [], only: [] });
  const savedRef = before.args[0];

  const copy = join(frozen, 'legacy.db');
  copyFileSync(database, copy);
  chmodSync(copy, 0o444);
  chmodSync(frozen, 0o555);
  const bytes = readFileSync(copy);
  assert.deepEqual(query(copy), before);
  assert.deepEqual(search(copy, 'exec_command'), []);
  assert.equal(search(copy, 'ls').length, 1);
  assert.deepEqual(run('resolve', copy, savedRef), Buffer.from(callLine));
  assert.deepEqual(readFileSync(copy), bytes);
  assert.deepEqual(readdirSync(frozen), ['legacy.db']);

  for (let pass = 0; pass < 2; pass++) {
    run('migrate', database);
    assert.deepEqual(query(database), expected);
    assert.deepEqual(search(database, 'exec_command'), [hit]);
    assert.equal(search(database, 'nameonly').length, 1);
    assert.deepEqual(run('resolve', database, savedRef), Buffer.from(callLine));
  }
});
