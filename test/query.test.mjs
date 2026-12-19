import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../trace.mjs', import.meta.url));
const fixtures = fileURLToPath(new URL('fixtures/penguin/', import.meta.url));
test('an agent-written monthly query pins session, message and tool-workflow evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'codeact-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'history.sqlite');
  const script = join(dir, 'review.mjs');
  const input = join(dir, 'input');
  const run = (command, ...args) => execFileSync(process.execPath, [cli, command, db, ...args]);
  cpSync(fixtures, input, { recursive: true });
  const file = join(input, JSON.parse(readFileSync(join(input, 'evidence.json'))).segment);
  const bytes = readFileSync(file);
  const lines = bytes.toString().match(/[^\n]*\n/g);
  const header = JSON.parse(lines[0]);
  const earlier = JSON.parse(lines.at(-1));
  earlier.timestamp = header.timestamp = '2026-11-30T15:59:59Z';
  header.payload.session_id = 'nov-planning';
  earlier.payload.text = 'Keep SQLite pending a recovery test.';
  writeFileSync(join(input,'nov.jsonl'), [header,earlier].map(row => JSON.stringify(row)+'\n').join(''));
  run('import', input);
  writeFileSync(script, `export default api => {
    const {sql,fts,resolve,sessionWindow,toolChain}=api;
    const decisions=fts('SQLite').sort((a,b)=>a.timestamp.localeCompare(b.timestamp));
    const last=decisions.at(-1);
    const callId=JSON.parse(resolve(last.stable_ref)).payload.text.match(/call_\\d+/)[0];
    return {surface:Object.keys(api).sort(),months:decisions.map(d=>d.timestamp.slice(0,7)),
      session:sql('SELECT stable_ref FROM records WHERE source=? AND session=? ORDER BY segment,start',last.source,last.session).map(r=>r.stable_ref),
      failure:sql('SELECT m.role,m.native_role,c.name,r.stable_ref FROM messages m JOIN tool_results r USING(record_id) JOIN tool_calls c ON c.id=r.tool_call_id WHERE r.is_error=1'),
      message:[last.stable_ref],workflow:toolChain(last.source,last.session,callId).map(r=>r.stable_ref),
      adjacent:sessionWindow(last.stable_ref,1,0).map(r=>r.stable_ref)};
  }`);
  const refs = JSON.parse(run('query', script));
  assert.deepEqual(refs.surface, [
    'context','failures','fileHistory','fts','messages','overview','raw','recent','resolve','search',
    'sessionWindow','sessions','sql','subagents','summaries','thread','toolChain','trace','workflowTree','workflows',
  ]);
  assert.deepEqual(refs.months, ['2026-11','2026-12']);
  assert.equal(refs.adjacent[0],refs.workflow.at(-1));
  assert.deepEqual(refs.failure, [{
    role: 'tool', native_role: 'user', name: 'exec_command', stable_ref: refs.workflow.at(-1),
  }]);
  appendFileSync(file, lines.at(-1));
  run('import', input);
  for (const [key, original] of Object.entries({
    session:bytes, message:Buffer.from(lines[6]), workflow:Buffer.from(lines[2]+lines[3]+lines[5]),
  })) assert.deepEqual(Buffer.concat(refs[key].map(ref=>run('resolve', ref))), original);

  for (const statement of ['DELETE FROM raw_records', 'DELETE FROM record_meta', 'ATTACH DATABASE \":memory:\" AS other']) {
    writeFileSync(script, 'export default ({sql})=>sql('+JSON.stringify(statement)+')');
    const attempt = spawnSync(process.execPath, [cli, 'query', db, script], { encoding:'utf8' });
    assert.notEqual(attempt.status, 0);
    assert.match(attempt.stderr, /authorized|readonly/);
  }
});
