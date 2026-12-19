import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../trace.mjs', import.meta.url));
const runner = fileURLToPath(new URL('../skills/history-research/scripts/query.mjs', import.meta.url));
const pack = fileURLToPath(new URL('./fixtures/graph/baseline-evidence.tar.gz', import.meta.url));
const line = (x) => JSON.stringify(x) + '\r\n';
const digest = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const run = (...args) =>
  execFileSync(process.execPath, [cli, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
const info = (...args) => JSON.parse(run('graph', ...args));
function database(path, fn, readOnly = false) {
  const db = new DatabaseSync(path, { readOnly });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const evidence = (path) =>
  database(path, (db) => db.prepare('SELECT * FROM evidence ORDER BY stable_ref').all(), true);
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'graph-evidence-'));
  t.after(() => {
    for (const phase of ['10', '11', '12'])
      for (const space of ['A', 'B']) {
        const frozen = join(root, 'frozen', phase, space);
        if (existsSync(frozen)) chmodSync(frozen, 0o755);
      }
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('management CLI binds six exact M0 snapshots; preserves bytes, UTC cutoff and isolated coverage', (t) => {
  const root = setup(t);
  execFileSync('tar', ['xzf', pack, '-C', root]);
  const manifest = join(root, 'summary.json');
  const frozen = JSON.parse(readFileSync(manifest));
  for (const snap of frozen.snapshots) {
    const { phase, workspace, H } = snap;
    const history = join(root, 'frozen', phase, workspace, 'history.sqlite');
    const graph = join(root, phase + workspace + '.sqlite');
    const args = ['--history', history, '--graph', graph, '--manifest', manifest];
    const missing = info('status', ...args);
    assert.equal(missing.status, 'missing');
    assert.ok(!existsSync(graph));
    const status = info('build', ...args);
    assert.equal(status.query_ready, false);
    assert.equal(status.archive_generation, 'sha256:' + snap.sha256);
    assert.equal(status.processed_seq, H);
    assert.equal(status.phase, phase);
    assert.deepEqual(Object.fromEntries(status.coverage.map((c) => [c.source, c.status])), snap.sources);
    assert.deepEqual(info('refresh', ...args), status);
    const rows = evidence(graph);
    const expected = database(
      history,
      (db) => db.prepare('SELECT stable_ref,raw FROM records ORDER BY stable_ref').all(),
      true,
    );
    assert.deepEqual(
      rows.map((r) => r.stable_ref),
      expected.map((r) => r.stable_ref),
    );
    if (phase === '10' && workspace === 'A') {
      assert.throws(
        () => info('build', '--history', history, '--manifest', manifest, '--graph', history + '-journal'),
        /separate/,
      );
      assert.ok(!existsSync(history + '-journal'));
      const i = expected.findIndex((r) => Buffer.from(r.raw).includes('checksum mismatch'));
      assert.equal(rows[i].speaker, 'tool');
      assert.deepEqual(run('resolve', history, rows[i].stable_ref), Buffer.from(expected[i].raw));
      const range = info(
        'status',
        ...args,
        '--after',
        '2026-10-12',
        '--before',
        '2026-10-20',
        '--bucket',
        'week',
      );
      assert.deepEqual(range.buckets, [{ bucket: '2026-W42', count: 4 }]);
      const partial = info(
        'status',
        ...args,
        '--after',
        '2026-10-12T00:00:01Z',
        '--before',
        '2026-10-20T01:02:03+02:00',
        '--bucket',
        'month',
      );
      const n = rows.filter((r) => r.event_time >= partial.after && r.event_time < partial.before).length;
      assert.deepEqual(partial.buckets, [{ bucket: '2026-10', count: n }]);
      assert.throws(() => info('status', ...args, '--after', '2026-02-30'), /UTC date/);
      assert.equal(range.unknown_time, 3);
    }
    assert.equal(digest(history), snap.sha256);
    assert.throws(() => info('status', ...args, '--workspace', '/external'));
  }
  const old = join(root, 'legacy.sqlite'),
    graph = join(root, '10A.sqlite');
  copyFileSync(join(root, 'frozen', '10', 'A', 'history.sqlite'), old);
  chmodSync(old, 0o600);
  const before = database(old, (db) => db.prepare('SELECT * FROM ingest_changes ORDER BY seq').all());
  run('migrate', old);
  const generation = () =>
    database(
      old,
      (db) => db.prepare('SELECT archive_generation FROM archive_space').get().archive_generation,
    );
  const original = generation();
  run('migrate', old);
  assert.equal(generation(), original);
  assert.deepEqual(
    database(old, (db) => db.prepare('SELECT * FROM ingest_changes ORDER BY seq').all()),
    before,
  );
  assert.throws(() => info('build', '--history', old, '--graph', graph, '--manifest', manifest), /digest/);
  assert.throws(() => info('refresh', '--history', old, '--graph', graph), /mismatch/);
  const args = ['--history', old, '--graph', graph];
  assert.equal(info('build', ...args).archive_generation, original);
  const copy = join(root, 'copy.db');
  copyFileSync(old, copy);
  assert.equal(info('refresh', '--history', copy, '--graph', graph).archive_generation, original);
  copyFileSync(join(root, 'frozen', '10', 'A', 'history.sqlite'), old);
  chmodSync(old, 0o600);
  run('migrate', old);
  assert.notEqual(generation(), original);
  assert.throws(() => info('status', ...args), /mismatch/);
  assert.equal(info('build', ...args).processed_seq, before.length);
});

test('default workspace graph rechecks attribution, mirror, DSH generation and exact workflow head', (t) => {
  const root = setup(t),
    work = join(root, 'workspace'),
    env = { ...process.env, OBELISK_DATA_HOME: join(root, 'data') };
  mkdirSync(work);
  for (const source of ['CLAUDE', 'CODEX', 'DSH', 'PENGUIN']) {
    env['OBELISK_' + source + '_ROOT'] = join(root, source);
    mkdirSync(join(root, source));
  }
  const history = join(
    root,
    'data',
    'projects',
    createHash('sha256').update(work).digest('hex'),
    'history.sqlite',
  );
  mkdirSync(join(history, '..'), { recursive: true });
  const file = join(root, 'CLAUDE', 's.jsonl');
  const claude = (text, cwd) =>
    line({ type: 'user', sessionId: 's', cwd, message: { role: 'user', content: text } });
  writeFileSync(file, claude('orphan'));
  run('import', history, '--source', 'claude', join(root, 'CLAUDE'));
  const query = join(root, 'query.mjs');
  writeFileSync(query, 'export default ({sql})=>sql("SELECT max(seq) AS h FROM ingest_changes")');
  const sync = () => execFileSync(process.execPath, [runner, query], { cwd: work, env, stdio: 'pipe' });
  const graph = join(history, '..', 'graph.sqlite');
  const manage = (action) =>
    JSON.parse(execFileSync(process.execPath, [cli, 'graph', action], { cwd: work, env, stdio: 'pipe' }));
  sync();
  manage('build');
  assert.deepEqual(evidence(graph), []);
  const codex = join(root, 'CODEX', 's.jsonl'),
    dsh = join(root, 'DSH', 's');
  mkdirSync(dsh);
  writeFileSync(
    codex,
    line({ type: 'session_meta', payload: { id: 's', cwd: work } }) +
      line({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ text: 'mirror' }] },
      }),
  );
  const dshRows = (v) =>
    line({ type: 'session', version: v, id: 's', cwd: work }) +
    line({ type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: 'generation ' + v }] } });
  writeFileSync(join(dsh, 'session.v2.jsonl'), dshRows(2));
  appendFileSync(file, claude('accepted', work));
  const dir = join(root, 'CLAUDE', 's', 'workflows');
  mkdirSync(dir, { recursive: true });
  const side = join(dir, 'run.json'),
    workflow = (status) => JSON.stringify({ runId: 'r', status, timestamp: '2026-12-01T03:00:00+03:00' });
  writeFileSync(side, workflow('running'));
  sync();
  assert.equal(manage('status').status, 'lagging');
  manage('refresh');
  const early = evidence(graph);
  const ref = (source, start) =>
    database(
      history,
      (db) =>
        db.prepare('SELECT stable_ref FROM records WHERE source=? AND start=?').get(source, start).stable_ref,
    );
  assert.ok(early.some((r) => r.stable_ref === ref('claude', 0)));
  const mirror = early.find((r) => r.source === 'codex' && r.speaker === 'user').stable_ref;
  const oldWorkflow = early.find((r) => r.ref_type === 'workflow').stable_ref;
  const oldDsh = early.filter((r) => r.source === 'dsh').map((r) => r.stable_ref);
  appendFileSync(codex, line({ type: 'event_msg', payload: { type: 'user_message', message: 'mirror' } }));
  writeFileSync(join(dsh, 'session.v3.jsonl'), dshRows(3));
  writeFileSync(side, workflow('complete'));
  sync();
  manage('refresh');
  const current = evidence(graph);
  for (const old of [mirror, oldWorkflow, ...oldDsh]) assert.ok(!current.some((r) => r.stable_ref === old));
  assert.equal(run('resolve', history, oldWorkflow).toString(), workflow('running'));
  const currentWorkflow = current.find((r) => r.ref_type === 'workflow');
  assert.equal(run('resolve', history, currentWorkflow.stable_ref).toString(), workflow('complete'));
  assert.equal(currentWorkflow.event_time, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(manage('refresh'), manage('build'));
  assert.deepEqual(evidence(graph), current);

  // A failed full scan with no new message must still invalidate the old coverage.
  appendFileSync(file, 'bad json\n');
  sync();
  assert.equal(manage('status').status, 'lagging');
  const failed = manage('refresh').coverage.find((c) => c.source === 'claude');
  assert.equal(failed.status, 'read-failed');
  assert.ok(failed.diagnostic);
  const kinds = database(history, (db) =>
    db
      .prepare('SELECT DISTINCT kind FROM ingest_changes')
      .all()
      .map((r) => r.kind),
  );
  assert.deepEqual(kinds.sort(), ['active-segment', 'record', 'session-attributed', 'workflow-head']);
});

test('page boundaries pin H; publication survives crash, competing refresh and unknown event', async (t) => {
  const root = setup(t),
    work = join(root, 'space'),
    traces = join(root, 'logs'),
    archive = join(root, 'history.sqlite');
  const graph = join(root, 'graph.sqlite'),
    clean = join(root, 'replay.sqlite');
  mkdirSync(work);
  mkdirSync(traces);
  const log = join(traces, 'log.jsonl');
  const msg = (i) =>
    line({
      type: 'model_msg',
      timestamp: '2026-10-01T00:00:00Z',
      payload: { role: 'user', type: 'message', text: 'step ' + i },
    });
  writeFileSync(
    log,
    line({ type: 'session_meta', payload: { session_id: 'run', workspace: work } }) + msg(0),
  );
  run('import', archive, traces);
  database(archive, (db) => {
    db.exec(
      'PRAGMA journal_mode=WAL; CREATE TABLE archive_space(singleton INTEGER PRIMARY KEY,workspace TEXT)',
    );
    db.prepare('INSERT INTO archive_space VALUES(1,?)').run(work);
  });
  run('migrate', archive);
  const args = ['--history', archive, '--graph', graph];
  const initial = info('build', ...args);
  const older = join(root, 'older.sqlite');
  database(archive, (db) => db.prepare('VACUUM INTO ?').run(older));
  appendFileSync(log, Array.from({ length: 300 }, (_, i) => msg(i + 1)).join(''));
  run('import', archive, traces);
  const held = join(root, 'held'),
    release = join(root, 'release'),
    hook = join(root, 'pause.mjs');
  writeFileSync(
    hook,
    `
    import { DatabaseSync } from 'node:sqlite';
    import { existsSync,writeFileSync } from 'node:fs';
    const exec=DatabaseSync.prototype.exec, prepare=DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare=function(sql) {
      const statement=prepare.call(this,sql);
      if(sql.includes('ORDER BY seq LIMIT 256') && process.env.PAGE_PAUSE) {
        const all=statement.all.bind(statement);
        statement.all=(...args)=>{
          const result=all(...args);
          if(!existsSync(${JSON.stringify(held)})) {
            writeFileSync(${JSON.stringify(held)},'');
            const deadline=Date.now()+30000;
            while(!existsSync(${JSON.stringify(release)})) {
              if(Date.now()>deadline) throw new Error('Page barrier timed out');
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
            }
          }
          return result;
        }
      }
      return statement;
    };
    DatabaseSync.prototype.exec=function(sql) {
      if(process.env.CRASH_COMMIT && sql==='COMMIT') {
        writeFileSync(${JSON.stringify(join(root, 'crash-at-commit'))},'');
        process.kill(process.pid,'SIGKILL');
      }
      return exec.call(this,sql);
    };`,
  );
  const fork = (extra = {}) => {
    const child = spawn(process.execPath, ['--import', pathToFileURL(hook).href, cli, 'graph', 'refresh', ...args], {
      env: { ...process.env, ...extra },
    });
    t.after(() => child.kill());
    let out = '',
      err = '';
    child.stdout.on('data', (s) => (out += s));
    child.stderr.on('data', (s) => (err += s));
    return once(child, 'close').then(([code, signal]) => ({ code, signal, out, err }));
  };
  const killed = await fork({ CRASH_COMMIT: '1' });
  assert.ok(existsSync(join(root, 'crash-at-commit')), killed.err);
  if (process.platform === 'win32') assert.notEqual(killed.code, 0);
  else assert.equal(killed.signal, 'SIGKILL');
  assert.equal(info('status', ...args).processed_seq, initial.processed_seq);
  assert.equal(evidence(graph).length, 2);
  const first = fork({ PAGE_PAUSE: '1' });
  for (let i = 0; i < 1000 && !existsSync(held); i++) await setTimeout(20);
  assert.ok(existsSync(held), 'first page');
  appendFileSync(log, msg(301));
  run('import', archive, traces);
  const second = fork();
  writeFileSync(release, '');
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.code, 0, one.err);
  assert.equal(two.code, 0, two.err);
  assert.equal(JSON.parse(one.out).processed_seq, initial.processed_seq + 300);
  assert.equal(JSON.parse(two.out).processed_seq, initial.processed_seq + 301);
  assert.throws(() => info('build', '--history', older, '--graph', graph), /rewind/);
  info('build', '--history', archive, '--graph', clean);
  assert.deepEqual(evidence(graph), evidence(clean));
  database(archive, (db) =>
    db.exec("INSERT INTO ingest_changes(kind,source,session) VALUES('future-event','penguin','run')"),
  );
  assert.throws(() => info('refresh', ...args), /future-event at seq 304/);
  assert.equal(info('status', ...args).processed_seq, 303);
  assert.deepEqual(evidence(graph), evidence(clean));
});

test('shared immutable history requires a project, isolates nested projects and unknown attribution', (t) => {
  const root = setup(t),
    archive = join(root, 'explicit.db'),
    graph = join(root, 'g.db'),
    manifest = join(root, 'manifest.json');
  const nested = join(root, 'child'),
    logs = join(root, 'claude');
  mkdirSync(nested);
  mkdirSync(logs);
  for (const [id, cwd] of [
    ['a', root],
    ['b', nested],
    ['u', undefined],
  ]) {
    writeFileSync(
      join(logs, id + '.jsonl'),
      line({ type: 'user', sessionId: id, cwd, message: { role: 'user', content: 'same' } }),
    );
  }
  // Same session ID, but this sidecar has no archived sibling owner transcript.
  const shadow = join(logs, 'unrelated', 'a', 'workflows');
  mkdirSync(shadow, { recursive: true });
  writeFileSync(join(shadow, 'run.json'), JSON.stringify({ runId: 'shadow' }));
  run('import', archive, '--source', 'claude', logs);
  run('migrate', archive);
  assert.equal(
    database(archive, (db) => db.prepare("SELECT 1 FROM sqlite_master WHERE name='archive_space'").get()),
    undefined,
  );
  writeFileSync(
    manifest,
    JSON.stringify({ snapshots: [{ sha256: digest(archive), H: 4, phase: 'dev', sources: {} }] }),
  );
  const args = ['--history', archive, '--graph', graph, '--manifest', manifest];
  assert.throws(() => info('build', ...args), /explicit project/);
  for (const [project, id] of [
    [root, 'a'],
    [nested, 'b'],
  ]) {
    const s = info('build', ...args, '--workspace', project);
    assert.ok(s.coverage.every((c) => c.status === 'unknown'));
    assert.deepEqual(
      evidence(graph).map((r) => r.session),
      [id],
    );
  }
});

test('a prompt sync attests to one file while a completed empty-root traversal has separate coverage', (t) => {
  const root = setup(t);
  const work = join(root, 'workspace'),
    day = join(root, 'penguin', 'day');
  mkdirSync(work);
  mkdirSync(day, { recursive: true });
  const trace = join(day, 'trace.jsonl');
  writeFileSync(trace, line({ type: 'session_meta', payload: { session_id: 's', workspace: work } }));
  const env = {
    ...process.env,
    OBELISK_DATA_HOME: join(root, 'data'),
    OBELISK_PENGUIN_ROOT: join(root, 'penguin'),
    OBELISK_CLAUDE_ROOT: join(root, 'claude'),
    OBELISK_CODEX_ROOT: join(root, 'missing'),
    OBELISK_DSH_ROOT: join(root, 'dsh'),
  };
  mkdirSync(env.OBELISK_CLAUDE_ROOT);
  mkdirSync(env.OBELISK_DSH_ROOT);
  const hook = fileURLToPath(new URL('../skills/history-research/scripts/hook.js', import.meta.url));
  execFileSync(process.execPath, [hook], { cwd: work, env, input: JSON.stringify({ trace_path: trace }) });
  const graph = (command) =>
    JSON.parse(execFileSync(process.execPath, [cli, 'graph', command], { cwd: work, env }));
  const states = (r) => Object.fromEntries(r.coverage.map((row) => [row.source, row.status]));
  assert.equal(graph('status').status, 'missing');
  assert.deepEqual(states(graph('build')), {
    penguin: 'partial',
    claude: 'unknown',
    codex: 'unknown',
    dsh: 'unknown',
  });
  const query = join(root, 'query.mjs');
  writeFileSync(query, 'export default ({fts})=>fts("absent")');
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, [runner, query], { cwd: work, env })), []);
  assert.equal(graph('status').status, 'lagging');
  assert.deepEqual(states(graph('refresh')), {
    penguin: 'scanned',
    claude: 'scanned-empty',
    codex: 'unscanned-missing-root',
    dsh: 'scanned-empty',
  });
});

test('restored workspace branches must match the entire published change prefix', (t) => {
  const root = setup(t),
    work = join(root, 'work'),
    logs = join(root, 'logs');
  mkdirSync(work);
  mkdirSync(logs);
  const env = { ...process.env, OBELISK_DATA_HOME: join(root, 'data') };
  for (const source of ['CLAUDE', 'PENGUIN', 'CODEX', 'DSH'])
    env['OBELISK_' + source + '_ROOT'] = join(root, source);
  env.OBELISK_PENGUIN_ROOT = logs;
  const archive = join(
    env.OBELISK_DATA_HOME,
    'projects',
    createHash('sha256').update(work).digest('hex'),
    'history.sqlite',
  );
  const graph = join(root, 'graph.sqlite'),
    args = ['--history', archive, '--graph', graph];
  const trace = join(logs, 'history.jsonl'),
    query = join(root, 'sync.mjs'),
    backup = join(root, 'base.sqlite');
  const message = (text) => line({ type: 'model_msg', payload: { type: 'message', role: 'user', text } });
  const base =
    line({ type: 'session_meta', payload: { session_id: 's', workspace: work } }) + message('start');
  writeFileSync(query, 'export default ({sql})=>sql("SELECT max(seq) AS h FROM ingest_changes")[0].h');
  const sync = () =>
    JSON.parse(execFileSync(process.execPath, [runner, query], { cwd: work, env, stdio: 'pipe' }));
  const checkpoint = () =>
    database(archive, (db) => {
      assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
      assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete');
    });
  writeFileSync(trace, base);
  assert.equal(sync(), 2);
  checkpoint();
  copyFileSync(archive, backup);
  for (const commonTail of [false, true]) {
    checkpoint();
    copyFileSync(backup, archive);
    writeFileSync(trace, base + message('branch A') + (commonTail ? message('same tail') : ''));
    const H = sync();
    assert.equal(info('build', ...args).processed_seq, H);
    const previous = evidence(graph);
    const eventAt = (seq) =>
      database(archive, (db) => db.prepare('SELECT * FROM ingest_changes WHERE seq=?').get(seq), true);
    const boundary = eventAt(H),
      a = eventAt(3).stable_ref;
    // An old graph without a prefix must be rebuilt from current evidence.
    database(graph, (db) =>
      db.exec(
        'ALTER TABLE graph_state DROP COLUMN processed_prefix; UPDATE graph_state SET schema_version=1',
      ),
    );
    for (const cmd of ['status', 'refresh']) assert.throws(() => info(cmd, ...args), /graph build/);
    assert.equal(info('build', ...args).processed_seq, H);
    // A byte copy at the same boundary is valid.
    checkpoint();
    const copy = join(root, 'copy.sqlite');
    copyFileSync(archive, copy);
    assert.equal(info('refresh', '--history', copy, '--graph', graph).status, 'current');
    copyFileSync(backup, archive);
    writeFileSync(trace, base + message('branch B') + (commonTail ? message('same tail') : ''));
    assert.equal(sync(), H);
    const b = eventAt(3).stable_ref;
    assert.notEqual(a, b);
    if (commonTail) assert.deepEqual(eventAt(H), boundary);
    assert.throws(() => run('resolve', archive, a), /Unknown evidence/);
    for (const head of [H, H + 1]) {
      if (head > H) {
        appendFileSync(trace, message('extra'));
        assert.equal(sync(), head);
      }
      for (const command of ['status', 'refresh'])
        assert.throws(() => info(command, ...args), /prefix.*build/);
      assert.deepEqual(evidence(graph), previous);
      assert.equal(
        database(graph, (db) => db.prepare('SELECT processed_seq FROM graph_state').get().processed_seq),
        H,
      );
    }
    assert.equal(info('build', ...args).processed_seq, H + 1);
    const rebuilt = evidence(graph).map((row) => row.stable_ref);
    assert.ok(!rebuilt.includes(a) && rebuilt.includes(b));
    assert.deepEqual(run('resolve', archive, b), Buffer.from(message('branch B')));
    checkpoint();
    copyFileSync(archive, copy);
    copyFileSync(copy, archive);
    appendFileSync(trace, message('normal append'));
    assert.equal(sync(), H + 2);
    assert.equal(info('refresh', ...args).processed_seq, H + 2);
    // The next independent scenario uses its own graph.
    rmSync(graph);
  }
});
