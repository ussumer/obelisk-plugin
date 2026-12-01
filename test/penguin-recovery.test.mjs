import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../skills/history-research/scripts/query.mjs', import.meta.url));
test('workspace queries recover past a Penguin torn line with reproducible byte citations', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'penguin-heal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const traces = join(root, 'traces');
  mkdirSync(workspace);
  mkdirSync(traces);
  const file = join(traces, 'session_001.jsonl');
  const header =
    '\r\n' + JSON.stringify({ type: 'session_meta', payload: { session_id: 's', workspace } }) + '\n';
  const message = (text) =>
    JSON.stringify({ type: 'model_msg', payload: { type: 'text', role: 'user', text } }) + '\r\n';
  const a = message('alpha ' + '旧'.repeat(1800));
  const b = '{"type":"model_msg","payload":{"text":"残';
  const c = message('charlie 恢复');
  const blanks = '\n \t\r\n';
  const startB = Buffer.byteLength(header + a);
  const endB = startB + Buffer.byteLength(b + '\n');
  const startC = endB + Buffer.byteLength(blanks);
  const script = join(workspace, 'inspect.mjs');
  writeFileSync(
    script,
    `export default ({sql, fts, resolve}) => ({
    rows:sql('SELECT stable_ref,start,end FROM records ORDER BY start'),
    cursor:sql("SELECT byte_end FROM file_offsets WHERE source='penguin'")[0]?.byte_end,
    events:sql('SELECT count(*) n, max(seq) watermark FROM ingest_changes')[0],
    hits:fts('alpha OR charlie').map(row=>row.stable_ref),
    raw:sql('SELECT stable_ref FROM records ORDER BY start').map(r=>resolve(r.stable_ref).toString('base64')),
  })`,
  );
  function query(index = 'incremental') {
    const res = spawnSync(process.execPath, [runner, script], {
      cwd: workspace,
      encoding: 'utf8',
      env: {
        ...process.env,
        OBELISK_DATA_HOME: join(root, index),
        OBELISK_PENGUIN_ROOT: traces,
        OBELISK_CODEX_ROOT: join(root, 'no-codex'),
        OBELISK_CLAUDE_ROOT: join(root, 'no-claude'),
        OBELISK_DSH_ROOT: join(root, 'no-dsh'),
      },
    });
    assert.equal(res.status, 0, res.stderr);
    return { state: JSON.parse(res.stdout), stderr: res.stderr };
  }
  const foreign = join(root, 'other-project');
  mkdirSync(foreign);
  writeFileSync(
    join(traces, 'foreign.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { session_id: 's', workspace: foreign } }) +
      '\n' +
      a +
      b +
      '\n' +
      c,
  );
  writeFileSync(file, header + a);
  const initial = query().state;
  const oldRef = initial.rows[1].stable_ref;
  assert.deepEqual(initial.hits, [oldRef]);
  assert.equal(initial.cursor, startB);
  assert.deepEqual(initial.events, { n: 2, watermark: 2 });
  appendFileSync(file, b);
  assert.deepEqual(query().state, initial);

  appendFileSync(file, '\n' + blanks + c);
  const recovered = query();
  assert.ok(recovered.stderr.includes(file + ' at bytes [' + startB + ', ' + endB + ')'));
  const state = recovered.state;
  const newRef = state.rows[2].stable_ref;
  assert.deepEqual(new Set(state.hits), new Set([oldRef, newRef]));
  assert.equal(state.rows[1].stable_ref, oldRef);
  assert.deepEqual(
    state.rows.map((r) => [r.start, r.end]),
    [
      [2, Buffer.byteLength(header)],
      [Buffer.byteLength(header), startB],
      [startC, startC + Buffer.byteLength(c)],
    ],
  );
  assert.deepEqual(
    state.raw.slice(1),
    [a, c].map((s) => Buffer.from(s).toString('base64')),
  );
  assert.deepEqual(state.events, { n: 3, watermark: 3 });
  assert.equal(state.cursor, startC + Buffer.byteLength(c));
  const replay = query();
  assert.deepEqual(replay.state, state);
  assert.doesNotMatch(replay.stderr, /Skipped malformed/);
  assert.deepEqual(query('empty-index').state, state);

  // Replace an archived JSON line outside the tail checksum with an invalid one.
  // The old evidence and checkpoint must survive the failed full-prefix replay.
  writeFileSync(file + '.new', header + a.replace('{', '!') + b + '\n' + blanks + c + message('uncommitted'));
  renameSync(file + '.new', file);
  const changed = query();
  assert.match(changed.stderr, /Trace changed at byte/);
  assert.deepEqual(changed.state, state);
});

test('Codex, Claude and DSH refresh still roll back a suffix with a malformed completed line', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'strict-jsonl-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../trace.mjs', import.meta.url));
  for (const [source, name, header] of [
    ['codex', 'rollout.jsonl', { type: 'session_meta', payload: { id: 's', cwd: root } }],
    [
      'claude',
      's.jsonl',
      { type: 'user', sessionId: 's', cwd: root, message: { role: 'user', content: 'first' } },
    ],
    ['dsh', 'session.v3.jsonl', { type: 'session', version: 3, id: 's', cwd: root }],
  ]) {
    const dir = join(root, source);
    mkdirSync(dir);
    const file = join(dir, name);
    const database = join(dir, 'history.sqlite');
    const head = JSON.stringify(header) + '\n';
    writeFileSync(file, head);
    function run(command, ...args) {
      const result = spawnSync(process.execPath, [cli, command, database, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result;
    }
    assert.equal(JSON.parse(run('track', '--source', source, dir).stdout).added, 1);
    appendFileSync(file, '{"type":"before"}\n{"torn":\n{"type":"after"}\n');
    const refresh = run('refresh');
    assert.equal(JSON.parse(refresh.stdout).added, 0);
    assert.match(refresh.stderr, /Invalid record at byte/);
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM records').get().n, 1);
      assert.equal(db.prepare('SELECT byte_end FROM file_offsets').get().byte_end, Buffer.byteLength(head));
    } finally {
      db.close();
    }
  }
});
