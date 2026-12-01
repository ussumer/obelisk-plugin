import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { callRecords, importDirectory, resolve } from '../src/trace.mjs';

const fixture = fileURLToPath(new URL('./fixtures/penguin/', import.meta.url));
const gold = JSON.parse(readFileSync(join(fixture, 'evidence.json')));
const cli = fileURLToPath(new URL('../trace.mjs', import.meta.url));

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'penguin-trace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('retrieve both answers and replay the exact cited bytes after reimport and source removal', t => {
  const dir = temporary(t);
  const root = join(dir, 'traces');
  cpSync(fixture, root, { recursive: true });
  const file = join(root, gold.segment);
  const bytes = readFileSync(file);
  const lines = bytes.toString().match(/[^\n]*\n/g).map(line => Buffer.from(line));
  const dbPath = join(dir, 'index.db');
  const run = (command, ...args) => execFileSync(process.execPath, [cli, command, dbPath, ...args]);
  const json = (...args) => JSON.parse(run(...args));
  const evidence = () => {
    const hits = json('search', 'SQLite');
    assert.equal(hits.length, 1);
    const [decision] = hits;
    const [callId] = decision.body.match(/call_\d+/);
    const chain = json('call', decision.session, callId);
    assert.deepEqual(chain.map(row => row.kind), ['tool_call', 'approval_decision', 'tool_call_output']);
    return [decision, chain[2]];
  };
  assert.equal(json('import', root).added, 7);
  const refs = evidence();
  assert.equal(json('import', root).added, 0);
  assert.deepEqual(evidence(), refs);
  rmSync(file);
  const replay = ref => run('resolve', JSON.stringify(ref));
  const raw = refs.map(replay);
  const [why, failure] = gold.questions;
  assert.deepEqual(raw, why.lines.map(n => lines[n - 1]));
  for (const [i, ref] of refs.entries()) {
    assert.deepEqual(raw[i], bytes.subarray(ref.start, ref.end));
  }
  assert.deepEqual(raw[1], lines[failure.lines[0] - 1]);
  const output = JSON.parse(raw[1]).payload.output.split('\n');
  assert.deepEqual(output.slice(0, 2), ['FAILED ' + failure.test, failure.error]);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) AS n FROM records').get().n, 7);
  const unknown = db.prepare("SELECT * FROM records WHERE kind='fixture_annotation'").get();
  assert.deepEqual(resolve(db, unknown), lines[4]);
  assert.throws(() => resolve(db, { ...refs[0], start: refs[1].start }), /Invalid trace citation/);
});

test('official call_1 survives equal timestamps and CRLF delimiters', t => {
  const dir = temporary(t);
  const upstream = new URL('../references/reading/penguin-harness/packages/core/test/fixtures/trace-bytes.jsonl', import.meta.url);
  const lines = readFileSync(upstream, 'utf8').trimEnd().split(/\r?\n/);
  writeFileSync(join(dir, 'trace-bytes.jsonl'), lines.join('\r\n') + '\r\n');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  assert.equal(importDirectory(db, dir), lines.length);
  const records = callRecords(db, JSON.parse(lines[0]).payload.session_id, 'call_1');
  assert.deepEqual(records.map(ref => resolve(db, ref).toString()), [12, 13, 16].map(i => lines[i] + '\r\n'));
});
