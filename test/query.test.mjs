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
  writeFileSync(script, `export default ({sql,session,message,workflow,raw}) => {
    const decisions = sql(\`SELECT r.* FROM messages JOIN visible_records r ON r.id=messages.rowid
      WHERE messages MATCH ? AND julianday(timestamp)>=julianday(?) AND julianday(timestamp)<julianday(?)
      ORDER BY julianday(timestamp)\`, 'SQLite','2026-11-01T00:00:00+08:00','2027-01-01T00:00:00+08:00');
    const last = decisions.at(-1);
    const id = JSON.parse([...raw(message(last))][0]).payload.text.match(/call_\\d+/)[0];
    return { months:decisions.map(d=>d.timestamp.slice(0,7)), session:session(last.source,last.session),
      message:message(last), workflow:workflow(last.source,last.session,id) };
  }`);
  const refs = JSON.parse(run('query', script));
  assert.deepEqual(refs.months, ['2026-11','2026-12']);
  appendFileSync(file, lines.at(-1));
  run('import', input);
  for (const [key, original] of Object.entries({
    session:bytes, message:Buffer.from(lines[6]), workflow:Buffer.from(lines[2]+lines[3]+lines[5]),
  })) assert.deepEqual(run('expand', JSON.stringify(refs[key])), original);

  for (const statement of ['DELETE FROM records', 'ATTACH DATABASE \":memory:\" AS other']) {
    writeFileSync(script, 'export default ({sql})=>sql('+JSON.stringify(statement)+')');
    const attempt = spawnSync(process.execPath, [cli, 'query', db, script], { encoding:'utf8' });
    assert.notEqual(attempt.status, 0);
    assert.match(attempt.stderr, /authorized|readonly/);
  }
});
