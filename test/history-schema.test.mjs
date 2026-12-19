import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { importDirectory } from '../src/trace.mjs';
import { primitives } from '../skills/history-research/scripts/primitives.js';
import research from '../skills/history-research/examples/research.mjs';

const cli = join(import.meta.dirname, '../trace.mjs');
const run = (...args) => execFileSync(process.execPath, [cli, ...args], { stdio: 'pipe' });

test('raw identity stays independent of message attribution and tool execution', () => {
  using db = new DatabaseSync(':memory:');
  importDirectory(db, join(import.meta.dirname, 'fixtures/penguin'));
  const api = primitives(db);
  assert.deepEqual(
    api.sql("SELECT name FROM pragma_table_info('raw_records')").map((r) => r.name),
    ['id', 'source', 'session', 'segment', 'start', 'end', 'sha256', 'raw', 'stable_ref'],
  );
  assert.deepEqual(
    api.sql("SELECT name FROM pragma_table_info('record_meta')").map((r) => r.name),
    ['record_id', 'ingest_seq', 'project_path', 'timestamp', 'envelope', 'kind', 'native_role', 'role'],
  );
  assert.equal(api.sql('SELECT count(*) n FROM transcript_messages')[0].n, 4);
  assert.equal(api.sql('SELECT count(*) n FROM codex_mirrors')[0].n, 0);
  const [failure] = api.sql(`
    SELECT m.stable_ref, m.role, m.native_role, m.text, c.name, c.input_json, r.content, a.decision
    FROM messages m JOIN tool_results r USING(record_id)
    JOIN tool_calls c ON c.id=r.tool_call_id JOIN tool_approvals a ON a.tool_call_id=c.id
    WHERE r.is_error=1`);
  assert.equal(failure.role, 'tool');
  assert.equal(failure.native_role, 'user');
  assert.equal(failure.name, 'exec_command');
  assert.equal(failure.decision, 'allow');
  assert.match(JSON.parse(failure.input_json).cmd, /pytest/);
  assert.equal(failure.text, failure.content);
  assert.equal(failure.content, JSON.parse(api.resolve(failure.stable_ref)).payload.output);
  const report = research(api, ['FAILED']);
  assert.equal(report.evidence.find((r) => r.ref === failure.stable_ref).speaker, 'tool');
  assert.equal(api.sql("SELECT count(*) n FROM messages WHERE role='user'")[0].n, 1);
  assert.deepEqual(api.sql('PRAGMA foreign_key_check'), []);
});

function legacyArchive(t) {
  const home = mkdtempSync(join(tmpdir(), 'obelisk-schema-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, 'history.sqlite');
  writeFileSync(
    file,
    execFileSync(
      'tar',
      [
        '-xOf',
        join(import.meta.dirname, 'fixtures/graph/baseline-evidence.tar.gz'),
        'frozen/10/A/history.sqlite',
      ],
      { maxBuffer: 8 * 1024 * 1024 },
    ),
  );
  return { home, file };
}

test('migration preserves a live graph binding, then accepts new records exactly once', (t) => {
  const { home, file } = legacyArchive(t);
  const flags = ['--history', file, '--graph', join(home, 'graph.sqlite')];
  const graph = (command) => JSON.parse(run('graph', command, ...flags));
  const traces = join(home, 'logs');
  mkdirSync(traces);
  let original;
  const workspace = home;
  {
    using db = new DatabaseSync(file);
    db.exec(
      "ALTER TABLE archive_space ADD COLUMN archive_generation TEXT; UPDATE archive_space SET archive_generation='same'",
    );
    // The archived fixture was created under a POSIX-only workspace. Bind the
    // test copy to an existing local directory before building either graph.
    db.prepare('UPDATE archive_space SET workspace=?').run(workspace);
    for (const table of ['records', 'sessions', 'ingest_changes'])
      db.prepare(`UPDATE ${table} SET project_path=? WHERE project_path IS NOT NULL`).run(workspace);
    original = db.prepare('SELECT id,stable_ref,raw,ingest_seq FROM records ORDER BY id').all();
  }
  const before = graph('build');
  run('migrate', file);
  run('migrate', file);
  assert.equal(graph('refresh').processed_seq, before.processed_seq);
  {
    using db = new DatabaseSync(file);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
    assert.deepEqual(
      db.prepare('SELECT id,stable_ref,raw,ingest_seq FROM records ORDER BY id').all(),
      original,
    );
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  }
  writeFileSync(
    join(traces, 'next.jsonl'),
    JSON.stringify({
      type: 'session_meta',
      payload: { session_id: 'next', workspace },
    }) + '\n',
  );
  assert.equal(JSON.parse(run('import', file, traces)).added, 1);
  assert.equal(JSON.parse(run('import', file, traces)).added, 0);
  assert.equal(graph('refresh').processed_seq, before.processed_seq + 1);
});

test('a bad raw digest rolls the entire migration back and future versions fail closed', (t) => {
  const { file } = legacyArchive(t);
  {
    using db = new DatabaseSync(file);
    db.exec("UPDATE records SET sha256='wrong' WHERE id=(SELECT max(id) FROM records)");
  }
  assert.throws(() => run('migrate', file), /Invalid archived bytes/);
  {
    using db = new DatabaseSync(file);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0);
    assert.equal(db.prepare("SELECT type FROM sqlite_master WHERE name='records'").get().type, 'table');
    assert.equal(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE name IN ('legacy_records','raw_records','record_meta')")
        .get(),
      undefined,
    );
    assert.ok(db.prepare('SELECT count(*) n FROM messages').get().n > 0);
    db.exec('PRAGMA user_version=99');
  }
  assert.throws(() => run('migrate', file), /Unsupported history schema/);
});

test('the prompt hook leaves the archive upgrade to the next workspace query', (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'obelisk-upgrade-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, OBELISK_DATA_HOME: home };
  for (const source of ['PENGUIN', 'CLAUDE', 'CODEX', 'DSH'])
    env['OBELISK_' + source + '_ROOT'] = join(home, source);
  const project = join(home, 'projects', createHash('sha256').update(home).digest('hex'));
  mkdirSync(project, { recursive: true });
  const file = join(project, 'history.sqlite');
  {
    using db = new DatabaseSync(file);
    db.exec(`CREATE TABLE records (id,source,session,segment,start,end,sha256,timestamp,envelope,kind,call_id,raw);
      CREATE VIRTUAL TABLE messages USING fts5(body)`);
  }
  const traces = join(env.OBELISK_PENGUIN_ROOT, 's');
  mkdirSync(traces, { recursive: true });
  const path = join(traces, '1.jsonl');
  writeFileSync(
    path,
    [
      { type: 'session_meta', payload: { session_id: 's', workspace: home } },
      { type: 'model_msg', payload: { type: 'text', role: 'user', text: 'first request' } },
    ]
      .map((row) => JSON.stringify(row) + '\n')
      .join(''),
  );
  const skill = join(import.meta.dirname, '../skills/history-research');
  execFileSync(process.execPath, [join(skill, 'scripts/hook.js')], {
    cwd: home,
    env,
    input: JSON.stringify({ trace_path: path }),
  });
  {
    using db = new DatabaseSync(file);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM records').get().n, 0);
  }
  const recent = execFileSync(
    process.execPath,
    [join(skill, 'scripts/query.mjs'), join(skill, 'examples/recent.mjs')],
    { cwd: home, env },
  );
  assert.equal(JSON.parse(recent).sessions[0].excerpt, 'first request');
  using db = new DatabaseSync(file);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
});
